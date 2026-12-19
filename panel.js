// Yönetici paneli: botun içinde çalışan küçük bir web sunucusu.
// - Sadece 127.0.0.1'e bağlanır, dışarıya Caddy (HTTPS) açar. Bkz. panel-kur.sh
// - Giriş: Discord OAuth2 (scope: identify). Sadece .env içindeki OWNER_ID girebilir.
// - .env'de PANEL_URL, DISCORD_CLIENT_SECRET ve SESSION_SECRET yoksa panel kapalı kalır.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PANEL_PORT) || 3100;
const DIR = path.join(__dirname, 'panel');
const SESSION_MS = 12 * 3600 * 1000;
const COOKIE = 'xaiw_panel';
const STATE_COOKIE = 'xaiw_state';

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/logo.png': ['logo.png', 'image/png'],
};

const SECURITY = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https://cdn.discordapp.com data:; connect-src 'self'; base-uri 'none'; form-action 'self' https://discord.com; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};

// ---------- yardımcılar ----------

// Panele girebilenler: OWNER_ID + .env'deki PANEL_ADMINS (virgülle ayrılmış Discord kullanıcı ID'leri)
function allowedIds() {
  const list = [process.env.OWNER_ID, ...String(process.env.PANEL_ADMINS || '').split(',')].map((x) => String(x || '').trim()).filter((x) => /^\d{15,25}$/.test(x));
  return new Set(list);
}
const isAllowed = (id) => !!id && allowedIds().has(String(id));

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const sign = (data) => crypto.createHmac('sha256', process.env.SESSION_SECRET).update(data).digest('base64url');

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function makeSession(userId) {
  const body = b64(JSON.stringify({ id: userId, exp: Date.now() + SESSION_MS }));
  return `${body}.${sign(body)}`;
}

function readSession(token) {
  if (!token || typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig || !safeEqual(sig, sign(body))) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!data.exp || data.exp < Date.now()) return null;
    if (!isAllowed(data.id)) return null; // izin listesinden çıkarılan kişinin açık oturumu da düşer
    return data;
  } catch {
    return null;
  }
}

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      const raw = part.slice(i + 1).trim();
      let val = raw;
      try {
        val = decodeURIComponent(raw);
      } catch {} // başka sitelerin bozuk çerezleri paneli düşürmesin
      out[part.slice(0, i).trim()] = val;
    }
  }
  return out;
}

function setCookie(res, name, value, maxAgeSec) {
  const secure = process.env.PANEL_INSECURE === '1' ? '' : '; Secure';
  const cookie = `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', prev ? [].concat(prev, cookie) : cookie);
}

const PAGE_CSP = { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'" };
function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
  // Küçük bilgi sayfaları (giriş / hata) satır içi stil kullanır; panel arayüzü (Buffer) katı CSP ile gelir
  const csp = typeof body === 'string' && type.startsWith('text/html') ? PAGE_CSP : {};
  res.writeHead(status, { ...SECURITY, ...csp, 'Content-Type': type, ...extra });
  res.end(body);
}
const json = (res, status, obj) => send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8');

// Çok basit istek sınırı (IP başına dakikada 60 istek, giriş yollarında 15)
const hits = new Map();
function limited(ip, key, max) {
  const now = Date.now();
  const k = `${key}:${ip}`;
  const arr = (hits.get(k) || []).filter((t) => now - t < 60_000);
  arr.push(now);
  hits.set(k, arr);
  return arr.length > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, arr] of hits) if (!arr.some((t) => now - t < 60_000)) hits.delete(k);
}, 120_000).unref();

function readBody(req, limit = 10_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Gövde çok büyük'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {});
      } catch {
        reject(new Error('Geçersiz JSON'));
      }
    });
    req.on('error', reject);
  });
}

const page = (title, msg, link) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font:17px system-ui;background:#050508;color:#eaf8ff;display:grid;place-items:center;min-height:100vh;margin:0"><div style="max-width:380px;padding:24px"><img src="/logo.png" width="72" height="72" alt="" style="border-radius:20px;margin-bottom:16px"><h1 style="margin:0 0 10px">${title}</h1><p>${msg}</p>${link || ''}</div>`;

// ---------- sunucu ----------

function start(bot, sunucu) {
  const base = String(process.env.PANEL_URL || '').replace(/\/+$/, '');
  if (!base || !process.env.DISCORD_CLIENT_SECRET || !process.env.SESSION_SECRET || !process.env.OWNER_ID) {
    console.log('Yönetici paneli kapalı (.env içinde PANEL_URL, DISCORD_CLIENT_SECRET, SESSION_SECRET ve OWNER_ID gerekli).');
    return;
  }
  if (process.env.SESSION_SECRET.length < 32) {
    console.log('Yönetici paneli kapalı: SESSION_SECRET en az 32 karakter olmalı.');
    return;
  }
  const origin = new URL(base).origin;
  const clientId = () => process.env.CLIENT_ID || (bot.application && bot.application.id);
  const redirectUri = `${base}/callback`;
  const owners = new Map(); // ownerId -> kullanıcı adı

  async function ownerName(id) {
    if (!id) return null;
    if (owners.has(id)) return owners.get(id);
    try {
      const u = await bot.users.fetch(id);
      const name = u.globalName ? `${u.globalName} (${u.username})` : u.username;
      owners.set(id, name);
      return name;
    } catch {
      return null;
    }
  }

  async function overview() {
    const data = sunucu.panelOverview(bot);
    // Sunucu sahiplerinin adlarını doldur (önbellekten, eksikse en fazla 40 tanesini çek)
    let budget = 40;
    for (const g of data.guilds) {
      if (!owners.has(g.ownerId) && budget-- <= 0) continue;
      g.ownerName = await ownerName(g.ownerId);
    }
    return data;
  }

  async function api(req, res, url, session) {
    // Yazma istekleri: Origin ve özel başlık kontrolü (CSRF)
    if (req.method !== 'GET') {
      if (req.headers.origin !== origin || req.headers['x-panel'] !== '1') return json(res, 403, { error: 'İstek reddedildi' });
    }
    const p = url.pathname;
    try {
      if (req.method === 'GET' && p === '/api/overview') {
        if (!bot.isReady()) return json(res, 503, { error: 'Bot henüz hazır değil' });
        return json(res, 200, await overview());
      }

      if (req.method === 'GET' && (p === '/api/report' || p === '/api/report.csv')) {
        if (!bot.isReady()) return json(res, 503, { error: 'Bot henüz hazır değil' });
        const q = url.searchParams;
        const r = sunucu.buildReport(bot, sunucu.reportRange(q.get('range'), q.get('from'), q.get('to')));
        if (p === '/api/report.csv') {
          return send(res, 200, sunucu.reportCsv(r), 'text/csv; charset=utf-8', { 'Content-Disposition': `attachment; filename="${sunucu.reportFileName(r)}"`, 'Cache-Control': 'no-store' });
        }
        return json(res, 200, { ...r, sales: r.sales.slice(-500).reverse() });
      }

      if (req.method === 'POST' && p === '/api/report/send') {
        if (!bot.isReady()) return json(res, 503, { error: 'Bot henüz hazır değil' });
        const b = await readBody(req);
        await sunucu.sendReport(bot, sunucu.buildReport(bot, sunucu.reportRange(b.range, b.from, b.to)));
        return json(res, 200, { ok: true });
      }

      if (req.method === 'POST' && p === '/api/plan') {
        const b = await readBody(req);
        const prevTier = sunucu.getTier(String(b.guildId));
        const plan = sunucu.grantPlan(String(b.guildId), String(b.tier), Number(b.days), { amount: b.amount, note: b.note, by: session.id });
        const guild = bot.guilds.cache.get(String(b.guildId));
        let notified = false;
        if (b.notify !== false && guild) notified = await sunucu.notifyPlanChange(guild, String(b.tier), plan.until, prevTier === String(b.tier)).catch((e) => (console.log('Panel bildirimi gönderilemedi:', e.message), false));
        return json(res, 200, { ok: true, until: plan.until, notified, inServer: !!guild });
      }

      if (req.method === 'POST' && p === '/api/plan/remove') {
        const b = await readBody(req);
        const ok = sunucu.clearPlan(String(b.guildId), session.id);
        const guild = bot.guilds.cache.get(String(b.guildId));
        let notified = false;
        if (ok && b.notify !== false && guild) notified = await sunucu.notifyPlanChange(guild, 'basic').catch(() => false);
        return json(res, 200, { ok, notified });
      }

      if (req.method === 'POST' && p === '/api/leave') {
        const b = await readBody(req);
        const guild = bot.guilds.cache.get(String(b.guildId));
        if (!guild) return json(res, 404, { error: 'Bot bu sunucuda değil' });
        const name = guild.name;
        if (b.block) sunucu.blockGuild(guild.id, true, name, session.id);
        sunucu.logAudit('cikar', guild.id, `${name}${b.block ? ' (engellendi)' : ''} · yapan: ${session.id}`);
        await guild.leave();
        return json(res, 200, { ok: true, name });
      }

      if (req.method === 'POST' && p === '/api/unblock') {
        const b = await readBody(req);
        sunucu.blockGuild(String(b.guildId), false, null, session.id);
        return json(res, 200, { ok: true });
      }
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
    return json(res, 404, { error: 'Bulunamadı' });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      const url = new URL(req.url, origin);
      const p = url.pathname;

      if (limited(ip, 'all', 120)) return send(res, 429, 'Çok fazla istek');

      // --- Giriş akışı ---
      if (p === '/login') {
        if (limited(ip, 'login', 15)) return send(res, 429, 'Çok fazla deneme');
        const state = crypto.randomBytes(16).toString('hex');
        setCookie(res, STATE_COOKIE, state, 600);
        const q = new URLSearchParams({ client_id: clientId(), response_type: 'code', redirect_uri: redirectUri, scope: 'identify', state, prompt: 'none' });
        return send(res, 302, '', 'text/plain', { Location: `https://discord.com/oauth2/authorize?${q}`, 'Set-Cookie': res.getHeader('Set-Cookie') });
      }

      if (p === '/callback') {
        if (limited(ip, 'login', 15)) return send(res, 429, 'Çok fazla deneme');
        const code = url.searchParams.get('code');
        const state = url.searchParams.get('state');
        const ck = cookies(req);
        if (!code || !state || !ck[STATE_COOKIE] || !safeEqual(state, ck[STATE_COOKIE])) {
          return send(res, 400, page('Giriş başarısız', 'Oturum doğrulaması tutmadı. Tekrar dene.', '<p><a style="color:#9be7ff" href="/">Başa dön</a></p>'), 'text/html; charset=utf-8');
        }
        const tok = await fetch('https://discord.com/api/oauth2/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ client_id: clientId(), client_secret: process.env.DISCORD_CLIENT_SECRET, grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
        }).then((r) => r.json());
        if (!tok.access_token) {
          return send(res, 400, page('Giriş başarısız', 'Discord girişi onaylamadı.', '<p><a style="color:#9be7ff" href="/">Başa dön</a></p>'), 'text/html; charset=utf-8');
        }
        const me = await fetch('https://discord.com/api/users/@me', { headers: { Authorization: `Bearer ${tok.access_token}` } }).then((r) => r.json());
        if (!isAllowed(me.id)) {
          console.log('Panel: yetkisiz giriş denemesi', me.id);
          return send(res, 403, page('Yetkisiz', 'Bu panel sadece yetkili yöneticiler içindir.'), 'text/html; charset=utf-8');
        }
        setCookie(res, STATE_COOKIE, '', 0);
        setCookie(res, COOKIE, makeSession(me.id), SESSION_MS / 1000);
        return send(res, 302, '', 'text/plain', { Location: '/', 'Set-Cookie': res.getHeader('Set-Cookie') });
      }

      if (p === '/logout') {
        setCookie(res, COOKIE, '', 0);
        return send(res, 302, '', 'text/plain', { Location: '/', 'Set-Cookie': res.getHeader('Set-Cookie') });
      }

      if (p === '/logo.png' && req.method === 'GET') return send(res, 200, fs.readFileSync(path.join(DIR, 'logo.png')), 'image/png', { 'Cache-Control': 'public, max-age=3600' });

      // --- Oturum gerektiren her şey ---
      const session = readSession(cookies(req)[COOKIE]);

      if (p === '/' && !session) {
        return send(
          res,
          200,
          page('XaIW yönetim', 'Devam etmek için Discord ile giriş yap. Sadece yetkili yöneticiler girebilir.', '<p><a href="/login" style="display:inline-block;background:#1676d6;color:#fff;padding:12px 22px;border-radius:99px;text-decoration:none;font-weight:700">Discord ile giriş yap</a></p>'),
          'text/html; charset=utf-8'
        );
      }
      if (!session) return json(res, 401, { error: 'Giriş gerekli' });

      if (p.startsWith('/api/')) return api(req, res, url, session);

      const st = STATIC[p];
      if (st && req.method === 'GET') return send(res, 200, fs.readFileSync(path.join(DIR, st[0])), st[1]);
      return send(res, 404, 'Bulunamadı');
    } catch (err) {
      console.error('Panel hatası:', err.message);
      if (!res.headersSent) send(res, 500, 'Sunucu hatası');
    }
  });

  server.on('error', (err) => console.error('Panel sunucusu hatası:', err.message));
  server.listen(PORT, '127.0.0.1', () => console.log(`Yönetici paneli hazır: ${base} (yerel port ${PORT})`));
}

module.exports = { start, __test: { makeSession, readSession, isAllowed } };
