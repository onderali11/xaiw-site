'use strict';
const $ = (s, r = document) => r.querySelector(s);
const PLAN = { basic: 'Basic', pro: 'Pro', premium: 'Premium' };
let D = null;
let openId = null;

function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
}
const fmtD = (ms) => (ms ? new Date(ms).toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' }) : '—');
const fmtDT = (ms) => (ms ? new Date(ms).toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul', dateStyle: 'short', timeStyle: 'short' }) : '—');
const fmtN = (n) => Number(n || 0).toLocaleString('tr-TR');
const fmtTL = (n) => '₺' + Number(n || 0).toLocaleString('tr-TR', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
function ago(ms) {
  if (!ms) return 'hiç';
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 2) return 'şimdi';
  if (m < 60) return m + ' dk önce';
  const h = Math.floor(m / 60);
  if (h < 24) return h + ' sa önce';
  return Math.floor(h / 24) + ' gün önce';
}
function daysLeft(ms) {
  return Math.ceil((ms - Date.now()) / 86400000);
}

function toast(msg, err) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (err ? ' err' : '');
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), 4000);
}

async function call(path, body) {
  const opt = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Panel': '1' }, body: JSON.stringify(body) };
  const r = await fetch(path, { ...opt, credentials: 'same-origin' });
  if (r.status === 401) {
    location.reload();
    throw new Error('Oturum bitti');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'İşlem başarısız');
  return j;
}

async function load() {
  try {
    D = await call('/api/overview');
    $('#upd').textContent = 'Güncellendi ' + new Date().toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
    render();
  } catch (e) {
    toast(e.message, true);
  }
}

// ---------- çizim ----------
function render() {
  tiles();
  guilds();
  sales();
  moves();
  audit();
  if (openId) drawer(openId, true);
}

function tiles() {
  const t = D.totals;
  const items = [
    ['Sunucu', fmtN(t.guilds), 'hi'],
    ['Toplam üye', fmtN(t.members)],
    ['Ücretli sunucu', `${t.paid} (Pro ${t.pro} · Premium ${t.premium})`],
    ['Tahmini aylık gelir', fmtTL(t.estMonthly)],
    ['Bu ay kayıtlı satış', fmtTL(t.revenueMonth)],
    ['Toplam kayıtlı satış', fmtTL(t.revenueAll)],
    ['Son 24 saatte eklenen', fmtN(t.joined24h)],
    ['Son 7 günde eklenen', fmtN(t.joined7d)],
    ['Son 24 saatte kullanılan', fmtN(t.active24h)],
    ['7 gün içinde bitecek', fmtN(t.expiringSoon)],
  ];
  const box = $('#tiles');
  box.replaceChildren(...items.map(([l, v, c]) => el('div', { class: 'tile ' + (c || '') }, el('b', {}, v), el('span', {}, l))));
}

function pill(g) {
  if (g.expired) return el('span', { class: 'pill exp' }, 'Süresi doldu');
  return el('span', { class: 'pill ' + g.tier }, PLAN[g.tier]);
}

function guilds() {
  const q = $('#q').value.trim().toLowerCase();
  const ft = $('#ft').value;
  const st = $('#st').value;
  const now = Date.now();
  let rows = D.guilds.filter((g) => {
    if (q && !(g.name.toLowerCase().includes(q) || g.id.includes(q) || (g.ownerName || '').toLowerCase().includes(q) || g.ownerId.includes(q))) return false;
    if (ft === 'paid') return g.tier !== 'basic';
    if (ft === 'expiring') return g.tier !== 'basic' && g.until && g.until - now < 7 * 86400000;
    if (ft === 'expired') return g.expired;
    if (ft) return g.tier === ft;
    return true;
  });
  const by = {
    members: (a, b) => b.members - a.members,
    joined: (a, b) => (b.joinedAt || 0) - (a.joinedAt || 0),
    active: (a, b) => (b.lastActive || 0) - (a.lastActive || 0),
    until: (a, b) => (a.until || 9e15) - (b.until || 9e15),
    name: (a, b) => a.name.localeCompare(b.name, 'tr'),
  };
  rows.sort(by[st]);
  $('#gt tbody').replaceChildren(
    ...rows.map((g) => {
      const open = () => drawer(g.id);
      return el(
        'tr',
        { tabindex: '0', onclick: open, onkeydown: (e) => (e.key === 'Enter' ? open() : 0) },
        el('td', {}, el('div', { class: 'g' }, icon(g), el('div', { class: 'gm' }, el('div', { class: 'gn' }, g.name), el('div', { class: 'gid' }, g.id)))),
        el('td', {}, g.ownerName || g.ownerId),
        el('td', { class: 'num' }, fmtN(g.members)),
        el('td', {}, fmtD(g.joinedAt)),
        el('td', {}, ago(g.lastActive)),
        el('td', {}, pill(g), g.until && g.tier !== 'basic' ? el('span', { class: 'sub' }, fmtD(g.until) + ' (' + daysLeft(g.until) + ' gün)') : null)
      );
    })
  );
  $('#gempty').hidden = rows.length > 0;
}

function icon(g) {
  if (g.icon) return el('img', { class: 'ic', src: g.icon, alt: '', loading: 'lazy' });
  return el('div', { class: 'ic' }, g.name.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase() || '?');
}

function sales() {
  $('#sl tbody').replaceChildren(
    ...D.sales.map((s) =>
      el('tr', {}, el('td', {}, fmtDT(s.at)), el('td', {}, el('div', { class: 'gn' }, s.name), el('div', { class: 'gid' }, s.guildId)), el('td', {}, el('span', { class: 'pill ' + s.tier }, PLAN[s.tier])), el('td', { class: 'num' }, s.days), el('td', { class: 'num' }, s.amount == null ? '—' : fmtTL(s.amount)), el('td', {}, s.note || '', s.by === 'discord' ? el('span', { class: 'sub' }, '.planver ile verildi') : null))
    )
  );
  $('#sempty').hidden = D.sales.length > 0;
}

function li(name, id, right, extra) {
  return el('li', {}, el('span', {}, el('b', {}, name), ' ', el('span', { class: 'gid' }, id)), el('span', { class: 'muted' }, right), extra);
}

function moves() {
  const none = (t) => el('li', { class: 'empty' }, t);
  const j = D.joined.map((x) => li(x.name, x.id, fmtDT(x.at) + (x.members ? ' · ' + fmtN(x.members) + ' üye' : '')));
  $('#mj').replaceChildren(...(j.length ? j : [none('Kayıt yok. Bundan sonra eklenenler burada görünür.')]));
  const d = D.departed.map((x) => li(x.name, x.id, fmtDT(x.at) + ' · ' + PLAN[x.tier || 'basic']));
  $('#md').replaceChildren(...(d.length ? d : [none('Botu çıkaran olmadı.')]));
  const b = D.blocked.map((x) => li(x.name, x.id, fmtDT(x.at), el('button', { class: 'btn ghost', type: 'button', onclick: () => unblock(x.id) }, 'Engeli kaldır')));
  $('#mb').replaceChildren(...(b.length ? b : [none('Engelli sunucu yok.')]));
}

const ACTIONS = { plan_ver: 'Plan verildi', plan_sil: 'Plan silindi', cikar: 'Sunucudan çıkıldı', engelle: 'Engellendi', engel_kaldir: 'Engel kaldırıldı' };
function audit() {
  const a = D.audit.map((x) => li(ACTIONS[x.action] || x.action, x.guildId || '', fmtDT(x.at), x.detail ? el('span', { class: 'sub' }, x.detail) : null));
  $('#al').replaceChildren(...(a.length ? a : [el('li', { class: 'empty' }, 'Henüz işlem yok.')]));
}

// ---------- plan formu ----------
function planForm(guildId, guild) {
  const f = el('form', { class: 'form', autocomplete: 'off' });
  const tier = el('select', { name: 'tier' }, el('option', { value: 'pro' }, 'Pro (₺49,90)'), el('option', { value: 'premium' }, 'Premium (₺99,90)'));
  const days = el('input', { name: 'days', type: 'number', min: '1', max: '3650', value: '30', required: true });
  const amount = el('input', { name: 'amount', type: 'number', min: '0', step: '0.01', placeholder: 'örn. 49.90' });
  const note = el('input', { name: 'note', type: 'text', maxlength: '200', placeholder: 'Shopier sipariş no / müşteri' });
  const id = guildId ? null : el('input', { name: 'guildId', inputmode: 'numeric', pattern: '[0-9]{15,25}', placeholder: 'Sunucu ID', required: true });
  const notify = el('input', { type: 'checkbox', name: 'notify' });
  notify.checked = true;
  const btn = el('button', { class: 'btn yel', type: 'submit' }, 'Planı ver');
  f.append(
    ...[
    id ? el('label', {}, 'Sunucu ID', id) : null,
    el('div', { class: 'row' }, el('label', {}, 'Plan', tier), el('label', {}, 'Gün', days)),
    el('div', { class: 'row' }, el('label', {}, 'Ödenen tutar (₺, isteğe bağlı)', amount), el('label', {}, 'Not', note)),
    guild ? el('label', { class: 'chk' }, notify, 'Sunucuya planını bildiren mesaj gönder') : null,
    btn
    ].filter(Boolean)
  );
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const gid = guildId || id.value.trim();
    const name = guild ? guild.name : gid;
    if (!confirm(`${name}\n${PLAN[tier.value]} planı ${days.value} gün verilsin mi?`)) return;
    btn.disabled = true;
    try {
      const r = await call('/api/plan', { guildId: gid, tier: tier.value, days: Number(days.value), amount: amount.value, note: note.value, notify: guild ? notify.checked : false });
      toast(`Plan verildi. Bitiş: ${fmtD(r.until)}` + (!r.inServer ? ' · bot bu sunucuda değil, mesaj gitmedi' : r.notified ? ' · sunucuya plan mesajı gönderildi' : ' · mesaj gönderilemedi (yazabileceği kanal yok)'));
      if (!guildId) f.reset();
      await load();
    } catch (err) {
      toast(err.message, true);
    }
    btn.disabled = false;
  });
  return f;
}

// ---------- sunucu detayı ----------
function drawer(id, keep) {
  const g = D.guilds.find((x) => x.id === id);
  if (!g) {
    closeDrawer();
    return;
  }
  openId = id;
  const body = $('#dbody');
  const kv = (k, v) => [el('dt', {}, k), el('dd', {}, v)];
  body.replaceChildren(
    el('div', { class: 'g' }, icon(g), el('div', {}, el('h3', { id: 'dtitle' }, g.name), el('div', { class: 'gid' }, g.id))),
    el('dl', { class: 'kv' },
      kv('Plan', [pill(g), g.until && g.tier !== 'basic' ? ` · ${fmtD(g.until)} (${daysLeft(g.until)} gün)` : '']),
      kv('Sahip', `${g.ownerName || '?'} (${g.ownerId})`),
      kv('Üye', fmtN(g.members)),
      kv('Eklendi', fmtDT(g.joinedAt)),
      kv('Son kullanım', g.lastActive ? `${fmtDT(g.lastActive)} (${ago(g.lastActive)})` : 'kayıt yok'),
      kv('Mesaj / ses', `${fmtN(g.msgs)} mesaj · ${Math.round(g.voiceSec / 3600)} saat ses · ${g.trackedUsers} kullanıcı`)
    ),
    el('div', { class: 'box' }, el('h4', {}, 'Plan ver / uzat'), el('p', { class: 'muted' }, 'Aynı plan aktifse süre üzerine eklenir.'), planForm(g.id, g)),
    g.history.length
      ? el('div', { class: 'box' }, el('h4', {}, 'Bu sunucunun satışları'), el('ul', { class: 'list' }, ...g.history.map((h) => li(`${PLAN[h.tier]} · ${h.days} gün`, h.amount == null ? '' : fmtTL(h.amount), fmtDT(h.at), h.note ? el('span', { class: 'sub' }, h.note) : null))))
      : null,
    el('div', { class: 'box danger' }, el('h4', {}, 'Dikkatli işlemler'), el('div', { class: 'acts' },
      g.tier !== 'basic' ? el('button', { class: 'btn ghost', type: 'button', onclick: () => removePlan(g) }, 'Planı sil (Basic yap)') : null,
      el('button', { class: 'btn red', type: 'button', onclick: () => leave(g, false) }, 'Sunucudan çıkar'),
      el('button', { class: 'btn redfill', type: 'button', onclick: () => leave(g, true) }, 'Çıkar ve engelle')))
  );
  $('#drawer').hidden = false;
  if (!keep) $('.sheet').scrollTop = 0;
}
function closeDrawer() {
  openId = null;
  $('#drawer').hidden = true;
}

async function removePlan(g) {
  if (!confirm(`${g.name} sunucusunun planı silinsin mi? Sunucu Basic'e döner ve sunucuya bilgi mesajı gider.`)) return;
  try {
    const r = await call('/api/plan/remove', { guildId: g.id });
    toast('Plan silindi' + (r.notified ? ' · sunucuya Basic mesajı gönderildi' : ''));
    await load();
  } catch (e) {
    toast(e.message, true);
  }
}
async function leave(g, block) {
  const msg = block ? `${g.name} sunucusundan çıkılsın ve bir daha eklenemesin mi?` : `${g.name} sunucusundan çıkılsın mı? (Tekrar davet edilebilir)`;
  if (!confirm(msg)) return;
  try {
    await call('/api/leave', { guildId: g.id, block });
    toast('Sunucudan çıkıldı');
    closeDrawer();
    await load();
  } catch (e) {
    toast(e.message, true);
  }
}
async function unblock(id) {
  try {
    await call('/api/unblock', { guildId: id });
    toast('Engel kaldırıldı');
    await load();
  } catch (e) {
    toast(e.message, true);
  }
}


// ---------- raporlar ----------
function reportQuery() {
  const range = $('#rr').value;
  const q = new URLSearchParams({ range });
  if (range === 'custom') {
    q.set('from', $('#rf').value);
    q.set('to', $('#rt').value);
  }
  return q;
}

let reportSeq = 0;
async function reports() {
  const range = $('#rr').value;
  $('#rf').hidden = $('#rt').hidden = range !== 'custom';
  $('#rcsv').href = '/api/report.csv?' + reportQuery();
  if (range === 'custom' && (!$('#rf').value || !$('#rt').value)) return;
  const seq = ++reportSeq;
  try {
    const r = await call('/api/report?' + reportQuery());
    if (seq !== reportSeq) return;
    const net = r.joined - r.departed;
    const tile = (v, l, hi) => el('div', { class: 'tile' + (hi ? ' hi' : '') }, el('b', {}, v), el('span', {}, l));
    $('#rtiles').replaceChildren(
      tile(fmtTL(r.revenue), 'Ciro (' + r.sales.length + ' işlem)', true),
      tile(r.byTier.pro.n + ' / ' + r.byTier.premium.n, 'Pro / Premium satışı'),
      tile((net >= 0 ? '+' : '') + net, 'Net sunucu (' + r.joined + ' giren, ' + r.departed + ' çıkan)'),
      tile(fmtN(r.now.guilds), 'Şu an sunucu'),
      tile(r.now.paid, 'Şu an ücretli plan'),
      tile(fmtTL(r.now.estMonthly), 'Tahmini aylık gelir'),
      tile(r.expiredInRange, 'Dönemde biten plan'),
      tile(fmtN(r.totalCmds), 'Komut kullanımı')
    );
    const none = (t) => el('li', { class: 'empty' }, t);
    const c = r.topCmds.map(([n, k]) => el('li', {}, el('b', {}, n), el('span', { class: 'muted' }, fmtN(k))));
    $('#rcmd').replaceChildren(...(c.length ? c : [none('Bu dönemde kayıt yok. Sayım güncellemeden sonra başlar.')]));
    const e = r.expiring.map((x) => li(x.name, x.id, PLAN[x.tier] + ' · ' + fmtD(x.until) + ' (' + daysLeft(x.until) + ' gün)'));
    $('#rexp').replaceChildren(...(e.length ? e : [none('Yakında biten plan yok.')]));
    $('#rsl tbody').replaceChildren(
      ...r.sales.map((s) =>
        el('tr', {}, el('td', {}, fmtDT(s.at)), el('td', {}, el('div', { class: 'gn' }, s.name), el('div', { class: 'gid' }, s.guildId)), el('td', {}, el('span', { class: 'pill ' + s.tier }, PLAN[s.tier])), el('td', { class: 'num' }, s.days), el('td', { class: 'num' }, s.amount == null ? '—' : fmtTL(s.amount)), el('td', {}, s.note || ''))
      )
    );
  } catch (err) {
    toast(err.message, true);
  }
}

async function sendReportDM() {
  const b = $('#rsend');
  b.disabled = true;
  try {
    const q = reportQuery();
    await call('/api/report/send', { range: q.get('range'), from: q.get('from'), to: q.get('to') });
    toast("Rapor DM'ine gönderildi");
  } catch (err) {
    toast(err.message + " (DM'lerin kapalıysa botla ortak sunucuda mesaj almayı aç)", true);
  } finally {
    b.disabled = false;
  }
}

// ---------- olaylar ----------
document.querySelectorAll('.tab').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('on', p.id === 'p-' + b.dataset.tab));
    if (b.dataset.tab === 'reports') reports();
  })
);
['q', 'ft', 'st'].forEach((id) => $('#' + id).addEventListener('input', () => D && guilds()));
$('#refresh').addEventListener('click', load);
['rr', 'rf', 'rt'].forEach((id) => $('#' + id).addEventListener('change', reports));
$('#rsend').addEventListener('click', sendReportDM);
document.querySelectorAll('[data-close]').forEach((x) => x.addEventListener('click', closeDrawer));
document.addEventListener('keydown', (e) => e.key === 'Escape' && closeDrawer());
$('#mf').replaceWith(Object.assign(planForm(null, null), { id: 'mf' }));
load();
setInterval(() => !document.hidden && load(), 60000);
