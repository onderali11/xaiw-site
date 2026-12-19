// Sunucu özellikleri: plan sistemi, hoş geldin mesajı, giriş-çıkış kaydı, ses ve mesaj istatistikleri.
// Veriler sunucu.json dosyasında tutulur (git'e girmez, sadece sunucuda durur).
const fs = require('fs');
const path = require('path');
const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  AttachmentBuilder,
} = require('discord.js');

const FILE = path.join(__dirname, 'sunucu.json');
const EPHEMERAL = 64; // MessageFlags.Ephemeral
const DAY = 24 * 3600 * 1000;
const MAX_EVENTS = 5000;
const AD_INTERVAL = 6 * 3600 * 1000; // Basic planda reklam aralığı (6 saat)
const SITE = 'https://xaiw.net';
const PREFIX = process.env.PREFIX || '.';

// ---------- Planlar (sitedeki tabloyla aynı olmalı) ----------

const PLANS = {
  // gameCdMin: her oyun için sunucu başına bekleme (dakika), idleMs: müzik yokken sesten çıkma süresi (0 = çıkmaz)
  basic:   { name: 'Basic',   queue: 10,       save: false, custom: false, logDays: 7,  top: false, ads: true,  gameCdMin: 60, idleMs: 3 * 60_000, purge: false, report: false },
  pro:     { name: 'Pro',     queue: 100,      save: true,  custom: true,  logDays: 30, top: true,  ads: false, gameCdMin: 0,  idleMs: 0,           purge: true,  report: false },
  premium: { name: 'Premium', queue: Infinity, save: true,  custom: true,  logDays: 90, top: true,  ads: false, gameCdMin: 0,  idleMs: 0,           purge: true,  report: true  },
};

// ---------- Veri ----------

let db = { guilds: {} };
try {
  db = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  if (!db.guilds) db.guilds = {};
} catch {}
db.joined = db.joined || []; // son eklenen sunucular (panel için)
db.departed = db.departed || []; // botu çıkaran sunucular
db.blocked = db.blocked || {}; // engellenen sunucular: bota eklenirse hemen çıkılır
db.audit = db.audit || []; // panel işlemleri kaydı
db.daily = db.daily || {}; // günlük sayaçlar: komut kullanımı ve anlık sunucu durumu (raporlar için)
db.reports = db.reports || {}; // en son gönderilen otomatik raporlar

let saveTimer = null;
function saveNow() {
  try {
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, FILE);
  } catch (err) {
    console.error('sunucu.json yazılamadı:', err.message);
  }
}
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 2000);
}

function G(guildId) {
  if (!db.guilds[guildId]) db.guilds[guildId] = {};
  const g = db.guilds[guildId];
  if (!g.stats) g.stats = {};
  return g;
}

// Sunucudan çıkarılınca plan hariç her şeyi sil (gizlilik)
// Plan ve satış kayıtları (muhasebe) ile sunucu adı kalır; ayarlar, istatistik ve loglar silinir.
function removeGuildData(guildId, name) {
  const g = db.guilds[guildId];
  db.departed.unshift({ id: guildId, name: name || (g && g.name) || guildId, at: Date.now(), tier: getTier(guildId) });
  db.departed.length = Math.min(db.departed.length, 200);
  if (g) {
    const keep = {};
    if (g.plan) keep.plan = g.plan;
    if (g.history && g.history.length) keep.history = g.history;
    if (g.name) keep.name = g.name;
    if (Object.keys(keep).length) db.guilds[guildId] = keep;
    else delete db.guilds[guildId];
  }
  saveSoon();
}

// ---------- Yönetici paneli için yardımcılar ----------
function logAudit(action, guildId, detail) {
  db.audit.unshift({ at: Date.now(), action, guildId: guildId || null, detail: detail || '' });
  db.audit.length = Math.min(db.audit.length, 300);
  saveSoon();
}

// Plan ver ya da uzat. Aynı plan aktifse süre üzerine eklenir. Satış kaydı tutulur.
function grantPlan(guildId, tier, days, meta = {}) {
  if (!/^\d{15,25}$/.test(String(guildId))) throw new Error('Geçersiz sunucu ID');
  if (!PLANS[tier] || tier === 'basic') throw new Error('Plan pro ya da premium olmalı');
  days = Number(days);
  if (!Number.isFinite(days) || days <= 0 || days > 3650) throw new Error('Gün sayısı 1-3650 arasında olmalı');
  const g = G(guildId);
  const base = g.plan && g.plan.tier === tier && g.plan.until > Date.now() ? g.plan.until : Date.now();
  g.plan = { tier, until: base + Math.round(days * DAY) };
  if (!g.history) g.history = [];
  const amount = meta.amount === null || meta.amount === undefined || meta.amount === '' ? null : Number(meta.amount);
  g.history.unshift({
    at: Date.now(),
    tier,
    days,
    amount: Number.isFinite(amount) ? amount : null,
    note: String(meta.note || '').slice(0, 200),
    by: meta.by || 'panel',
  });
  g.history.length = Math.min(g.history.length, 100);
  logAudit('plan_ver', guildId, `${PLANS[tier].name} ${days} gün${Number.isFinite(amount) ? ' ₺' + amount : ''} · yapan: ${meta.by || 'panel'}`);
  saveSoon();
  return g.plan;
}

function clearPlan(guildId, by) {
  const g = db.guilds[guildId];
  if (!g || !g.plan) return false;
  delete g.plan;
  logAudit('plan_sil', guildId, by || 'panel');
  saveSoon();
  return true;
}

// Son etkinlik zamanı (panelde "kullanıyor mu" göstermek için)
function touch(guildId) {
  if (!guildId) return;
  const g = G(guildId);
  const now = Date.now();
  if (g.lastActive && now - g.lastActive < 60_000) return;
  g.lastActive = now;
  saveSoon();
}

function blockGuild(guildId, on, name, by) {
  if (on) db.blocked[guildId] = { at: Date.now(), name: name || guildId };
  else delete db.blocked[guildId];
  logAudit(on ? 'engelle' : 'engel_kaldir', guildId, `${name || ''} · yapan: ${by || 'panel'}`);
  saveSoon();
}

// ---------- Plan ----------

function getTier(guildId) {
  const p = db.guilds[guildId] && db.guilds[guildId].plan;
  if (!p || !PLANS[p.tier]) return 'basic';
  if (p.until && p.until < Date.now()) return 'basic';
  return p.tier;
}
function getPlan(guildId) {
  return PLANS[getTier(guildId)];
}

function fmtDate(ms) {
  return new Date(ms).toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' });
}

function fmtDuration(sec) {
  const m = Math.floor(sec / 60);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d > 0) return `${d} gün ${h % 24} sa`;
  if (h > 0) return `${h} sa ${m % 60} dk`;
  return `${m} dk`;
}

// ---------- Sahip komutları (.planver / .plansil / .planlar) ----------
// Sadece .env içindeki OWNER_ID olan kişi kullanabilir, diğerlerine hiçbir şey olmaz.

async function planver(message, args) {
  if (!process.env.OWNER_ID || message.author.id !== process.env.OWNER_ID) return;
  const [guildId, tier, daysRaw] = args;
  const days = Number(daysRaw);
  if (!guildId || !PLANS[tier] || !Number.isFinite(days) || days <= 0) {
    return message.reply('Kullanım: `.planver SUNUCU_ID pro|premium GÜN` (örnek: `.planver 123456789 pro 30`)');
  }
  let plan;
  try {
    plan = grantPlan(guildId, tier, days, { by: 'discord' });
  } catch (err) {
    return message.reply('❌ ' + err.message);
  }
  const name = message.client.guilds.cache.get(guildId)?.name || 'bilinmeyen sunucu';
  return message.reply(`✅ **${name}** (${guildId}) → **${PLANS[tier].name}**, bitiş: ${fmtDate(plan.until)}`);
}

async function plansil(message, args) {
  if (!process.env.OWNER_ID || message.author.id !== process.env.OWNER_ID) return;
  const [guildId] = args;
  if (!guildId || !db.guilds[guildId] || !db.guilds[guildId].plan) {
    return message.reply('Bu sunucuda kayıtlı plan yok.');
  }
  clearPlan(guildId, 'discord');
  return message.reply(`✅ ${guildId} sunucusu Basic'e döndü.`);
}

async function planlar(message) {
  if (!process.env.OWNER_ID || message.author.id !== process.env.OWNER_ID) return;
  const rows = Object.entries(db.guilds)
    .filter(([, g]) => g && g.plan)
    .map(([id, g]) => {
      const active = g.plan.until > Date.now();
      const name = message.client.guilds.cache.get(id)?.name || id;
      return `${active ? '🟢' : '⚪'} **${name}** (${id}) • ${PLANS[g.plan.tier].name} • ${fmtDate(g.plan.until)}`;
    });
  return message.reply(rows.length ? rows.join('\n').slice(0, 1900) : 'Kayıtlı ücretli plan yok.');
}

// ---------- Slash komutları ----------

const manage = PermissionFlagsBits.ManageGuild;

const definitions = [
  new SlashCommandBuilder().setName('komutlar').setDescription('XaIW komutlarını ve nasıl kullanılacağını göster').toJSON(),
  new SlashCommandBuilder().setName('plan').setDescription('Bu sunucunun planını ve özelliklerini göster').toJSON(),

  new SlashCommandBuilder()
    .setName('hosgeldin')
    .setDescription('Yeni üyeleri karşılama ayarları')
    .setDefaultMemberPermissions(manage)
    .addSubcommand((s) =>
      s
        .setName('ayarla')
        .setDescription('Hoş geldin mesajını aç ve ayarla')
        .addChannelOption((o) => o.setName('kanal').setDescription('Mesajın gideceği kanal').setRequired(true))
        .addStringOption((o) =>
          o.setName('mesaj').setDescription('Özel mesaj (Pro). {kullanici} {sunucu} {sayi} kullanılabilir').setMaxLength(500)
        )
        .addRoleOption((o) => o.setName('rol').setDescription('Gelene otomatik verilecek rol (Pro)'))
    )
    .addSubcommand((s) => s.setName('kapat').setDescription('Hoş geldin mesajını kapat'))
    .toJSON(),

  new SlashCommandBuilder()
    .setName('kayit')
    .setDescription('Giriş ve çıkış kaydı ayarları')
    .setDefaultMemberPermissions(manage)
    .addSubcommand((s) =>
      s
        .setName('ayarla')
        .setDescription('Giriş-çıkış kaydını aç ve log kanalını seç')
        .addChannelOption((o) => o.setName('kanal').setDescription('Log kanalı').setRequired(true))
    )
    .addSubcommand((s) => s.setName('kapat').setDescription('Giriş-çıkış kaydını kapat ve kayıtları sil'))
    .addSubcommand((s) =>
      s
        .setName('gecmis')
        .setDescription('Son giriş ve çıkışları listele')
        .addIntegerOption((o) => o.setName('adet').setDescription('Kaç kayıt (en fazla 25)').setMinValue(1).setMaxValue(25))
    )
    .toJSON(),

  new SlashCommandBuilder()
    .setName('rapor')
    .setDescription('Haftalık ve aylık sunucu raporu ayarları (Premium)')
    .setDefaultMemberPermissions(manage)
    .addSubcommand((sc) =>
      sc
        .setName('kanal')
        .setDescription('Raporların gönderileceği kanalı seç ve raporu aç')
        .addChannelOption((o) => o.setName('kanal').setDescription('Rapor kanalı').setRequired(true))
    )
    .addSubcommand((sc) => sc.setName('kapat').setDescription('Otomatik raporları kapat'))
    .addSubcommand((sc) => sc.setName('ac').setDescription('Otomatik raporları yeniden aç'))
    .addSubcommand((sc) => sc.setName('simdi').setDescription('Son 7 günün raporunu şimdi gönder'))
    .toJSON(),

  new SlashCommandBuilder()
    .setName('istatistik')
    .setDescription('Bir üyenin ses ve mesaj istatistiğini göster')
    .addUserOption((o) => o.setName('kullanici').setDescription('Üye (boşsa sen)'))
    .toJSON(),

  new SlashCommandBuilder()
    .setName('siralama')
    .setDescription('Sunucu istatistik sıralaması (Pro)')
    .addStringOption((o) =>
      o
        .setName('tur')
        .setDescription('Neye göre sıralansın')
        .setRequired(true)
        .addChoices({ name: 'Mesaj', value: 'mesaj' }, { name: 'Ses', value: 'ses' })
    )
    .toJSON(),

  new SlashCommandBuilder()
    .setName('sil')
    .setDescription('Bu kanaldaki mesajları toplu sil (Pro ve Premium)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addSubcommand((s) =>
      s
        .setName('son')
        .setDescription('Kanaldaki son mesajları sil')
        .addIntegerOption((o) => o.setName('adet').setDescription('Kaç mesaj (1-100)').setMinValue(1).setMaxValue(100).setRequired(true))
        .addUserOption((o) => o.setName('kisi').setDescription('Sadece bu kişinin mesajları'))
    )
    .addSubcommand((s) =>
      s
        .setName('bugun')
        .setDescription('Bugün (Türkiye saatiyle 00:00\'dan beri) atılan mesajları sil')
        .addUserOption((o) => o.setName('kisi').setDescription('Sadece bu kişinin mesajları'))
    )
    .addSubcommand((s) =>
      s
        .setName('kullanici')
        .setDescription('Bir kişinin belirli süredeki mesajlarını sil')
        .addUserOption((o) => o.setName('kisi').setDescription('Mesajları silinecek kişi').setRequired(true))
        .addStringOption((o) =>
          o
            .setName('sure')
            .setDescription('Ne kadar geriye gidilsin')
            .setRequired(true)
            .addChoices(
              { name: '15 dakika', value: '15' },
              { name: '30 dakika', value: '30' },
              { name: '1 saat', value: '60' },
              { name: '3 saat', value: '180' },
              { name: '6 saat', value: '360' },
              { name: '12 saat', value: '720' },
              { name: '1 gün', value: '1440' },
              { name: '3 gün', value: '4320' },
              { name: '7 gün', value: '10080' }
            )
        )
    )
    .toJSON(),
];

const COMMAND_NAMES = new Set(definitions.map((d) => d.name));

function reply(i, content, extra = {}) {
  return i.reply({ content, flags: EPHEMERAL, ...extra }).catch(() => {});
}

function canSendIn(channel, me) {
  if (!channel || !channel.isTextBased() || channel.isDMBased() || channel.isVoiceBased()) return false;
  const perms = channel.permissionsFor(me);
  return !!perms && perms.has(['ViewChannel', 'SendMessages']);
}

async function handleInteraction(i) {
  if (!i.isChatInputCommand() || !COMMAND_NAMES.has(i.commandName)) return false;
  if (!i.guild) {
    reply(i, 'Bu komut sadece sunucuda kullanılır.');
    return true;
  }
  try {
    switch (i.commandName) {
      case 'komutlar': await i.reply({ embeds: [helpEmbed()], flags: EPHEMERAL }); break;
      case 'plan': await cmdPlan(i); break;
      case 'hosgeldin': await cmdWelcome(i); break;
      case 'kayit': await cmdLog(i); break;
      case 'istatistik': await cmdStats(i); break;
      case 'siralama': await cmdTop(i); break;
      case 'sil': await cmdPurge(i); break;
      case 'rapor': await cmdRapor(i); break;
    }
  } catch (err) {
    console.error('Sunucu komut hatası:', i.commandName, err);
    if (!i.replied && !i.deferred) reply(i, 'Bir hata oluştu, lütfen tekrar dene.');
  }
  return true;
}

// ---------- Oyun bekleme süresi (Basic) ----------
// Basic planda her oyun sunucuda saatte 1 kez başlatılabilir. Pro ve Premium'da sınır yok.
// Dönüş: true ise oyun başlayabilir, false ise cevap zaten verildi.
async function gateGame(i, key) {
  try {
    if (!i.guild) return true;
    const cd = getPlan(i.guild.id).gameCdMin;
    if (!cd) return true;
    const g = G(i.guild.id);
    if (!g.gameLast) g.gameLast = {};
    const now = Date.now();
    const left = (g.gameLast[key] || 0) + cd * 60_000 - now;
    if (left > 0) {
      const mins = Math.ceil(left / 60_000);
      await i
        .reply({
          content: `⏳ Basic planda her oyun sunucuda saatte **1 kez** başlatılabilir. Bu oyunu **${mins} dk** sonra tekrar başlatabilirsin. Başka bir oyunu deneyebilir ya da sınırı kaldırmak için Pro'ya geçebilirsin: ${SITE}`,
          flags: EPHEMERAL,
        })
        .catch(() => {});
      return false;
    }
    g.gameLast[key] = now;
    saveSoon();
    return true;
  } catch (err) {
    console.error('Oyun sınırı hatası:', err.message);
    return true; // hata olursa oyunu engelleme
  }
}

// ---------- Toplu mesaj silme (/sil, Pro ve Premium) ----------
const TR_OFFSET = 3 * 3600 * 1000; // Türkiye UTC+3 (yaz saati yok)
const MAX_SCAN = 1000; // en fazla bu kadar mesaja bakılır
const pendingPurge = new Map(); // onay bekleyen silmeler

function todayStartTR() {
  const now = Date.now();
  return Math.floor((now + TR_OFFSET) / DAY) * DAY - TR_OFFSET;
}

// Kanalda aşağıdan yukarı tarar: since'den yeni, kisi filtresine uyan, sabitlenmemiş mesajların id'leri
async function collectMessages(channel, { since = 0, kisi = null, limit = Infinity }) {
  const ids = [];
  const twoWeeks = Date.now() - 14 * DAY + 60_000; // Discord 14 günden eski mesajları toplu silmez
  let before;
  let scanned = 0;
  let capped = false;
  while (ids.length < limit && scanned < MAX_SCAN) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (!batch.size) break;
    let stop = false;
    for (const m of batch.values()) {
      scanned++;
      if (m.createdTimestamp < Math.max(since, twoWeeks)) { stop = true; break; }
      if (m.pinned) continue;
      if (kisi && m.author.id !== kisi.id) continue;
      ids.push(m.id);
      if (ids.length >= limit) break;
    }
    if (stop) break;
    before = batch.last().id;
  }
  if (scanned >= MAX_SCAN && ids.length < limit) capped = true;
  return { ids, capped };
}

async function deleteIds(channel, ids) {
  let n = 0;
  for (let k = 0; k < ids.length; k += 100) {
    const done = await channel.bulkDelete(ids.slice(k, k + 100), true);
    n += done.size;
  }
  return n;
}

async function cmdPurge(i) {
  if (!getPlan(i.guild.id).purge) {
    return reply(i, `🔒 Toplu mesaj silme **Pro** ve **Premium** plan özelliği. Planlar: ${SITE}`);
  }
  if (!i.memberPermissions || !i.memberPermissions.has(PermissionFlagsBits.ManageMessages)) {
    return reply(i, 'Bu komut için **Mesajları Yönet** yetkisi gerekli.');
  }
  const ch = i.channel;
  const me = i.guild.members.me;
  const perms = ch && ch.permissionsFor ? ch.permissionsFor(me) : null;
  if (!perms || !perms.has(['ViewChannel', 'ReadMessageHistory', 'ManageMessages'])) {
    return reply(i, 'Botun bu kanalda **Mesajları Yönet** ve **Mesaj Geçmişini Oku** yetkisi yok. Kanal ya da bot rolü ayarlarından bu yetkileri ver.');
  }

  const sub = i.options.getSubcommand();
  const kisi = i.options.getUser('kisi');
  await i.deferReply({ flags: EPHEMERAL });

  let opts, label, needConfirm = false;
  if (sub === 'son') {
    const n = i.options.getInteger('adet');
    opts = { limit: n, kisi };
    label = kisi ? `<@${kisi.id}> kişisinin son ${n} mesajı` : `son ${n} mesaj`;
  } else if (sub === 'bugun') {
    opts = { since: todayStartTR(), kisi };
    label = kisi ? `bugün <@${kisi.id}> kişisinin mesajları` : 'bugün atılan tüm mesajlar';
    needConfirm = true;
  } else {
    const mins = Number(i.options.getString('sure'));
    opts = { since: Date.now() - mins * 60_000, kisi };
    label = `<@${kisi.id}> kişisinin son ${mins >= 1440 ? mins / 1440 + ' gün' : mins >= 60 ? mins / 60 + ' saat' : mins + ' dk'} içindeki mesajları`;
    needConfirm = mins >= 1440;
  }

  const { ids, capped } = await collectMessages(ch, opts);
  if (!ids.length) return i.editReply({ content: 'Silinecek mesaj bulamadım. (14 günden eski ve sabitlenmiş mesajlar silinmez.)' });

  if (needConfirm && ids.length > 10) {
    const key = `${i.id}`;
    pendingPurge.set(key, { user: i.user.id, channelId: ch.id, ids, exp: Date.now() + 120_000 });
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`sil:ok:${key}`).setLabel(`Evet, ${ids.length} mesajı sil`).setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`sil:no:${key}`).setLabel('Vazgeç').setStyle(ButtonStyle.Secondary)
    );
    return i.editReply({
      content: `⚠️ Bu kanalda **${label}** silinecek: **${ids.length} mesaj**${capped ? ' (en yeni 1000 mesajla sınırlı, kalanlar için komutu tekrar çalıştır)' : ''}. Bu işlem geri alınamaz. 2 dakika içinde onayla.`,
      components: [row],
      allowedMentions: { parse: [] },
    });
  }

  const n = await deleteIds(ch, ids);
  return i.editReply({ content: `🗑️ ${n} mesaj silindi (${label}).${capped ? ' Daha fazlası olabilir, gerekirse komutu tekrar çalıştır.' : ''}`, allowedMentions: { parse: [] } });
}

// /sil onay düğmeleri (customId: sil:ok:<id> / sil:no:<id>)
async function handleButton(i) {
  if (!i.isButton() || !i.customId.startsWith('sil:')) return false;
  const [, act, key] = i.customId.split(':');
  const p = pendingPurge.get(key);
  if (!p || p.exp < Date.now()) {
    pendingPurge.delete(key);
    await i.update({ content: 'Bu onayın süresi doldu, komutu tekrar çalıştır.', components: [] }).catch(() => {});
    return true;
  }
  if (i.user.id !== p.user) {
    await i.reply({ content: 'Bu onay sana ait değil.', flags: EPHEMERAL }).catch(() => {});
    return true;
  }
  pendingPurge.delete(key);
  if (act !== 'ok') {
    await i.update({ content: 'Vazgeçildi, mesajlar silinmedi.', components: [] }).catch(() => {});
    return true;
  }
  try {
    await i.update({ content: 'Siliniyor...', components: [] });
    const ch = i.guild.channels.cache.get(p.channelId);
    const n = ch ? await deleteIds(ch, p.ids) : 0;
    await i.editReply({ content: `🗑️ ${n} mesaj silindi.` });
  } catch (err) {
    console.error('Silme hatası:', err.message);
    await i.editReply({ content: 'Silme sırasında bir hata oldu. Botun yetkilerini kontrol et.' }).catch(() => {});
  }
  return true;
}

function needManage(i) {
  if (i.memberPermissions && i.memberPermissions.has(manage)) return true;
  reply(i, 'Bu komut için **Sunucuyu Yönet** yetkisi gerekli.');
  return false;
}

async function cmdPlan(i) {
  const tier = getTier(i.guild.id);
  const p = PLANS[tier];
  const until = db.guilds[i.guild.id]?.plan?.until;
  const yes = (v) => (v ? '✅' : '❌');
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`${i.guild.name} • ${p.name} planı`)
    .setDescription(
      [
        until && tier !== 'basic' ? `Bitiş tarihi: **${fmtDate(until)}**\n` : '',
        `🎵 Müzik kuyruğu: **${p.queue === Infinity ? 'Sınırsız' : p.queue + ' şarkı'}**`,
        `💾 Şarkıyı kaydet ve devam et (.stop / .gel): ${yes(p.save)}`,
        `👋 Özel hoş geldin mesajı ve otomatik rol: ${yes(p.custom)}`,
        `🚪 Giriş-çıkış kaydı: **${p.logDays} gün**`,
        `🏆 Sunucu istatistik ve adam asmaca sıralaması: ${yes(p.top)}`,
        `🎮 Oyunlar: ${p.gameCdMin ? `her oyun saatte **1 kez**` : '**Sınırsız**'}`,
        `🔊 Boşta kalma: ${p.idleMs ? `müzik yokken **${Math.round(p.idleMs / 60000)} dk** sonra ses kanalından çıkar` : 'Müzik yokken kanalda kalır'}`,
        `🧹 Toplu mesaj silme (/sil): ${yes(p.purge)}`,
        `📈 Haftalık ve aylık sunucu raporu (/rapor): ${yes(p.report)}`,
        `📢 Reklam: ${p.ads ? '6 saatte bir tanıtım mesajı (Pro ve Premium\'da yok)' : 'Yok'}`,
      ]
        .filter(Boolean)
        .join('\n')
    )
    .setFooter({ text: tier === 'premium' ? 'Teşekkürler!' : 'Planları görmek için xaiw.net' });
  return i.reply({ embeds: [embed], flags: EPHEMERAL });
}

// ---------- Hoş geldin ----------

const DEFAULT_WELCOME = '👋 Hoş geldin {kullanici}! **{sunucu}** sunucusuna katıldın. Seninle birlikte {sayi} kişiyiz.';

async function cmdWelcome(i) {
  if (!needManage(i)) return;
  const g = G(i.guild.id);
  const sub = i.options.getSubcommand();

  if (sub === 'kapat') {
    delete g.welcome;
    saveSoon();
    return reply(i, '✅ Hoş geldin mesajı kapatıldı.');
  }

  const channel = i.options.getChannel('kanal');
  const msg = i.options.getString('mesaj');
  const role = i.options.getRole('rol');
  const plan = getPlan(i.guild.id);

  if (!canSendIn(channel, i.guild.members.me)) {
    return reply(i, '❌ Bu kanala mesaj yazamıyorum. Botun kanalı görme ve mesaj yazma iznini kontrol et.');
  }
  if ((msg || role) && !plan.custom) {
    return reply(i, '🔒 Özel mesaj ve otomatik rol **Pro** plan özelliği. Basic planda hazır mesaj kullanılır. Kanalı tek başına seçebilirsin: `/hosgeldin ayarla kanal:#kanal`');
  }
  if (role && (role.id === i.guild.id || role.managed || !role.editable)) {
    return reply(i, '❌ Bu rolü veremem. Rol, botun rolünden daha yukarıda ya da özel bir rol olabilir. Bot rolünü bu rolün üstüne taşı.');
  }

  g.welcome = {
    channel: channel.id,
    message: plan.custom && msg ? msg : (g.welcome && plan.custom ? g.welcome.message : undefined),
    role: plan.custom && role ? role.id : (g.welcome && plan.custom ? g.welcome.role : undefined),
  };
  saveSoon();
  const sample = renderWelcome(g.welcome.message, i.member, i.guild);
  return reply(i, `✅ Hoş geldin mesajı ${channel} kanalına ayarlandı.\n**Örnek:** ${sample}`, {
    allowedMentions: { parse: [] },
  });
}

function renderWelcome(template, member, guild) {
  return (template || DEFAULT_WELCOME)
    .replaceAll('{kullanici}', `<@${member.id}>`)
    .replaceAll('{sunucu}', guild.name)
    .replaceAll('{sayi}', String(guild.memberCount));
}

async function onMemberAdd(member) {
  const guild = member.guild;
  if (!member.user.bot) bumpDaily(guild.id, { j: 1 });
  const g = db.guilds[guild.id];
  if (!g) return;
  const plan = getPlan(guild.id);

  if (g.welcome) {
    const ch = guild.channels.cache.get(g.welcome.channel);
    if (canSendIn(ch, guild.members.me)) {
      ch.send({
        content: renderWelcome(plan.custom ? g.welcome.message : undefined, member, guild),
        allowedMentions: { users: [member.id] },
      }).catch(() => {});
    }
    if (plan.custom && g.welcome.role) {
      const role = guild.roles.cache.get(g.welcome.role);
      if (role && role.editable) member.roles.add(role).catch(() => {});
    }
  }

  if (g.log) {
    logEvent(guild, g, 'join', member.user, member.user.createdTimestamp);
  }
}

// ---------- Giriş-çıkış kaydı ----------

function logEvent(guild, g, type, user, extraTs) {
  if (!g.events) g.events = [];
  g.events.push({ t: Date.now(), k: type, id: user.id, n: user.tag || user.username });
  if (g.events.length > MAX_EVENTS) g.events.splice(0, g.events.length - MAX_EVENTS);
  saveSoon();

  const ch = guild.channels.cache.get(g.log.channel);
  if (!canSendIn(ch, guild.members.me)) return;
  const join = type === 'join';
  const embed = new EmbedBuilder()
    .setColor(join ? 0x57f287 : 0xed4245)
    .setTitle(join ? '📥 Sunucuya katıldı' : '📤 Sunucudan ayrıldı')
    .setDescription(`<@${user.id}> (${user.tag || user.username})`)
    .addFields({ name: 'ID', value: user.id, inline: true })
    .setTimestamp();
  if (join && extraTs) embed.addFields({ name: 'Hesap oluşturulma', value: fmtDate(extraTs), inline: true });
  ch.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch(() => {});
}

async function onMemberRemove(member) {
  if (!member.user.bot) bumpDaily(member.guild.id, { l: 1 });
  const g = db.guilds[member.guild.id];
  if (!g || !g.log) return;
  logEvent(member.guild, g, 'leave', member.user);
}

async function cmdLog(i) {
  if (!needManage(i)) return;
  const g = G(i.guild.id);
  const sub = i.options.getSubcommand();
  const plan = getPlan(i.guild.id);

  if (sub === 'ayarla') {
    const channel = i.options.getChannel('kanal');
    if (!canSendIn(channel, i.guild.members.me)) {
      return reply(i, '❌ Bu kanala mesaj yazamıyorum. Botun kanalı görme ve mesaj yazma iznini kontrol et.');
    }
    g.log = { channel: channel.id };
    saveSoon();
    return reply(i, `✅ Giriş-çıkış kaydı açıldı, log kanalı: ${channel}. Kayıtlar **${plan.logDays} gün** saklanır.`);
  }

  if (sub === 'kapat') {
    delete g.log;
    delete g.events;
    saveSoon();
    return reply(i, '✅ Giriş-çıkış kaydı kapatıldı ve saklanan kayıtlar silindi.');
  }

  // gecmis
  if (!g.log) return reply(i, 'Kayıt kapalı. Açmak için `/kayit ayarla` kullan.');
  const limit = i.options.getInteger('adet') || 10;
  const since = Date.now() - plan.logDays * DAY;
  const list = (g.events || []).filter((e) => e.t >= since).slice(-limit).reverse();
  if (!list.length) return reply(i, 'Henüz kayıt yok.');
  const lines = list.map(
    (e) => `${e.k === 'join' ? '📥' : '📤'} <t:${Math.floor(e.t / 1000)}:R> • <@${e.id}> (${e.n})`
  );
  return i.reply({
    content: `**Son ${list.length} kayıt** (${plan.logDays} gün saklanır)\n${lines.join('\n')}`.slice(0, 1990),
    flags: EPHEMERAL,
    allowedMentions: { parse: [] },
  });
}

// ---------- İstatistikler ----------

const voiceSince = new Map(); // "guildId:userId" -> başlangıç zamanı (ms)

function addStat(guildId, userId, field, amount) {
  const g = G(guildId);
  if (!g.stats[userId]) g.stats[userId] = { m: 0, v: 0 };
  g.stats[userId][field] += amount;
  bumpDaily(guildId, { [field]: amount }, userId);
  saveSoon();
}

// Sunucu raporları için günlük toplamlar: m mesaj, v ses (sn), j giren, l çıkan.
// Üye bazlı günlük sayılar yalnızca Premium sunucularda ve en fazla 70 gün tutulur ("en aktif üyeler" için).
function bumpDaily(guildId, patch, userId) {
  const g = G(guildId);
  if (!g.daily) g.daily = {};
  const k = dayKey(Date.now());
  const d = g.daily[k] || (g.daily[k] = { m: 0, v: 0, j: 0, l: 0 });
  for (const [f, n] of Object.entries(patch)) d[f] = (d[f] || 0) + n;
  if (userId && (patch.m || patch.v) && getTier(guildId) === 'premium') {
    if (!d.u) d.u = {};
    if (d.u[userId] || Object.keys(d.u).length < 500) {
      const u = d.u[userId] || (d.u[userId] = [0, 0]);
      u[0] += patch.m || 0;
      u[1] += patch.v || 0;
    }
  }
}

function onMessage(message) {
  if (message.author.bot || !message.guild) return;
  addStat(message.guild.id, message.author.id, 'm', 1);
}

function onVoiceState(oldS, newS) {
  const member = newS.member || oldS.member;
  if (!member || member.user.bot) return;
  const key = `${newS.guild.id}:${member.id}`;
  const wasIn = !!oldS.channelId;
  const isIn = !!newS.channelId;

  if (!wasIn && isIn) {
    voiceSince.set(key, Date.now());
  } else if (wasIn && !isIn) {
    const start = voiceSince.get(key);
    voiceSince.delete(key);
    if (start) addStat(newS.guild.id, member.id, 'v', Math.floor((Date.now() - start) / 1000));
  }
}

// Süren ses oturumlarını kaydet (kopma/yeniden başlatma durumunda kayıp olmasın)
function flushVoice() {
  const now = Date.now();
  for (const [key, start] of voiceSince) {
    const [guildId, userId] = key.split(':');
    const sec = Math.floor((now - start) / 1000);
    if (sec > 0) addStat(guildId, userId, 'v', sec);
    voiceSince.set(key, now);
  }
}

function prune() {
  const oldest = dayKey(Date.now() - 70 * DAY);
  for (const g of Object.values(db.guilds)) {
    if (!g || !g.daily) continue;
    for (const k of Object.keys(g.daily)) if (k < oldest) delete g.daily[k];
  }
  for (const [id, g] of Object.entries(db.guilds)) {
    if (!g || !g.events) continue;
    const since = Date.now() - getPlan(id).logDays * DAY;
    g.events = g.events.filter((e) => e.t >= since);
  }
  saveSoon();
}

async function cmdStats(i) {
  const user = i.options.getUser('kullanici') || i.user;
  if (user.bot) return reply(i, 'Botların istatistiği tutulmaz.');
  const g = G(i.guild.id);
  flushVoice();
  const s = g.stats[user.id] || { m: 0, v: 0 };
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`📊 ${user.username} istatistikleri`)
    .addFields(
      { name: '💬 Mesaj', value: String(s.m), inline: true },
      { name: '🎙️ Ses', value: fmtDuration(s.v), inline: true }
    )
    .setFooter({ text: 'Botun eklendiği günden beri' });
  return i.reply({ embeds: [embed], flags: EPHEMERAL });
}

async function cmdTop(i) {
  if (!getPlan(i.guild.id).top) {
    return reply(i, '🔒 Sunucu sıralaması **Pro** plan özelliği. Kendi istatistiğin için `/istatistik` kullanabilirsin.');
  }
  const g = G(i.guild.id);
  flushVoice();
  const field = i.options.getString('tur') === 'ses' ? 'v' : 'm';
  const rows = Object.entries(g.stats)
    .filter(([, s]) => s[field] > 0)
    .sort((a, b) => b[1][field] - a[1][field])
    .slice(0, 10);
  if (!rows.length) return reply(i, 'Henüz veri yok.');
  const medals = ['🥇', '🥈', '🥉'];
  const lines = rows.map(([id, s], idx) => {
    const val = field === 'v' ? fmtDuration(s.v) : `${s.m} mesaj`;
    return `${medals[idx] || `**${idx + 1}.**`} <@${id}> • ${val}`;
  });
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(field === 'v' ? '🎙️ Ses sıralaması' : '💬 Mesaj sıralaması')
    .setDescription(lines.join('\n'));
  return i.reply({ embeds: [embed], allowedMentions: { parse: [] } });
}

// ---------- Yardım ----------

function helpEmbed() {
  const p = PREFIX;
  return new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('XaIW • Komutlar')
    .setDescription('Müzik komutları `' + p + '` ile, diğerleri `/` ile kullanılır. Ayrıntılar: ' + SITE)
    .addFields(
      {
        name: '🎵 Müzik',
        value: [
          `\`${p}play\` (\`${p}p\`): şarkı adı, YouTube veya Spotify linki çalar`,
          `\`${p}skip\` (\`${p}s\`): atlar, \`${p}s 5\` ile 5 şarkı atlar`,
          `\`${p}queue\` (\`${p}q\`): sırayı gösterir`,
          `\`${p}loop\` (\`${p}l\`): tekrar modunu açar/kapatır`,
          `\`${p}rastgele\` (\`${p}r\`): rastgele bir şarkı çalar`,
          `\`${p}rastgelevideo\` (\`${p}rv\`): sohbete rastgele komik bir video atar`,
          `\`${p}stop\` (\`${p}st\`) ve \`${p}gel\` (\`${p}g\`): durdur ve kaldığın yerden devam et (Pro)`,
        ].join('\n'),
      },
      {
        name: '⚙️ Sunucu (yönetici)',
        value: [
          '`/hosgeldin ayarla` `/hosgeldin kapat`: yeni üyeleri karşılama',
          '`/kayit ayarla` `/kayit kapat` `/kayit gecmis`: giriş-çıkış kaydı',
          '`/sil son` `/sil bugun` `/sil kullanici`: toplu mesaj silme (Pro, Mesajları Yönet yetkisi)',
          '`/rapor kanal` `/rapor kapat` `/rapor ac` `/rapor simdi`: haftalık ve aylık sunucu raporu (Premium)',
        ].join('\n'),
      },
      {
        name: '📊 İstatistik ve plan',
        value: '`/istatistik`: mesaj ve ses süren • `/siralama`: sunucu sıralaması (Pro) • `/plan`: sunucunun planı',
      },
      {
        name: '⚽ Futbol',
        value: '`/maçözetleri`: son 2 günün en yeni Süper Lig, Şampiyonlar Ligi, Konferans Ligi, Dünya Kupası, Premier Lig, La Liga ve Bundesliga özetleri',
      },
      {
        name: '🎮 Oyunlar',
        value: '`/blackjack` `/adamasmaca` `/asmacasiralama` `/tkm` `/dortbagla` `/gemibatir` `/xox`',
      },
      {
        name: '😄 Eğlence',
        value: '`/tokat` `/askmetre` `/kedi` `/zar`: kullanıcıya sağ tık → Uygulamalar menüsünden de çalışır',
      }
    )
    .setFooter({ text: 'Destek ve plan bilgisi: xaiw.net' });
}

// .komutlar / .yardim / .help
async function yardim(message) {
  return message.reply({ embeds: [helpEmbed()], allowedMentions: { repliedUser: false } });
}

// ---------- Reklam (sadece Basic plan) ----------
// Basic plandaki sunucularda 6 saatte bir tanıtım mesajı gönderilir.
// Pro ve Premium'da reklam yoktur. Yeni eklenen sunucuya ilk reklam 6 saat sonra gider.

const lastChannel = new Map(); // guildId -> son komut kullanılan kanal

function pickAdChannel(guild) {
  const me = guild.members.me;
  const remembered = guild.channels.cache.get(lastChannel.get(guild.id) || (db.guilds[guild.id] || {}).lastCh);
  if (canSendIn(remembered, me)) return remembered;
  if (canSendIn(guild.systemChannel, me)) return guild.systemChannel;
  return null;
}

async function sendAd(guild) {
  const ch = pickAdChannel(guild);
  if (!ch) return false;
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('📢 XaIW ile sunucun daha canlı')
    .setDescription(
      'Bu sunucu XaIW\'in ücretsiz **Basic** planını kullanıyor. Müzik, oyunlar, hoş geldin mesajı, giriş-çıkış kaydı ve istatistikler tek botta.\n\n' +
        '**Pro** ve **Premium** planlarda reklam gösterilmez, müzik kuyruğu büyür ve daha fazla özellik açılır.'
    )
    .setFooter({ text: 'Bu mesaj Basic planda 6 saatte bir gösterilir. Komutlar için /komutlar' });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setLabel('xaiw.net').setStyle(ButtonStyle.Link).setURL(SITE)
  );
  await ch.send({ embeds: [embed], components: [row], allowedMentions: { parse: [] } });
  return true;
}

async function adTick(bot) {
  const now = Date.now();
  for (const guild of bot.guilds.cache.values()) {
    try {
      if (getPlan(guild.id).ads === false) continue;
      const g = G(guild.id);
      if (!g.adLast) { // ilk kez görülüyor: sayacı başlat, hemen reklam atma
        g.adLast = now;
        saveSoon();
        continue;
      }
      if (now - g.adLast < AD_INTERVAL) continue;
      g.adLast = now; // başarısız olsa da 6 saat sonra tekrar dene, spam olmasın
      saveSoon();
      await sendAd(guild);
    } catch (err) {
      console.error('Reklam hatası:', guild.name, err.message);
    }
  }
}

// ---------- Başlatma ----------

function rememberChannel(guildId, channelId) {
  if (lastChannel.get(guildId) === channelId) return;
  lastChannel.set(guildId, channelId);
  G(guildId).lastCh = channelId;
  saveSoon();
}

// ---------- Plan süresi hatırlatmaları ----------
// Süre bitmeden 3 gün ve 1 gün kala sunucuya ve sahibe (OWNER_ID) haber verilir.
// Süre dolunca sunucu zaten Basic olur (getTier), burada sadece bildirim gönderilir.
const WARN = [
  { key: 'n3', ms: 3 * DAY, label: '3 gün' },
  { key: 'n1', ms: 1 * DAY, label: '1 gün' },
];

async function notifyOwner(bot, text) {
  try {
    if (!process.env.OWNER_ID) return;
    const u = await bot.users.fetch(process.env.OWNER_ID);
    await u.send(text);
  } catch {}
}

async function sendNotice(guild, title, desc) {
  const ch = pickAdChannel(guild);
  if (!ch) return false;
  const embed = new EmbedBuilder().setColor(0x5865f2).setTitle(title).setDescription(desc);
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setLabel('xaiw.net').setStyle(ButtonStyle.Link).setURL(SITE)
  );
  await ch.send({ embeds: [embed], components: [row], allowedMentions: { parse: [] } });
  return true;
}

async function expiryTick(bot) {
  const now = Date.now();
  for (const [id, g] of Object.entries(db.guilds)) {
    const p = g && g.plan;
    if (!p || !p.until || !PLANS[p.tier]) continue;
    const guild = bot.guilds.cache.get(id);
    const name = guild ? guild.name : id;
    const tier = PLANS[p.tier].name;
    try {
      if (p.until <= now) {
        if (p.endNotified) continue;
        p.endNotified = true;
        saveSoon();
        let sent = false;
        if (guild) {
          sent = await sendNotice(
            guild,
            `⏰ XaIW ${tier} planın sona erdi`,
            'Sunucun Basic plana döndü: müzik kuyruğu 10 şarkı, 6 saatte bir tanıtım mesajı ve diğer Basic sınırları geçerli.\n' +
              'Kaldığın yerden devam etmek için planı yenileyebilirsin.'
          ).catch(() => false);
        }
        await notifyOwner(bot, `⏰ **${name}** (${id}) • ${tier} planı bitti. Sunucuya bildirim ${sent ? 'gönderildi' : 'gönderilemedi (kanal bulunamadı)'}.`);
        continue;
      }
      const left = p.until - now;
      const due = WARN.filter((w) => left <= w.ms && !p[w.key]).pop();
      if (!due) continue;
      for (const w of WARN) if (left <= w.ms) p[w.key] = true; // aynı süre içinde iki kez uyarma
      saveSoon();
      let sent = false;
      if (guild) {
        sent = await sendNotice(
          guild,
          `⏰ XaIW ${tier} planın ${due.label} içinde bitiyor`,
          `Bitiş tarihi: **${fmtDate(p.until)}**\nKesintisiz devam etmek için planı süre dolmadan yenileyebilirsin.`
        ).catch(() => false);
      }
      await notifyOwner(bot, `⏰ **${name}** (${id}) • ${tier} planı ${due.label} içinde bitiyor (${fmtDate(p.until)}). Sunucuya bildirim ${sent ? 'gönderildi' : 'gönderilemedi'}.`);
    } catch (err) {
      console.error('Plan bildirimi hatası:', err.message);
    }
  }
}

// ---------- Günlük yedek ----------
// Her gün sunucu.json kopyalanır (~/xaiw-yedek, son 14 gün). Her pazartesi bir kopya sahibine DM ile gider,
// böylece sunucu diski bozulsa bile elinde bir kopya olur.
const BACKUP_DIR = path.join(__dirname, '..', 'xaiw-yedek');

async function backupTick(bot) {
  try {
    saveNow();
    if (!fs.existsSync(FILE)) return;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const dest = path.join(BACKUP_DIR, `sunucu-${day}.json`);
    if (fs.existsSync(dest)) return;
    fs.copyFileSync(FILE, dest);
    console.log('Yedek alındı:', dest);
    const files = fs.readdirSync(BACKUP_DIR).filter((n) => /^sunucu-\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort();
    for (const n of files.slice(0, -14)) {
      try { fs.unlinkSync(path.join(BACKUP_DIR, n)); } catch {}
    }
    if (new Date().getUTCDay() === 1 && process.env.OWNER_ID && fs.statSync(dest).size < 8 * 1024 * 1024) {
      const u = await bot.users.fetch(process.env.OWNER_ID);
      await u.send({ content: `Haftalık XaIW yedeği (${day}).`, files: [{ attachment: dest, name: `sunucu-${day}.json` }] });
    }
  } catch (err) {
    console.error('Yedek alınamadı:', err.message);
  }
}

// ---------- Panel verileri ----------
const PRICES = { pro: 49.9, premium: 99.9 }; // sadece "tahmini aylık gelir" için

function guildRow(guild) {
  const id = guild.id;
  const g = db.guilds[id] || {};
  let msgs = 0, voice = 0, users = 0;
  for (const st of Object.values(g.stats || {})) {
    msgs += st.m || 0;
    voice += st.v || 0;
    users++;
  }
  if (g.name !== guild.name) {
    G(id).name = guild.name;
    saveSoon();
  }
  const until = g.plan && g.plan.until;
  return {
    id,
    name: guild.name,
    icon: guild.iconURL ? guild.iconURL({ size: 64 }) : null,
    members: guild.memberCount,
    ownerId: guild.ownerId,
    joinedAt: guild.joinedTimestamp || g.joinedAt || null,
    lastActive: g.lastActive || null,
    tier: getTier(id),
    until: until || null,
    expired: !!(g.plan && g.plan.until <= Date.now()),
    msgs,
    voiceSec: voice,
    trackedUsers: users,
    history: (g.history || []).slice(0, 10),
  };
}

function panelOverview(bot) {
  const now = Date.now();
  const guilds = [...bot.guilds.cache.values()].map(guildRow);
  const sales = [];
  for (const [id, g] of Object.entries(db.guilds)) {
    if (!g || !g.history) continue;
    const name = (bot.guilds.cache.get(id) || {}).name || g.name || id;
    for (const h of g.history) sales.push({ guildId: id, name, ...h });
  }
  sales.sort((a, b) => b.at - a.at);
  const monthStart = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Istanbul' }));
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  const sum = (arr) => arr.reduce((t, x) => t + (x.amount || 0), 0);
  const paid = guilds.filter((x) => x.tier !== 'basic');
  const totals = {
    guilds: guilds.length,
    members: guilds.reduce((t, x) => t + (x.members || 0), 0),
    paid: paid.length,
    pro: paid.filter((x) => x.tier === 'pro').length,
    premium: paid.filter((x) => x.tier === 'premium').length,
    expiringSoon: paid.filter((x) => x.until && x.until - now < 7 * DAY).length,
    joined24h: guilds.filter((x) => x.joinedAt && now - x.joinedAt < DAY).length,
    joined7d: guilds.filter((x) => x.joinedAt && now - x.joinedAt < 7 * DAY).length,
    active24h: guilds.filter((x) => x.lastActive && now - x.lastActive < DAY).length,
    estMonthly: paid.reduce((t, x) => t + (PRICES[x.tier] || 0), 0),
    revenueAll: sum(sales),
    revenueMonth: sum(sales.filter((x) => x.at >= monthStart.getTime())),
  };
  return {
    now,
    totals,
    guilds,
    sales: sales.slice(0, 200),
    joined: db.joined.slice(0, 50),
    departed: db.departed.slice(0, 50),
    blocked: Object.entries(db.blocked).map(([id, b]) => ({ id, ...b })),
    audit: db.audit.slice(0, 100),
  };
}

// Plan değişince (panelden verme / uzatma / silme) sunucuya hangi planda olduğunu bildir
const PLAN_TEXT = {
  pro: 'Reklamlar kalktı • Müzik sırası 100 şarkı • Oyunlarda bekleme yok • `/sil` ile mesaj temizleme • Bot ses kanalında müzik bitince de kalır',
  premium: 'Reklamlar kalktı • Sınırsız müzik sırası • Oyunlarda bekleme yok • `/sil` ile mesaj temizleme • Bot ses kanalında müzik bitince de kalır • En uzun log geçmişi • Haftalık ve aylık sunucu raporu (`/rapor`)',
  basic: 'Reklamlar 6 saatte bir gösterilir • Müzik sırası 10 şarkı • Her oyun saatte bir oynanabilir • Bot müzik bitince 3 dk sonra ses kanalından çıkar',
};

async function notifyPlanChange(guild, tier, until, extended) {
  if (tier === 'basic') {
    return sendNotice(guild, 'ℹ️ Sunucunun planı: Basic', `Bu sunucu şu an **Basic** planda.\n${PLAN_TEXT.basic}\n\nPro ve Premium için \`/plan\` yazabilir ya da xaiw.net adresine bakabilirsiniz.`);
  }
  const left = Math.max(1, Math.ceil((until - Date.now()) / DAY));
  return sendNotice(
    guild,
    `✅ Sunucunun planı: ${PLANS[tier].name}`,
    `Bu sunucu şu an **${PLANS[tier].name}** planda${extended ? ' (süre uzatıldı)' : ''}.\nBitiş: **${fmtDate(until)}** (${left} gün)\n\n${PLAN_TEXT[tier]}\n\nTeşekkürler! Ayrıntılar için \`/plan\` yazabilirsiniz.`
  );
}

// ---------- Haftalık / aylık raporlar ----------
// Türkiye saati sabit UTC+3 (yaz saati yok). Tüm gün sınırları buna göre hesaplanır.
const trShift = (ms) => new Date(ms + TR_OFFSET);
const trMidnight = (y, m, d) => Date.UTC(y, m, d) - TR_OFFSET;
const dayKey = (ms) => trShift(ms).toISOString().slice(0, 10);
const MONTHS_TR = ['Oca', 'Şub', 'Mar', 'Nis', 'May', 'Haz', 'Tem', 'Ağu', 'Eyl', 'Eki', 'Kas', 'Ara'];
const fmtDay = (ms) => {
  const d = trShift(ms);
  return `${d.getUTCDate()} ${MONTHS_TR[d.getUTCMonth()]}`;
};
const fmtTL = (n) => '₺' + Number(n || 0).toLocaleString('tr-TR', { maximumFractionDigits: 2 });

function countCmd(name) {
  if (!name || typeof name !== 'string') return;
  name = name.toLowerCase().slice(0, 32);
  const k = dayKey(Date.now());
  const d = db.daily[k] || (db.daily[k] = {});
  if (!d.cmds) d.cmds = {};
  d.cmds[name] = (d.cmds[name] || 0) + 1;
  saveSoon();
}

// Günün sonunda durumu karşılaştırabilmek için her saat anlık sunucu sayılarını kaydeder
function snapshotTick(bot) {
  const now = Date.now();
  let pro = 0, premium = 0, active24h = 0, members = 0;
  for (const guild of bot.guilds.cache.values()) {
    const t = getTier(guild.id);
    if (t === 'pro') pro++;
    if (t === 'premium') premium++;
    members += guild.memberCount || 0;
    const g = db.guilds[guild.id];
    if (g && g.lastActive && now - g.lastActive < DAY) active24h++;
  }
  const k = dayKey(now);
  const d = db.daily[k] || (db.daily[k] = {});
  d.snap = { guilds: bot.guilds.cache.size, pro, premium, active24h, members };
  const keys = Object.keys(db.daily).sort();
  while (keys.length > 400) delete db.daily[keys.shift()];
  saveSoon();
}

// range: week | lastweek | month | lastmonth | custom (from/to: YYYY-MM-DD, to dahil)
function reportRange(range, from, to) {
  const now = Date.now();
  const t = trShift(now);
  const y = t.getUTCFullYear(), m = t.getUTCMonth(), d = t.getUTCDate();
  const today = trMidnight(y, m, d);
  const mondayThis = today - ((t.getUTCDay() + 6) % 7) * DAY;
  if (range === 'lastweek') return { from: mondayThis - 7 * DAY, to: mondayThis, label: 'Geçen hafta' };
  if (range === 'month') return { from: trMidnight(y, m, 1), to: now, label: 'Bu ay' };
  if (range === 'lastmonth') return { from: trMidnight(y, m - 1, 1), to: trMidnight(y, m, 1), label: 'Geçen ay' };
  if (range === 'custom') {
    const ok = (x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''));
    if (!ok(from) || !ok(to)) throw new Error('Tarihleri GG.AA.YYYY seçerek gir');
    const f = Date.parse(from + 'T00:00:00+03:00');
    const e = Date.parse(to + 'T00:00:00+03:00') + DAY;
    if (!Number.isFinite(f) || !Number.isFinite(e) || e <= f) throw new Error('Bitiş tarihi başlangıçtan önce olamaz');
    if (e - f > 400 * DAY) throw new Error('En fazla 400 günlük aralık seçilebilir');
    return { from: f, to: Math.min(e, now), label: 'Özel aralık' };
  }
  return { from: mondayThis, to: now, label: 'Bu hafta' };
}

function buildReport(bot, rng) {
  const { from, to } = rng;
  const inR = (at) => at >= from && at < to;
  const sales = [];
  for (const [id, g] of Object.entries(db.guilds)) {
    if (!g || !g.history) continue;
    const name = (bot.guilds.cache.get(id) || {}).name || g.name || id;
    for (const h of g.history) if (inR(h.at)) sales.push({ guildId: id, name, ...h });
  }
  sales.sort((a, b) => a.at - b.at);
  const byTier = { pro: { n: 0, rev: 0 }, premium: { n: 0, rev: 0 } };
  let revenue = 0, noAmount = 0;
  for (const x of sales) {
    if (byTier[x.tier]) byTier[x.tier].n++;
    if (x.amount == null) noAmount++;
    else {
      revenue += x.amount;
      if (byTier[x.tier]) byTier[x.tier].rev += x.amount;
    }
  }
  const cmds = {};
  let totalCmds = 0;
  for (const [k, d] of Object.entries(db.daily)) {
    const ms = Date.parse(k + 'T00:00:00+03:00');
    if (!inR(ms) || !d.cmds) continue;
    for (const [c, n] of Object.entries(d.cmds)) {
      cmds[c] = (cmds[c] || 0) + n;
      totalCmds += n;
    }
  }
  const topCmds = Object.entries(cmds).sort((a, b) => b[1] - a[1]).slice(0, 10);
  const joined = db.joined.filter((x) => inR(x.at));
  const departed = db.departed.filter((x) => inR(x.at));
  const now = Date.now();
  const paidNow = [];
  const expiring = [];
  let expiredInRange = 0;
  for (const [id, g] of Object.entries(db.guilds)) {
    if (!g || !g.plan) continue;
    const name = (bot.guilds.cache.get(id) || {}).name || g.name || id;
    if (g.plan.until > now) {
      paidNow.push(g.plan.tier);
      if (g.plan.until - now < 7 * DAY) expiring.push({ id, name, tier: g.plan.tier, until: g.plan.until });
    } else if (inR(g.plan.until)) expiredInRange++;
  }
  expiring.sort((a, b) => a.until - b.until);
  // Dönem sonundaki (ya da en yakın önceki günün) kayıtlı durum
  const keys = Object.keys(db.daily).filter((k) => db.daily[k].snap).sort();
  const lastDay = dayKey(Math.max(from, to - 1));
  const endKey = [...keys].reverse().find((k) => k <= lastDay);
  const startKey = [...keys].reverse().find((k) => k < dayKey(from));
  return {
    from,
    to,
    label: rng.label,
    joined: joined.length,
    departed: departed.length,
    sales,
    byTier,
    revenue,
    noAmount,
    totalCmds,
    topCmds,
    snapEnd: endKey ? db.daily[endKey].snap : null,
    snapStart: startKey ? db.daily[startKey].snap : null,
    now: {
      guilds: bot.guilds.cache.size,
      paid: paidNow.length,
      pro: paidNow.filter((t) => t === 'pro').length,
      premium: paidNow.filter((t) => t === 'premium').length,
      estMonthly: paidNow.reduce((t, x) => t + (PRICES[x] || 0), 0),
    },
    expiring,
    expiredInRange,
  };
}

const mdSafe = (t) => String(t).replace(/[*_`~|>\\]/g, '').slice(0, 60);

function reportEmbed(r) {
  const last = Math.max(r.from, r.to - 1);
  const period = dayKey(r.from) === dayKey(last) ? fmtDay(r.from) : `${fmtDay(r.from)} – ${fmtDay(last)}`;
  const net = r.joined - r.departed;
  const lines = (arr) => arr.join('\n') || '—';
  const e = new EmbedBuilder()
    .setColor(0x1676d6)
    .setTitle(`📊 ${r.label} · ${period}`)
    .addFields(
      { name: 'Sunucular', value: lines([`Giren: **${r.joined}**`, `Çıkan: **${r.departed}**`, `Net: **${net >= 0 ? '+' : ''}${net}**`, `Şu an: **${r.now.guilds}** sunucu`]), inline: true },
      {
        name: 'Satışlar',
        value: lines([
          `Toplam: **${r.sales.length}** işlem`,
          `Pro: **${r.byTier.pro.n}** · Premium: **${r.byTier.premium.n}**`,
          `Ciro: **${fmtTL(r.revenue)}**`,
          r.noAmount ? `⚠️ ${r.noAmount} kayıtta tutar yok` : null,
        ].filter(Boolean)),
        inline: true,
      },
      { name: 'Planlar (şu an)', value: lines([`Ücretli: **${r.now.paid}** (Pro ${r.now.pro} · Premium ${r.now.premium})`, `Tahmini aylık: **${fmtTL(r.now.estMonthly)}**`, `Dönemde biten: **${r.expiredInRange}**`]), inline: false }
    );
  if (r.snapEnd) {
    e.addFields({ name: 'Dönem sonu', value: `Aktif sunucu (son 24 sa): **${r.snapEnd.active24h}** · Toplam üye: **${(r.snapEnd.members || 0).toLocaleString('tr-TR')}**` });
  }
  e.addFields({
    name: 'En çok kullanılan komutlar',
    value: r.topCmds.length ? r.topCmds.map(([c, n], i) => `${i + 1}. \`${c}\` · ${n}`).join('\n') + `\nToplam: ${r.totalCmds}` : 'Bu dönemde kayıt yok (sayım yeni başladıysa normal).',
  });
  if (r.expiring.length) {
    const shown = r.expiring.slice(0, 10).map((x) => `• **${mdSafe(x.name)}** · ${PLANS[x.tier].name} · ${fmtDate(x.until)}`);
    if (r.expiring.length > 10) shown.push(`… ve ${r.expiring.length - 10} sunucu daha`);
    e.addFields({ name: '⏰ 7 gün içinde bitecek planlar (yenileme için yaz)', value: shown.join('\n').slice(0, 1024) });
  }
  e.setFooter({ text: 'XaIW rapor · Türkiye saati' }).setTimestamp();
  return e;
}

// Excel (Türkçe) için ; ayraçlı, UTF-8 BOM'lu. "=" "+" "-" "@" ile başlayan hücreler formül sayılmasın diye başına ' konur.
function reportCsv(r) {
  const cell = (v) => {
    let t = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
    return /[";\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
  };
  const rows = [['Tarih', 'Sunucu ID', 'Sunucu', 'Plan', 'Gün', 'Tutar (TL)', 'Not', 'Yapan']];
  for (const x of r.sales) {
    rows.push([trShift(x.at).toISOString().slice(0, 16).replace('T', ' '), x.guildId, x.name, PLANS[x.tier] ? PLANS[x.tier].name : x.tier, x.days, x.amount == null ? '' : String(x.amount).replace('.', ','), x.note || '', x.by || '']);
  }
  rows.push([], ['Toplam', '', '', '', '', String(r.revenue).replace('.', ','), '', '']);
  return '\ufeff' + rows.map((row) => row.map(cell).join(';')).join('\r\n') + '\r\n';
}

function reportFileName(r) {
  const last = Math.max(r.from, r.to - 1);
  return `xaiw-satislar-${dayKey(r.from)}_${dayKey(last)}.csv`;
}

// Raporu sahibine (OWNER_ID) DM olarak gönderir
async function sendReport(bot, r) {
  if (!process.env.OWNER_ID) throw new Error('OWNER_ID tanımlı değil');
  const user = await bot.users.fetch(process.env.OWNER_ID);
  const payload = { embeds: [reportEmbed(r)] };
  if (r.sales.length) payload.files = [new AttachmentBuilder(Buffer.from(reportCsv(r), 'utf8'), { name: reportFileName(r) })];
  await user.send(payload);
}

// Her saat: zamanı gelen haftalık (pazartesi 09:00) ve aylık (ayın 1'i 09:00) raporu gönder.
// Gönderilen raporun anahtarı kaydedilir; bot kapalıyken kaçan rapor açılınca gönderilir, aynı rapor iki kez gitmez.
async function reportTick(bot) {
  try {
    snapshotTick(bot);
    if (!process.env.OWNER_ID) return;
    const now = Date.now();
    const t = trShift(now);
    const y = t.getUTCFullYear(), m = t.getUTCMonth(), d = t.getUTCDate();
    const today = trMidnight(y, m, d);

    let monday = today - ((t.getUTCDay() + 6) % 7) * DAY;
    if (now < monday + 9 * 3600_000) monday -= 7 * DAY;
    const wKey = dayKey(monday);
    if (db.reports.weekly !== wKey) {
      await sendReport(bot, buildReport(bot, { from: monday - 7 * DAY, to: monday, label: 'Haftalık rapor' }));
      db.reports.weekly = wKey;
      saveSoon();
      console.log('Haftalık rapor gönderildi:', wKey);
    }

    let first = trMidnight(y, m, 1);
    if (now < first + 9 * 3600_000) {
      const p = trShift(first - DAY);
      first = trMidnight(p.getUTCFullYear(), p.getUTCMonth(), 1);
    }
    const mKey = dayKey(first);
    if (db.reports.monthly !== mKey) {
      const f = trShift(first - DAY);
      await sendReport(bot, buildReport(bot, { from: trMidnight(f.getUTCFullYear(), f.getUTCMonth(), 1), to: first, label: 'Aylık rapor' }));
      db.reports.monthly = mKey;
      saveSoon();
      console.log('Aylık rapor gönderildi:', mKey);
    }
  } catch (err) {
    console.error('Rapor gönderilemedi (DM kapalı olabilir):', err.message);
  }
}

// ---------- Premium sunucu raporu (haftalık / aylık) ----------
const DAYS_TR = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];

function sumDaily(g, from, to) {
  const out = { m: 0, v: 0, j: 0, l: 0, users: {}, perDay: {} };
  for (const [k, d] of Object.entries((g && g.daily) || {})) {
    const ms = Date.parse(k + 'T00:00:00+03:00');
    if (!(ms >= from && ms < to)) continue;
    out.m += d.m || 0;
    out.v += d.v || 0;
    out.j += d.j || 0;
    out.l += d.l || 0;
    out.perDay[k] = d.m || 0;
    for (const [uid, [um, uv]] of Object.entries(d.u || {})) {
      const u = out.users[uid] || (out.users[uid] = [0, 0]);
      u[0] += um;
      u[1] += uv;
    }
  }
  return out;
}

const pctChange = (cur, prev) => {
  if (!prev) return cur ? ' (yeni)' : '';
  const p = Math.round(((cur - prev) / prev) * 100);
  return p === 0 ? ' (aynı)' : ` (${p > 0 ? '▲' : '▼'} %${Math.abs(p)})`;
};

function buildGuildReport(guild, range) {
  const g = db.guilds[guild.id] || {};
  const cur = sumDaily(g, range.from, range.to);
  const prev = sumDaily(g, range.prevFrom, range.from);
  const last = range.to - 1;
  const period = dayKey(range.from) === dayKey(last) ? fmtDay(range.from) : `${fmtDay(range.from)} – ${fmtDay(last)}`;
  const net = cur.j - cur.l;
  const top = (idx) =>
    Object.entries(cur.users)
      .filter(([, u]) => u[idx] > 0)
      .sort((a, b) => b[1][idx] - a[1][idx])
      .slice(0, 5)
      .map(([id, u], n) => `${n + 1}. <@${id}> · ${idx === 0 ? u[0].toLocaleString('tr-TR') + ' mesaj' : fmtDuration(u[1])}`)
      .join('\n');
  const bestDay = Object.entries(cur.perDay).sort((a, b) => b[1] - a[1])[0];
  const e = new EmbedBuilder()
    .setColor(0x1676d6)
    .setTitle(`📈 ${range.label} · ${period}`)
    .setAuthor({ name: guild.name })
    .addFields(
      { name: 'Üyeler', value: `Giren: **${cur.j}**\nÇıkan: **${cur.l}**\nNet: **${net >= 0 ? '+' : ''}${net}**\nToplam: **${(guild.memberCount || 0).toLocaleString('tr-TR')}**`, inline: true },
      {
        name: 'Etkinlik',
        value: `💬 **${cur.m.toLocaleString('tr-TR')}** mesaj${pctChange(cur.m, prev.m)}\n🎙️ **${fmtDuration(cur.v)}** ses${pctChange(cur.v, prev.v)}` + (bestDay && bestDay[1] > 0 ? `\n📅 En hareketli gün: **${DAYS_TR[trShift(Date.parse(bestDay[0] + 'T00:00:00+03:00')).getUTCDay()]}**` : ''),
        inline: true,
      }
    );
  const tm = top(0);
  const tv = top(1);
  if (tm) e.addFields({ name: '🏆 En çok mesaj yazanlar', value: tm.slice(0, 1024) });
  if (tv) e.addFields({ name: '🎧 Seste en çok kalanlar', value: tv.slice(0, 1024) });
  if (!cur.m && !cur.v && !cur.j && !cur.l) e.setDescription('Bu dönemde kayıtlı etkinlik yok. Sayım, bot sunucuya eklendiği ve Premium olduğu andan itibaren tutulur.');
  e.setFooter({ text: 'Premium plana dahildir · Kanal: /rapor kanal · Kapatmak için: /rapor kapat' });
  return e;
}

function pickReportChannel(guild) {
  const g = db.guilds[guild.id] || {};
  const me = guild.members.me;
  const set = g.reportCh && guild.channels.cache.get(g.reportCh);
  if (set && canSendIn(set, me)) return set;
  return pickAdChannel(guild);
}

async function sendGuildReport(guild, range) {
  const ch = pickReportChannel(guild);
  if (!ch) return false;
  await ch.send({ embeds: [buildGuildReport(guild, range)], allowedMentions: { parse: [] } });
  return true;
}

// Her saat: Premium sunucuların haftalık (pazartesi 09:00) ve aylık (ayın 1'i 09:00) raporu.
// Premium'a yeni geçen sunucuda sayaç o anki döneme ayarlanır, ilk rapor bir sonraki dönemde gider (boş rapor atılmaz).
async function guildReportTick(bot) {
  const now = Date.now();
  const t = trShift(now);
  const y = t.getUTCFullYear(), m = t.getUTCMonth(), d = t.getUTCDate();
  const today = trMidnight(y, m, d);
  let monday = today - ((t.getUTCDay() + 6) % 7) * DAY;
  if (now < monday + 9 * 3600_000) monday -= 7 * DAY;
  const wKey = dayKey(monday);
  let first = trMidnight(y, m, 1);
  if (now < first + 9 * 3600_000) {
    const pm = trShift(first - DAY);
    first = trMidnight(pm.getUTCFullYear(), pm.getUTCMonth(), 1);
  }
  const mKey = dayKey(first);
  const pm1 = trShift(first - DAY);
  const monthFrom = trMidnight(pm1.getUTCFullYear(), pm1.getUTCMonth(), 1);
  const pm2 = trShift(monthFrom - DAY);
  const monthPrevFrom = trMidnight(pm2.getUTCFullYear(), pm2.getUTCMonth(), 1);

  for (const guild of bot.guilds.cache.values()) {
    try {
      const g = db.guilds[guild.id];
      if (!g || getTier(guild.id) !== 'premium' || g.reportOff) continue;
      if (!g.rep) {
        g.rep = { w: wKey, m: mKey };
        saveSoon();
        continue;
      }
      if (g.rep.w !== wKey) {
        g.rep.w = wKey; // başarısız olsa da bir sonraki dönemi bekle, her saat tekrar denenip spam olmasın
        saveSoon();
        await sendGuildReport(guild, { label: 'Haftalık sunucu raporu', from: monday - 7 * DAY, to: monday, prevFrom: monday - 14 * DAY });
      }
      if (g.rep.m !== mKey) {
        g.rep.m = mKey;
        saveSoon();
        await sendGuildReport(guild, { label: 'Aylık sunucu raporu', from: monthFrom, to: first, prevFrom: monthPrevFrom });
      }
    } catch (err) {
      console.error('Sunucu raporu hatası:', guild.name, err.message);
    }
  }
}

const reportCooldown = new Map(); // guildId -> son /rapor simdi zamanı

async function cmdRapor(i) {
  if (!needManage(i)) return;
  if (getTier(i.guild.id) !== 'premium') {
    return reply(i, '🔒 Haftalık ve aylık sunucu raporu **Premium** plan özelliği. Planlar için: ' + SITE);
  }
  const g = G(i.guild.id);
  const sub = i.options.getSubcommand();
  if (sub === 'kanal') {
    const ch = i.options.getChannel('kanal');
    const full = i.guild.channels.cache.get(ch.id);
    if (!canSendIn(full, i.guild.members.me)) return reply(i, 'Bu kanala mesaj gönderemiyorum. Botun **Kanalı Gör** ve **Mesaj Gönder** yetkisi olmalı.');
    g.reportCh = ch.id;
    delete g.reportOff;
    saveSoon();
    return reply(i, `✅ Haftalık (pazartesi 09:00) ve aylık (ayın 1'i 09:00) raporlar <#${ch.id}> kanalına gönderilecek.`);
  }
  if (sub === 'kapat') {
    g.reportOff = true;
    saveSoon();
    return reply(i, '✅ Otomatik raporlar kapatıldı. Yeniden açmak için `/rapor ac`.');
  }
  if (sub === 'ac') {
    delete g.reportOff;
    saveSoon();
    return reply(i, '✅ Otomatik raporlar açıldı. Haftalık rapor pazartesi 09:00\'da, aylık rapor ayın 1\'inde 09:00\'da gelir.');
  }
  if (sub === 'simdi') {
    const last = reportCooldown.get(i.guild.id) || 0;
    if (Date.now() - last < 10 * 60_000) return reply(i, 'Raporu en fazla 10 dakikada bir isteyebilirsin. Biraz sonra tekrar dene.');
    reportCooldown.set(i.guild.id, Date.now());
    const t = trShift(Date.now());
    const today = trMidnight(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
    const ok = await sendGuildReport(i.guild, { label: 'Son 7 gün', from: today - 6 * DAY, to: today + DAY, prevFrom: today - 13 * DAY }).catch(() => false);
    return reply(i, ok ? '✅ Rapor gönderildi.' : 'Rapor gönderilemedi. `/rapor kanal` ile botun yazabileceği bir kanal seç.');
  }
}

function init(bot) {
  bot.on('guildMemberAdd', (m) => onMemberAdd(m).catch((e) => console.error('Üye giriş hatası:', e.message)));
  bot.on('guildMemberRemove', (m) => onMemberRemove(m).catch((e) => console.error('Üye çıkış hatası:', e.message)));
  bot.on('messageCreate', (m) => {
    onMessage(m);
    if (m.guild && m.content.startsWith(PREFIX)) {
      rememberChannel(m.guild.id, m.channelId);
      if (!m.author.bot) countCmd(m.content.slice(PREFIX.length).trim().split(/\s+/)[0]);
    }
  });
  bot.on('interactionCreate', (i) => {
    if (i.guildId && i.channelId && i.isChatInputCommand()) rememberChannel(i.guildId, i.channelId);
    if (i.isChatInputCommand()) countCmd(i.commandName);
    if (i.guildId) touch(i.guildId);
  });
  bot.on('guildCreate', (guild) => {
    if (db.blocked[guild.id]) {
      console.log('Engelli sunucu, çıkılıyor:', guild.id);
      guild.leave().catch(() => {});
      return;
    }
    const g = G(guild.id);
    g.adLast = Date.now(); // ilk reklam 6 saat sonra
    g.name = guild.name;
    if (!g.joinedAt) g.joinedAt = Date.now();
    db.joined.unshift({ id: guild.id, name: guild.name, at: Date.now(), members: guild.memberCount, ownerId: guild.ownerId });
    db.joined.length = Math.min(db.joined.length, 200);
    saveSoon();
  });
  bot.on('voiceStateUpdate', onVoiceState);

  bot.once('clientReady', () => {
    // Bot açıldığında zaten seste olanları takibe başlat
    const now = Date.now();
    for (const guild of bot.guilds.cache.values()) {
      for (const vs of guild.voiceStates.cache.values()) {
        if (vs.channelId && vs.member && !vs.member.user.bot) voiceSince.set(`${guild.id}:${vs.id}`, now);
      }
    }
    setInterval(flushVoice, 60_000).unref();
    setTimeout(() => adTick(bot), 120_000).unref();
    setInterval(() => adTick(bot), 30 * 60_000).unref();
    setTimeout(() => expiryTick(bot), 180_000).unref();
    setInterval(() => expiryTick(bot), 30 * 60_000).unref();
    setTimeout(() => backupTick(bot), 240_000).unref();
    setInterval(() => backupTick(bot), 6 * 3600_000).unref();
    setInterval(prune, 3600_000).unref();
    prune();
    setTimeout(() => reportTick(bot), 300_000).unref();
    setInterval(() => reportTick(bot), 3600_000).unref();
    setTimeout(() => guildReportTick(bot), 330_000).unref();
    setInterval(() => guildReportTick(bot), 3600_000).unref();
  });

  const shutdown = () => {
    try { flushVoice(); } catch {}
    saveNow();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = {
  __test: { guildReportTick, buildGuildReport, reportTick, expiryTick, backupTick, collectMessages, todayStartTR, cmdPurge },
  definitions,
  init,
  handleInteraction,
  handleButton,
  touch,
  grantPlan,
  clearPlan,
  blockGuild,
  logAudit,
  panelOverview,
  notifyPlanChange,
  reportRange,
  buildReport,
  reportCsv,
  reportFileName,
  sendReport,
  gateGame,
  getTier,
  getPlan,
  PLANS,
  removeGuildData,
  planver,
  plansil,
  planlar,
  yardim,
};
