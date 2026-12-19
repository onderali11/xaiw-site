const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  getVoiceConnection,
  getVoiceConnections,
  entersState,
  VoiceConnectionStatus,
  AudioPlayerStatus,
  StreamType,
} = require('@discordjs/voice');
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { getPlan } = require('./sunucu');

// yt-dlp ve önceden indirme gibi arka plan işleri, şarkı çalarken sesi bozmasın diye
// düşük öncelikle çalışır (tek çekirdekli sunucuda ses paketleri zamanında gitsin).
function spawnLow(cmd, args) {
  return process.platform === 'linux'
    ? spawn('nice', ['-n', '15', cmd, ...args])
    : spawn(cmd, args);
}

// Dosya 48 kHz stereo Opus ise true döner (yeniden kodlamadan aktarılabilir)
function isOpus48k(file) {
  return new Promise((resolve) => {
    let out = '';
    const p = spawn('ffprobe', [
      '-v', 'error',
      '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_name,sample_rate,channels',
      '-of', 'csv=p=0',
      file,
    ]);
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.on('error', () => resolve(false));
    p.on('close', () => {
      const parts = out.trim().split(',');
      resolve(parts.includes('opus') && parts.includes('48000') && parts.includes('2'));
    });
  });
}
const fs = require('fs');
const path = require('path');
const ytSearch = require('yt-search');
const spotify = require('spotify-url-info')(fetch);

let ffmpegPath = 'ffmpeg';
try {
  const p = require('ffmpeg-static');
  if (p && fs.existsSync(p)) ffmpegPath = p;
} catch {}

// Sunucu başına: { player, procs, queue, current, currentOffset, textChannel, token, loop }
const sessions = new Map();

// .stop ile kaydedilen durum: { current (startAt ile), queue }
const saved = new Map();

// ---------- İndirme önbelleği ----------

const cacheDir = path.join(__dirname, 'cache');
fs.mkdirSync(cacheDir, { recursive: true });
const MAX_CACHE_FILES = 100; // yaklaşık 3-4 MB x 100 = 400 MB

// Yarım kalmış indirme dosyaları (.part, .ytdl, .temp, .f251.webm gibi)
const isPartial = (n) => /\.(part|ytdl|temp)$/.test(n) || /\.f\d+\./.test(n);

// Bot kapanırken yarım kalmış dosyalar olabilir, açılışta yalnızca onları temizle.
// Tamamlanmış şarkılar kalır, böylece tekrar çalınınca ve yeniden başlatmadan sonra anında açılır.
for (const f of fs.readdirSync(cacheDir)) {
  if (isPartial(f)) {
    try { fs.unlinkSync(path.join(cacheDir, f)); } catch {}
  }
}

const downloads = new Map(); // videoId -> Promise<dosya yolu>

function getVideoId(url) {
  if (/^scsearch\d*:/.test(url)) return 'sc_' + crypto.createHash('sha1').update(url).digest('hex').slice(0, 16);
  try {
    const id = new URL(url).searchParams.get('v');
    return id && /^[\w-]+$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

function findCached(id) {
  const name = fs
    .readdirSync(cacheDir)
    .find((n) => n.startsWith(id + '.') && !isPartial(n));
  if (!name) return null;
  const file = path.join(cacheDir, name);
  try { const now = new Date(); fs.utimesSync(file, now, now); } catch {} // sık çalınanlar silinmesin
  return file;
}

// Cache'de en son kullanılan MAX_CACHE_FILES şarkıyı tut, gerisini sil
function cleanCache() {
  try {
    const files = fs
      .readdirSync(cacheDir)
      .filter((n) => !isPartial(n))
      .map((n) => ({ n, t: fs.statSync(path.join(cacheDir, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const f of files.slice(MAX_CACHE_FILES)) {
      try { fs.unlinkSync(path.join(cacheDir, f.n)); } catch {}
    }
  } catch {}
}

// ---------- WARP IP yönetimi ----------
// YouTube, WARP IP'lerinin bir kısmını "bot" diye engelliyor. Havuz küçük olduğundan
// engellenmemiş bir IP bulana kadar bağlantıyı yenilemek işe yarıyor.
const BOT_RE = /not a bot|Sign in to confirm/i;
const warpCli = (args, timeout = 15000) =>
  new Promise((r) => execFile('warp-cli', ['--accept-tos', ...args], { timeout }, (e, out) => r(String(out || ''))));

let warpRotating = null;
function rotateWarp() {
  if (warpRotating) return warpRotating;
  warpRotating = (async () => {
    console.log('WARP IP yenileniyor...');
    await warpCli(['disconnect']);
    await new Promise((r) => setTimeout(r, 800));
    await warpCli(['connect']);
    for (let i = 0; i < 12; i++) {
      const st = await warpCli(['status']);
      if (/Connected/.test(st) && !/Disconnected|Connecting/.test(st)) break;
      await new Promise((r) => setTimeout(r, 700));
    }
    await new Promise((r) => setTimeout(r, 700));
  })().finally(() => { warpRotating = null; });
  return warpRotating;
}

// YouTube'un "403 Forbidden" (akış adresi reddedildi) ve "bot" engellerinin ikisi de engel sayılır
const BLOCK_RE = /not a bot|Sign in to confirm|HTTP Error 403|Forbidden/i;

// yt-dlp'nin YouTube istemcileri: biri engellenirse diğeri çalışabilir. Çalışanı hatırlarız.
const YT_CLIENTS = [null, 'tv', 'android_vr', 'web_safari'];
// Bu hatalarda başka bir istemci çalışabilir
const CLIENT_RETRY_RE = /not a bot|Sign in to confirm|HTTP Error 403|Forbidden|Requested format is not available|Unable to download API page/i;
let chainFailedAt = 0; // tüm istemciler engelliyken her şarkıda hepsini denemeyelim
let preferredClient = null;
const clientArgs = (c) => (c ? ['--extractor-args', `youtube:player_client=${c}`] : []);
const clientOrder = () => [preferredClient, ...YT_CLIENTS.filter((c) => c !== preferredClient)];

// Gerçekten ses verisi iniyor mu? (-s sadece bilgi çeker, 403'ü yakalayamaz; o yüzden ilk baytlara bakarız)
function probeClient(client) {
  return new Promise((resolve) => {
    let got = 0;
    let done = false;
    const p = spawn('nice', ['-n', '10', 'yt-dlp', '-q', '--no-warnings', '-f', 'bestaudio', ...clientArgs(client), '-o', '-', 'https://www.youtube.com/watch?v=jNQXAC9IVRw']);
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { p.kill('SIGTERM'); } catch {}
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 25000);
    p.stdout.on('data', (d) => { got += d.length; if (got >= 20000) finish(true); });
    p.stderr.on('data', () => {});
    p.on('error', () => finish(false));
    p.on('close', () => finish(got >= 20000));
  });
}

// Şu anki IP'yle herhangi bir istemci çalışıyor mu? Sırayla (az bellek) dener, ilk çalışanı hatırlar.
async function youtubeWorks() {
  for (const c of clientOrder()) {
    if (await probeClient(c)) {
      if (c !== preferredClient) console.log('yt-dlp istemcisi:', c || 'varsayılan');
      preferredClient = c;
      chainFailedAt = 0;
      return true;
    }
  }
  return false;
}

// Arka planda IP'yi onar: indirmeler sürerken WARP'ı yeniden başlatmak onları koparır, bitmesini bekle
let healing = false;
function healLater() {
  if (healing || goodIpSearch) return;
  healing = true;
  (async () => {
    for (let i = 0; i < 30 && downloads.size > 0; i++) await new Promise((r) => setTimeout(r, 2000));
    await ensureGoodIp(4);
  })().catch(() => {}).finally(() => { healing = false; });
}

// Çalışan bir IP bulana kadar yenile. Aynı anda tek arama yapılır, herkes onu bekler.
let goodIpSearch = null;
let noGoodIpUntil = 0;
function ensureGoodIp(maxTries = 5) {
  if (goodIpSearch) return goodIpSearch;
  if (Date.now() < noGoodIpUntil) return Promise.resolve(false); // az önce bulunamadı, bekletme
  goodIpSearch = (async () => {
    for (let i = 0; i < maxTries; i++) {
      await rotateWarp();
      if (await youtubeWorks()) {
        console.log(`WARP: çalışan IP bulundu (deneme ${i + 1})`);
        return true;
      }
    }
    console.log('WARP: çalışan IP bulunamadı');
    noGoodIpUntil = Date.now() + 30000;
    return false;
  })().finally(() => { goodIpSearch = null; });
  return goodIpSearch;
}

// Arka plan bekçisi: WARP/yt-dlp bozulduysa kullanıcı şarkı istemeden kendini düzeltir
let lastYtdlpUpdate = 0;
async function warpKeeper() {
  try {
    if (goodIpSearch || warpRotating || downloads.size > 0) return;

    // 1) yt-dlp'yi günde bir güncelle (YouTube sık değişir, eski sürüm her şeyi bozar)
    if (Date.now() - lastYtdlpUpdate > 24 * 3600 * 1000) {
      lastYtdlpUpdate = Date.now();
      await new Promise((r) =>
        execFile('nice', ['-n', '10', 'yt-dlp', '-U'], { timeout: 120000 }, (e, out) => {
          console.log('yt-dlp güncelleme:', e ? 'başarısız (' + e.message.split('\n')[0] + ')' : String(out).trim().split('\n').pop());
          r();
        })
      );
    }

    // 2) WARP bağlı değilse bağla
    const st = await warpCli(['status']);
    if (!/Connected/.test(st) || /Disconnected/.test(st)) {
      console.log('WARP: bağlı değil, bağlanıyor');
      await warpCli(['connect']);
      await new Promise((r) => setTimeout(r, 5000));
    }

    // 3) YouTube çalışıyor mu? Çalışmıyorsa çalışan IP bulunana kadar yenile
    if (await youtubeWorks()) return;
    console.log('WARP: IP engelli görünüyor, yenileniyor');
    await ensureGoodIp(6);
  } catch {}
}
// Standalone yt-dlp her çalışışında /tmp/_MEI* içine açılır; öldürülürse klasör kalır ve /tmp'yi doldurur.
// Bu da sonraki tüm yt-dlp çağrılarını "Failed to extract ... return code -1" ile bozar. Eskileri temizle.
function cleanStaleTmp() {
  try {
    const tmp = process.env.TMPDIR || '/tmp';
    const now = Date.now();
    for (const n of fs.readdirSync(tmp)) {
      if (!n.startsWith('_MEI')) continue;
      const full = path.join(tmp, n);
      try {
        if (now - fs.statSync(full).mtimeMs > 10 * 60 * 1000) fs.rmSync(full, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}
cleanStaleTmp();
setInterval(cleanStaleTmp, 5 * 60 * 1000).unref();

setTimeout(warpKeeper, 20000).unref();
setInterval(warpKeeper, 8 * 60 * 1000).unref();

function ensureFile(video, low = false) {
  const id = getVideoId(video.url);
  if (!id) return Promise.reject(new Error('geçersiz video linki'));

  // Zaten iniyorsa aynı indirmeyi bekle (önce bu kontrol edilmeli)
  if (downloads.has(id)) return downloads.get(id);

  const cached = findCached(id);
  if (cached) return Promise.resolve(cached);

  const isSC = /^scsearch/.test(video.url || '');
  const runOnce = (client) =>
    new Promise((resolve, reject) => {
      const proc = (low ? spawnLow : spawn)('yt-dlp', [
        ...(isSC ? [] : clientArgs(client)),
        '-f', 'bestaudio/best',
        '--no-playlist',
        '--no-check-certificates',
        '--no-warnings',
        '-o', path.join(cacheDir, `${id}.%(ext)s`),
        video.url,
      ]);

      let errText = '';
      proc.stderr.on('data', (d) => {
        const t = d.toString().trim();
        errText += t + '\n';
        console.log('yt-dlp:', t);
      });
      proc.on('error', (err) => reject(new Error(`yt-dlp başlatılamadı: ${err.message}`)));
      proc.on('close', (code) => {
        const file = findCached(id);
        if (code === 0 && file) return resolve(file);

        // Başarısız indirmenin yarım dosyalarını sil
        try {
          for (const n of fs.readdirSync(cacheDir)) {
            if (n.startsWith(id + '.')) fs.unlinkSync(path.join(cacheDir, n));
          }
        } catch {}
        const err = new Error(`indirilemedi (kod ${code})`);
        err.detail = errText;
        reject(err);
      });
    });

  // Engel hatasında (403/bot) sırayla farklı YouTube istemcilerini dene, çalışanı hatırla
  const attempt = async () => {
    const recent = Date.now() - chainFailedAt < 120000;
    const order = isSC ? [null] : recent ? [preferredClient] : clientOrder();
    let lastErr;
    for (const c of order) {
      try {
        const f = await runOnce(c);
        if (!isSC) {
          if (c !== preferredClient) console.log('yt-dlp istemcisi:', c || 'varsayılan');
          preferredClient = c;
          chainFailedAt = 0;
        }
        return f;
      } catch (err) {
        lastErr = err;
        if (isSC || !CLIENT_RETRY_RE.test(err.detail || '')) throw err;
      }
    }
    // Hiçbir istemci çalışmadı: arka planda IP'yi yenile, bu şarkı beklemeden SoundCloud'a geçsin
    chainFailedAt = Date.now();
    healLater();
    if (lastErr) lastErr.blocked = true;
    throw lastErr;
  };

  const promise = attempt()
    .catch((err) => {
      // Geçici hatalarda bir kez daha dene
      if (/reloaded|timed out|Temporary failure|Connection reset|HTTP Error (5\d\d|429)|Unable to download/i.test(err.detail || '') && !BLOCK_RE.test(err.detail || '')) {
        return new Promise((r) => setTimeout(r, 1500)).then(attempt);
      }
      throw err;
    })
    .finally(() => {
      downloads.delete(id);
      cleanCache();
    });

  downloads.set(id, promise);
  return promise;
}

// Sıradaki şarkıyı arka planda hazırla
async function prefetchNext(guildId) {
  const session = sessions.get(guildId);
  const next = session && session.queue[0];
  if (!next) return;

  try {
    if (!next.url) {
      const found = await searchYouTube(next.query);
      if (!found) return;
      next.url = found.url;
      next.title = found.title;
      next.alternatives = found.alternatives;
    }
    await ensureFile(next, true);
  } catch (err) {
    console.log('Önceden indirme başarısız:', err.message);
  }
}

// ---------- Boşta kalınca sesten çık (Basic plan) ----------
// Basic planda müzik çalmıyorsa bot 3 dk sonra ses kanalından çıkar, bir sonraki .play'de tekrar gelir.
// Pro ve Premium'da bot kanalda kalır.
const lastText = new Map(); // guildId -> son müzik komutunun yazıldığı kanal
const idleSince = new Map(); // guildId -> boşta kalmaya başladığı an

function idleWatcher() {
  try {
    const now = Date.now();
    for (const [guildId, connection] of getVoiceConnections()) {
      const limit = getPlan(guildId).idleMs;
      const session = sessions.get(guildId);
      const busy =
        session &&
        (session.current ||
          session.queue.length > 0 ||
          [AudioPlayerStatus.Playing, AudioPlayerStatus.Buffering].includes(session.player.state.status));
      if (!limit || busy) {
        idleSince.delete(guildId);
        continue;
      }
      if (!idleSince.has(guildId)) {
        idleSince.set(guildId, now);
        continue;
      }
      if (now - idleSince.get(guildId) < limit) continue;
      idleSince.delete(guildId);
      const ch = (session && session.textChannel) || lastText.get(guildId);
      resetSession(guildId);
      try { connection.destroy(); } catch {}
      console.log('Boşta kalındı, ses kanalından çıkıldı:', guildId);
      if (ch) {
        const mins = Math.round(limit / 60000);
        const embed = new EmbedBuilder()
          .setColor(0x1676d6)
          .setTitle('🔇 Ses kanalından ayrıldım')
          .setDescription(
            `**${mins} dakikadır** müzik çalmadığı için ses kanalından ayrıldım. Basic planda bot, müzik yokken kanalda bekleyemez.\n\n` +
              '`.play` yazarsan tekrar gelirim.\n\n' +
              '**Pro veya Premium** plana geçersen bot müzik çalmasa da kanalda kalır. Planlar ve fiyatlar: https://xaiw.net/#fiyatlar'
          );
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setLabel('Planları gör').setStyle(ButtonStyle.Link).setURL('https://xaiw.net/#fiyatlar')
        );
        ch.send({ embeds: [embed], components: [row], allowedMentions: { parse: [] } }).catch(() => {});
      }
    }
  } catch (err) {
    console.error('Boşta kalma kontrolü hatası:', err.message);
  }
}
setInterval(idleWatcher, 15_000).unref();

// ---------- Oynatıcı ----------

function killProcs(session) {
  session.procs.forEach((p) => {
    try { p.kill(); } catch {}
  });
  session.procs = [];
}

function getSession(guildId) {
  let s = sessions.get(guildId);
  if (!s) {
    const player = createAudioPlayer();
    s = {
      player,
      procs: [],
      queue: [],
      current: null,
      currentOffset: 0,
      textChannel: null,
      token: 0,
      loop: false,
    };

    player.on('stateChange', (o, n) => {
      console.log(`Player durumu: ${o.status} -> ${n.status}`);
      if (n.status === AudioPlayerStatus.Idle) {
        const finished = s.current;
        const playedMs = o.resource ? o.resource.playbackDuration : 0;

        killProcs(s);
        s.current = null;

        // Loop açıksa biten şarkıyı sıranın başına geri koy
        // (1 saniyeden az çalındıysa hata vardır, sonsuz döngüye girmesin)
        if (s.loop && finished && playedMs > 1000) {
          s.queue.unshift({ ...finished, startAt: 0, isLoop: true });
        }

        startNext(guildId);
      }
    });

    player.on('error', (error) => {
      console.error('AudioPlayer hatası:', error.message);
      killProcs(s);
    });

    sessions.set(guildId, s);
  }
  return s;
}

async function startNext(guildId) {
  const session = sessions.get(guildId);
  if (!session || session.current) return;

  const video = session.queue.shift();
  if (!video) return;

  session.current = video;
  const token = ++session.token;
  // Bu arada .stop ya da .skip yazıldıysa işlemi bırak
  const stale = () => sessions.get(guildId) !== session || session.token !== token;

  let file;
  try {
    // Spotify'dan gelen şarkılar henüz YouTube'da aranmadı
    if (!video.url) {
      const found = await searchYouTube(video.query);
      if (!found) throw new Error('bulunamadı');
      video.url = found.url;
      video.title = found.title;
      video.alternatives = found.alternatives;
    }
    if (stale()) return;

    // İlk sonuç indirilemezse aramanın diğer sonuçlarını sırayla dene
    for (;;) {
      try {
        file = await ensureFile(video);
        break;
      } catch (err) {
        console.error('İndirme başarısız:', video.title, '|', failReason(err));
        if (stale()) throw err;
        // YouTube IP'yi engelliyse diğer sonuçlar da aynı hatayı verir: doğrudan SoundCloud'a geç
        const blocked = !!err.blocked || BLOCK_RE.test(err.detail || '');
        if (blocked && !video.triedSC && video.url && !/^scsearch/.test(video.url)) {
          video.triedSC = true;
          video.url = `scsearch1:${video.query || video.title}`;
          continue;
        }
        const alt = !blocked && video.alternatives && video.alternatives.shift();
        if (!alt) throw err;
        video.url = alt.url;
        video.title = alt.title;
      }
    }
  } catch (err) {
    console.error('Şarkı hazırlanamadı:', video.title, err.message);
    if (stale()) return;
    if (session.textChannel) {
      session.textChannel
        .send(`Çalınamadı, atlandı: **${video.title}** (${failReason(err)})`)
        .catch(() => {});
    }
    session.current = null;
    return startNext(guildId);
  }
  if (stale()) return;

  const startAt = video.startAt || 0;
  session.currentOffset = startAt;

  // Kaynak zaten 48 kHz stereo Opus ise yeniden kodlamadan aktar: işlemci kullanımı neredeyse sıfır
  const canCopy = await isOpus48k(file);
  if (stale()) return;

  const ffmpegArgs = ['-loglevel', 'error'];
  if (startAt > 0) ffmpegArgs.push('-ss', String(startAt));
  ffmpegArgs.push('-i', file, '-vn');
  if (canCopy) {
    ffmpegArgs.push('-c:a', 'copy');
  } else {
    ffmpegArgs.push('-c:a', 'libopus', '-ar', '48000', '-ac', '2', '-b:a', '128k');
  }
  ffmpegArgs.push('-f', 'ogg', 'pipe:1');

  const ffmpeg = spawn(ffmpegPath, ffmpegArgs);
  session.procs = [ffmpeg];

  ffmpeg.on('error', (err) => console.error('ffmpeg başlatılamadı:', err.message));
  ffmpeg.stderr.on('data', (d) => console.log('ffmpeg:', d.toString().trim()));
  ffmpeg.stdout.on('error', () => {});

  const resource = createAudioResource(ffmpeg.stdout, {
    inputType: StreamType.OggOpus,
  });

  session.player.play(resource);

  // Loop'ta her turda mesaj atmasın
  if (session.textChannel && !video.isLoop) {
    const text = startAt > 0
      ? `Kaldığı yerden devam ediyor (${formatTime(startAt)}): **${video.title}**`
      : `Now playing **${video.title}**`;
    session.textChannel.send(text).catch(() => {});
  }

  // Şarkı çalmaya başladı, sıradakini birkaç saniye sonra arka planda hazırla
  setTimeout(() => prefetchNext(guildId), 6000);
}

function formatTime(totalSeconds) {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

async function joinChannel(message, vc) {
  const connection = joinVoiceChannel({
    channelId: vc.id,
    guildId: message.guild.id,
    adapterCreator: message.guild.voiceAdapterCreator,
    selfDeaf: false,
  });
  await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
  return connection;
}

function resetSession(guildId) {
  const old = sessions.get(guildId);
  if (old) {
    old.queue = [];
    old.current = null;
    old.token++;
    killProcs(old);
    old.player.stop(true);
    sessions.delete(guildId);
  }
}

// ---------- Link / arama çözümleme ----------

async function searchYouTube(query) {
  const result = await ytSearch(query);
  if (!result.videos.length) return null;
  const [first, ...rest] = result.videos;
  // İlk sonuç indirilemezse denenecek yedek sonuçlar (canlı yayın ve çok uzun videolar hariç)
  const alternatives = rest
    .filter((v) => v.seconds > 0 && v.seconds <= 1500)
    .slice(0, 4)
    .map((v) => ({ title: v.title, url: v.url }));
  return { ...first, alternatives };
}

// İndirme hatasını kullanıcıya anlaşılır kısa bir nedene çevirir
function failReason(err) {
  const t = (err && (err.detail || err.message)) || '';
  if (/^bulunamadı$/.test(err && err.message)) return 'arama sonucu yok';
  if (/confirm your age|age-restricted|age restricted/i.test(t)) return 'yaş kısıtlamalı';
  if (/not available in your country|blocked it in your country|geo/i.test(t)) return 'bölge kısıtlaması';
  if (/Private video|Video unavailable|has been removed|terminated/i.test(t)) return 'video kaldırılmış ya da özel';
  if (/live event|is live|premiere/i.test(t)) return 'canlı yayın ya da prömiyer';
  if (BLOCK_RE.test(t) || (err && err.blocked)) return 'YouTube erişimi engelledi';
  if (/Requested format is not available/i.test(t)) return 'ses formatı alınamadı';
  return 'bilinmeyen hata';
}

function parseUrl(text) {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

function getYouTubeVideoId(url) {
  const host = url.hostname.replace(/^www\.|^m\.|^music\./, '');
  if (host === 'youtu.be') return url.pathname.slice(1).split('/')[0] || null;
  if (host === 'youtube.com') {
    if (url.pathname === '/watch') return url.searchParams.get('v');
    const m = url.pathname.match(/^\/(shorts|embed|live)\/([\w-]{11})/);
    if (m) return m[2];
  }
  return null;
}

function isYouTubeHost(url) {
  const host = url.hostname.replace(/^www\.|^m\.|^music\./, '');
  return host === 'youtube.com' || host === 'youtu.be';
}

// Girilen metni sıraya eklenecek şarkı listesine çevirir
async function resolveInput(input) {
  const url = parseUrl(input);

  if (url && isYouTubeHost(url)) {
    const listId = url.searchParams.get('list');

    // Playlist linki (/playlist?list=...)
    if (url.pathname === '/playlist' && listId) {
      const pl = await ytSearch({ listId });
      if (!pl || !pl.videos || !pl.videos.length) return null;
      return {
        label: `YouTube playlist: ${pl.title}`,
        items: pl.videos.map((v) => ({
          title: v.title,
          url: `https://www.youtube.com/watch?v=${v.videoId}`,
        })),
      };
    }

    // Tek video linki
    const videoId = getYouTubeVideoId(url);
    if (videoId) {
      const v = await ytSearch({ videoId });
      if (!v) return null;
      return {
        label: null,
        items: [{ title: v.title, url: `https://www.youtube.com/watch?v=${videoId}` }],
      };
    }
    return null;
  }

  if (url && url.hostname.endsWith('spotify.com')) {
    const tracks = await spotify.getTracks(input);
    if (!tracks || !tracks.length) return null;
    return {
      label: `Spotify listesi (${tracks.length} şarkı)`,
      items: tracks.map((t) => {
        const query = `${t.artist ? t.artist + ' - ' : ''}${t.name}`;
        return { title: query, query }; // url yok: sırası gelince aranır
      }),
    };
  }

  // Normal arama
  const video = await searchYouTube(input);
  if (!video) return null;
  return {
    label: null,
    items: [{ title: video.title, url: video.url, alternatives: video.alternatives }],
  };
}

// ---------- Rastgele şarkı (.r) ----------

const randomMusicQueries = [
  'türkçe pop şarkılar official video',
  'türkçe pop hit şarkılar',
  '2000ler türkçe pop şarkılar',
  '90lar türkçe pop şarkılar',
  'türkçe rock şarkılar',
  'türkçe rap şarkılar official video',
  'arabesk şarkılar',
  'türkçe slow şarkılar',
  'turkish pop hits official video',
  'english pop hits official video',
  'rock classics official video',
  'hip hop hits official video',
  'latin pop hits official video',
  'chill şarkılar official audio',
  'dance electronic hits official video',
  'r&b hits official video',
];
const recentSongs = new Map(); // guildId -> Set<videoId>

async function rastgele(message) {
  const vc = message.member?.voice?.channel;
  if (!vc) return message.reply('Önce bir ses kanalına girmelisin.');

  const guildId = message.guild.id;
  if (!recentSongs.has(guildId)) recentSongs.set(guildId, new Set());
  const recent = recentSongs.get(guildId);

  const junk = /(\bmix\b|saatlik|\d+\s*hours?\b|full album|compilation|karaoke|nightcore|slowed|reverb|playlist|top\s*\d+)/i;
  try {
    // İlk 3 denemede sıkı filtre, sonra biraz gevşetilir (arama az sonuç döndürürse boş kalmasın)
    for (let attempt = 0; attempt < 6; attempt++) {
      const strict = attempt < 3;
      const minViews = strict ? 100000 : 10000;
      const [minSec, maxSec] = strict ? [120, 480] : [90, 600];
      const query = randomMusicQueries[Math.floor(Math.random() * randomMusicQueries.length)];
      const result = await ytSearch(query);

      const candidates = (result.videos || [])
        .filter(
          (v) =>
            v.videoId &&
            v.seconds >= minSec &&
            v.seconds <= maxSec &&
            (v.views || 0) >= minViews &&
            !junk.test(v.title || '') &&
            !recent.has(v.videoId)
        )
        .sort(() => Math.random() - 0.5);

      console.log(`Rastgele şarkı: "${query}" -> ${(result.videos || []).length} sonuç, ${candidates.length} aday${strict ? '' : ' (gevşek filtre)'}`);
      if (!candidates.length) continue;

      const song = candidates[0];
      recent.add(song.videoId);
      if (recent.size > 100) recent.delete(recent.values().next().value);

      return play(message, [`https://www.youtube.com/watch?v=${song.videoId}`]);
    }
    await message.reply('Bu sefer uygun bir şarkı bulamadım, tekrar dene.');
  } catch (err) {
    console.error('Rastgele şarkı hatası:', err);
    await message.reply('Rastgele şarkı bulunurken hata oluştu, tekrar dene.');
  }
}

// ---------- Rastgele video (.rastgelevideo / .rv, sohbete link atar) ----------

// Arama konuları: istediğin kadar ekleyip çıkarabilirsin
const randomQueries = [
  'eski komik reklamlar',
  'komik anlar derleme',
  'eski komedi skeç',
  'komik hayvan videoları',
  'eski televizyon komik anlar',
  'canlı yayında komik anlar',
  'ilginç ve komik olaylar',
  'eski yeşilçam komik sahneler',
  'funny old commercials',
  'tv bloopers funny moments',
  'funny animals compilation',
  'old comedy sketch',
  'funny live tv moments',
  'vintage funny videos',
  'unexpected funny moments',
  'funny talking animals',
];

// Başlıkta, kanal adında ya da açıklamada geçerse video elenir
// Başında boşluk olanlar kelime başı arar (örn. " kill" -> "skill" eşleşmez)
const blockedWords = [
  ' sex', 'porn', 'nude', 'erotik', 'seksi', 'çıplak', '+18', '18+', 'nsfw',
  'bikini', 'striptiz', 'tecavüz', 'taciz',
  'şiddet', 'kavga', 'dövüş', 'döv ', 'cinayet', 'ölüm', 'öldür', 'kanlı', ' kan ',
  'silah', 'savaş', 'terör', 'saldırı', 'kaza', 'intihar', 'ceset',
  ' kill', 'murder', 'blood', ' gun ', ' war ', 'fight', 'shooting', 'death',
  'dead body', 'crash', 'accident', 'suicide', 'attack', 'violence', 'abuse',
];

const MIN_VIDEO_AGE_YEARS = 5; // en az kaç yıllık olsun
const recentVideos = new Map(); // guildId -> Set<videoId>
const uploadYearCache = new Map(); // videoId -> yükleme yılı

// Kelime ve süre filtresi
function isSafeVideo(v) {
  const text = ` ${v.title} ${v.author?.name || ''} ${v.description || ''} `.toLowerCase();
  if (blockedWords.some((w) => text.includes(w))) return false;
  if (!v.seconds || v.seconds < 15 || v.seconds > 600) return false;
  return true;
}

// "7 years ago" / "7 yıl önce" -> 7, "3 months ago" -> 0, bilgi yoksa null
function ageInYears(ago) {
  if (!ago) return null;
  const m = /(\d+)\s*(year|yıl|yil)/i.exec(ago);
  if (m) return Number(m[1]);
  if (/(second|minute|hour|day|week|month|saniye|dakika|saat|gün|hafta|ay)/i.test(ago)) return 0;
  return null;
}

// yt-search yaşı vermediyse yt-dlp ile gerçek yükleme yılını öğren
function getUploadYear(videoId) {
  if (uploadYearCache.has(videoId)) return Promise.resolve(uploadYearCache.get(videoId));

  return new Promise((resolve) => {
    const proc = spawnLow('yt-dlp', [
      '--skip-download',
      '--no-warnings',
      '--no-check-certificates',
      '--print', '%(upload_date)s',
      `https://www.youtube.com/watch?v=${videoId}`,
    ]);

    let out = '';
    let done = false;
    const finish = (year) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      uploadYearCache.set(videoId, year);
      resolve(year);
    };

    const timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      finish(null);
    }, 20_000);

    proc.stdout.on('data', (d) => { out += d; });
    proc.on('error', () => finish(null));
    proc.on('close', () => {
      const m = /^(\d{4})\d{4}$/.exec(out.trim());
      finish(m ? Number(m[1]) : null);
    });
  });
}

async function isOldEnough(video) {
  const years = ageInYears(video.ago);
  if (years !== null) return years >= MIN_VIDEO_AGE_YEARS;

  const year = await getUploadYear(video.videoId);
  return year !== null && new Date().getFullYear() - year >= MIN_VIDEO_AGE_YEARS;
}

async function rastgeleVideo(message) {
  const guildId = message.guild.id;
  if (!recentVideos.has(guildId)) recentVideos.set(guildId, new Set());
  const recent = recentVideos.get(guildId);

  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      const query = randomQueries[Math.floor(Math.random() * randomQueries.length)];
      const result = await ytSearch(query);

      const candidates = result.videos
        .filter((v) => isSafeVideo(v) && !recent.has(v.videoId))
        .sort(() => Math.random() - 0.5);

      console.log(
        `Rastgele: "${query}" -> ${result.videos.length} sonuç, ${candidates.length} aday`
      );

      // Her aramada en fazla 5 adayın yaşına bak
      for (const video of candidates.slice(0, 5)) {
        if (!(await isOldEnough(video))) continue;

        recent.add(video.videoId);
        if (recent.size > 100) recent.delete(recent.values().next().value);

        return message.channel.send(
          `🎲 **${video.title}**\nhttps://www.youtube.com/watch?v=${video.videoId}`
        );
      }
    }
    await message.reply('Bu sefer uygun bir video bulamadım, tekrar dene.');
  } catch (err) {
    console.error('Rastgele video hatası:', err);
    await message.reply('Video aranırken hata oluştu; terminale bak.');
  }
}

// ---------- Komutlar ----------

async function play(message, args) {
  const vc = message.member?.voice?.channel;
  if (!vc) return message.reply('Önce bir ses kanalına girmelisin.');
  if (!args.length) return message.reply('Bir şarkı adı ya da link yazmalısın.');

  message.channel.sendTyping().catch(() => {});

  // Hazırlanırken mesaja ⏳ eklenir, şarkı çalmaya başlayınca kalkar
  const ack = message.react('⏳').catch(() => null);
  const clearAck = async () => {
    const r = await ack;
    if (r) r.users.remove(message.client.user.id).catch(() => {});
  };

  try {
    const resolved = await resolveInput(args.join(' '));
    if (!resolved) {
      clearAck();
      return message.reply('Video bulunamadı.');
    }

    const guildId = message.guild.id;
    const existing = sessions.get(guildId);
    const wasPlaying = !!(existing && existing.current);

    // Hiçbir şey çalmıyorsa indirmeyi hemen başlat, kanala katılırken inmeye devam etsin
    const first = resolved.items[0];
    if (!wasPlaying && first.url) {
      ensureFile(first).catch(() => {});
    }

    let connection = getVoiceConnection(guildId);
    if (!connection) {
      resetSession(guildId);
      connection = await joinChannel(message, vc);
    }

    const session = getSession(guildId);
    connection.subscribe(session.player);
    session.textChannel = message.channel;
    lastText.set(message.guild.id, message.channel);

    const startPos = session.queue.filter((v) => !v.isLoop).length;

    // Plan sınırı: Basic 10, Pro 100, Premium sınırsız
    const limit = getPlan(guildId).queue;
    const room = limit - startPos;
    if (room <= 0) {
      clearAck();
      return message.reply(`Sıra dolu (en fazla ${limit} şarkı). Daha uzun sıra için sunucu planını yükseltebilirsin: xaiw.net`);
    }
    let trimmed = 0;
    if (resolved.items.length > room) {
      trimmed = resolved.items.length - room;
      resolved.items = resolved.items.slice(0, room);
    }
    session.queue.push(...resolved.items);
    if (trimmed) {
      message.reply(`Sıra sınırı (${limit}) nedeniyle ${trimmed} şarkı eklenmedi.`).catch(() => {});
    }

    if (resolved.label) {
      await message.reply(`${resolved.label} sıraya eklendi.`);
    } else if (wasPlaying) {
      await message.reply(
        `Sıraya eklendi (#${startPos + 1}): **${resolved.items[0].title}**`
      );
    }

    if (wasPlaying) {
      prefetchNext(guildId); // sıradaki şarkıyı önceden indir
    } else {
      await startNext(guildId);
    }
    clearAck();
  } catch (err) {
    clearAck();
    console.error('Play hatası:', err);
    await message.reply(
      'Şarkı akışı başlatılırken hata oluştu (link özel/erişilemez olabilir); terminale bak.'
    );
  }
}

async function skip(message, args) {
  const guildId = message.guild.id;
  const session = sessions.get(guildId);
  if (!session || !session.current) {
    return message.reply('Şu an çalan bir şarkı yok.');
  }

  // .s yazılırsa 1 şarkı, .s 10 yazılırsa 10 şarkı atlanır
  let count = 1;
  if (args && args.length) {
    const n = Number(args[0]);
    if (!Number.isInteger(n) || n < 1) {
      return message.reply('Geçerli bir sayı yazmalısın. Örnek: `.s 10`');
    }
    count = n;
  }

  const title = session.current.title;

  // Çalan şarkı 1 sayılır, kalanlar sıradan silinir
  const removedFromQueue = Math.min(count - 1, session.queue.length);
  session.queue.splice(0, removedFromQueue);
  const skipped = 1 + removedFromQueue;
  const hasNext = session.queue.length > 0;

  // Şarkı hâlâ indiriliyorsa da atlanabilsin diye durumu elle sıfırla
  session.token++;
  session.current = null;
  killProcs(session);
  session.player.stop(true);
  startNext(guildId);

  let text;
  if (skipped === 1) {
    text = `Atlandı: **${title}**`;
  } else {
    text = `**${skipped}** şarkı atlandı.`;
    if (skipped < count) text += ` (Sırada ${count} şarkı yoktu, kalan hepsi geçildi.)`;
  }
  if (!hasNext) text += ' Sırada başka şarkı yok.';

  await message.reply(text);
}

async function queue(message) {
  const session = sessions.get(message.guild.id);
  if (!session || !session.current) return message.reply('Sıra boş.');

  const upcoming = session.queue.filter((v) => !v.isLoop);

  let text = `Şimdi çalıyor: **${session.current.title}**${session.loop ? ' 🔁' : ''}`;
  if (upcoming.length) {
    const list = upcoming
      .slice(0, 10)
      .map((v, i) => `${i + 1}. ${v.title}`)
      .join('\n');
    text += `\n\nSırada:\n${list}`;
    if (upcoming.length > 10) {
      text += `\n... ve ${upcoming.length - 10} şarkı daha`;
    }
  }
  await message.reply(text);
}

async function loop(message) {
  const session = sessions.get(message.guild.id);
  if (!session || !session.current) {
    return message.reply('Şu an çalan bir şarkı yok.');
  }

  session.loop = !session.loop;

  if (session.loop) {
    await message.reply(
      `🔁 Tekrar açıldı: **${session.current.title}**. Kapatmak için tekrar \`.loop\` yaz.`
    );
  } else {
    // Loop kapanınca sıraya konmuş tekrar kopyasını temizle
    session.queue = session.queue.filter((v) => !v.isLoop);
    await message.reply('Tekrar kapatıldı.');
  }
}

async function stop(message) {
  const guildId = message.guild.id;
  const connection = getVoiceConnection(guildId);
  if (!connection) return message.reply('Bot zaten bir ses kanalında değil.');

  const session = sessions.get(guildId);
  let info = '';

  if (session) {
    if (session.current && session.current.url && !getPlan(guildId).save) {
      info = ' Şarkıyı kaydetme ve `.gel` ile devam etme **Pro** plan özelliği.';
    } else if (session.current && session.current.url) {
      const resource = session.player.state.resource;
      const elapsed =
        session.currentOffset + Math.floor((resource?.playbackDuration || 0) / 1000);

      saved.set(guildId, {
        current: { ...session.current, startAt: elapsed, isLoop: false },
        queue: session.queue.filter((v) => !v.isLoop),
      });
      info = ` Kaldığı yer kaydedildi (${formatTime(elapsed)}), devam için \`.gel\` yaz.`;
    }

    session.queue = [];
    session.current = null;
    session.loop = false;
    session.token++;
    killProcs(session);
    session.player.stop(true);
    sessions.delete(guildId);
  }

  connection.destroy();
  await message.reply(`Stopped.${info}`);
}

async function gel(message) {
  const vc = message.member?.voice?.channel;
  if (!vc) return message.reply('Önce bir ses kanalına girmelisin.');

  const guildId = message.guild.id;
  if (!getPlan(guildId).save) {
    return message.reply('`.gel` ile kaldığın yerden devam etme **Pro** plan özelliği.');
  }
  const state = saved.get(guildId);
  if (!state) {
    return message.reply('Kaydedilmiş bir şarkı yok. `.stop` ile durdurduğun şarkı burada tutulur.');
  }

  const existing = sessions.get(guildId);
  if (existing && existing.current) {
    return message.reply('Bot zaten şarkı çalıyor.');
  }

  try {
    // Şarkı cache'de değilse kanala katılırken indirmeye başla
    if (state.current.url) ensureFile(state.current).catch(() => {});

    let connection = getVoiceConnection(guildId);
    if (!connection) {
      resetSession(guildId);
      connection = await joinChannel(message, vc);
    }

    const session = getSession(guildId);
    connection.subscribe(session.player);
    session.textChannel = message.channel;
    lastText.set(message.guild.id, message.channel);

    session.queue = [state.current, ...state.queue];
    saved.delete(guildId);

    startNext(guildId);
  } catch (err) {
    console.error('Gel hatası:', err);
    await message.reply('Geri gelirken hata oluştu; terminale bak.');
  }
}

module.exports = {
  play,
  skip,
  queue,
  stop,
  gel,
  loop,
  rastgele,
  rastgeleVideo,
};