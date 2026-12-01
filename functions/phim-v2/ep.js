/**
 * /phim-v2/ep — bản MỚI (tách riêng, không đụng /api/ep cũ) — trả link phim từ server (link KHÔNG nằm trong HTML)
 *
 * Cần đặt biến bí mật EP_SECRET trong Cloudflare Pages
 *   (Settings → Variables and Secrets → thêm "EP_SECRET" = một chuỗi ngẫu nhiên dài).
 * Dữ liệu link: functions/phim-v2/films.json  (hoặc KV binding tên FILMS, nếu bạn gắn).
 */
import FILMS_JSON from './films.json';   // films.json nằm CÙNG thư mục với file này (functions/phim-v2/films.json)

const MIN_SECONDS = 5.5;         // [3S] thời gian tối thiểu từ lúc bấm link Shopee đến lúc quay lại (hiển thị 5s)
const START_TTL   = 30 * 60;     // token "bắt đầu" sống 30 phút (giây)
const GRANT_TTL   = 24 * 3600;   // quyền xem sau khi mở khóa sống 24 giờ (giây)
const ALLOWED_ORIGINS = [];      // [] = cho mọi web gọi. Muốn giới hạn: ["https://ten-blog.blogspot.com"]

const te = new TextEncoder();

/* ---------- đọc thẳng KV + GAS (KHÔNG gọi HTTP sang /api nữa) ---------- */
const GAS_URL = "https://script.google.com/macros/s/AKfycbytMz2q9x2qr6IpZhDUTBQMt6sTUxKOYGt0_x3B9ccumXiP3s5pvO6vgwp3C43Dizyr/exec";
const SALT = '8Gochom4Truyen6Yen28_TuyetpassMat_68247294\\74\\45!@^%!@#';   // PHẢI giống hệt SALT trong functions/api.js
const CACHE_TTL_MS = 14400 * 1000;

async function loadCached(env, key, fetcher, waitUntil) {
  let c = null;
  try { c = await env.TRUYEN_CACHE.getWithMetadata(key, { type: 'json' }); } catch (e) {}
  const refresh = async () => {
    const d = await fetcher();
    if (d) { try { await env.TRUYEN_CACHE.put(key, JSON.stringify(d), { metadata: { lastUpdated: Date.now() } }); } catch (e) {} }
    return d;
  };
  if (c && c.value) {
    const last = (c.metadata && c.metadata.lastUpdated) || 0;
    if (Date.now() - last > CACHE_TTL_MS && waitUntil) waitUntil(refresh().catch(() => {}));
    return c.value;
  }
  return await refresh();
}
async function fetchHints(env) {
  const j = await (await fetch(GAS_URL + '?action=get_all_hints&key=' + env.API_SECRET_KEY)).json();
  return j && j.success && j.data ? j.data : null;
}
async function fetchVipList(env) {
  const r = await fetch(GAS_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'sync_vip_list', secret: env.API_SECRET_KEY }) });
  const j = await r.json();
  return j && j.success && j.data ? j.data : null;
}
async function isVipValid(env, waitUntil, pass) {
  const p = String(pass || '').trim().toLowerCase();
  if (!p) return false;
  const list = await loadCached(env, 'VIP_HASHES', () => fetchVipList(env), waitUntil);
  if (!list) throw new Error('upstream');
  return list.includes(await md5hex(p + SALT));
}

/* ---------- tiện ích ---------- */
function json(request, data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...cors(request), 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}
function cors(request) {
  const o = request.headers.get('Origin') || '';
  const allow = ALLOWED_ORIGINS.length ? (ALLOWED_ORIGINS.includes(o) ? o : ALLOWED_ORIGINS[0]) : '*';
  return { 'Access-Control-Allow-Origin': allow, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin' };
}
function b64u(bytes) {
  let s = ''; bytes = new Uint8Array(bytes);
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64uToStr(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
  return atob(s);
}
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey('raw', te.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', key, te.encode(msg)));
}
async function sign(env, payload) {
  const body = b64u(te.encode(JSON.stringify(payload)));
  return body + '.' + await hmac(env.EP_SECRET, body);
}
async function verify(env, token) {
  try {
    const [body, sig] = String(token || '').split('.');
    if (!body || !sig) return null;
    const good = await hmac(env.EP_SECRET, body);
    if (good.length !== sig.length) return null;
    let diff = 0; for (let i = 0; i < good.length; i++) diff |= good.charCodeAt(i) ^ sig.charCodeAt(i);
    if (diff) return null;
    return JSON.parse(b64uToStr(body));
  } catch (e) { return null; }
}
async function md5hex(str) {
  const buf = await crypto.subtle.digest('MD5', te.encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function loadFilm(env, id) {
  if (!/^[a-z0-9_-]{1,60}$/i.test(id || '')) return null;
  if (env.FILMS) {                                   // KV (nếu có) ưu tiên, sửa link không cần deploy
    try { const v = await env.FILMS.get(id, 'json'); if (v) return v; } catch (e) {}
  }
  return FILMS_JSON[id] || null;
}
/* Mã tập: "1","2"... = tập lẻ (film.eps) | "L1","L2"... = tập dài (film.long) */
function epOf(film, key) {
  key = String(key == null ? '' : key).trim().toUpperCase();
  if (!film) return null;
  let e = null;
  const m = /^L(\d+)$/.exec(key);
  if (m) {
    const i = parseInt(m[1], 10);
    if (Array.isArray(film.long) && i >= 1 && i <= film.long.length) e = film.long[i - 1];
  } else if (/^\d+$/.test(key)) {
    const i = parseInt(key, 10);
    if (Array.isArray(film.eps) && i >= 1 && i <= film.eps.length) e = film.eps[i - 1];
  }
  return e && e.full ? { n: key, full: e.full, free: e.free || '', locked: e.locked !== false, lock: Number.isInteger(e.lock) ? e.lock : null } : null;
}

/* ---------- handler ---------- */
export async function onRequest({ request, env, waitUntil }) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(request) });
  const origin = request.headers.get('Origin');
  if (ALLOWED_ORIGINS.length && origin && !ALLOWED_ORIGINS.includes(origin)) return json(request, { error: 'forbidden' }, 403);
  if (!env.EP_SECRET) return json(request, { error: 'server_config', message: 'Thiếu biến EP_SECRET' }, 500);

  /* GET ?film=ID → danh sách tập (không chứa link bản Full) + link bản NGẮN (free) trả sẵn */
  if (request.method === 'GET') {
    const film = await loadFilm(env, new URL(request.url).searchParams.get('film'));
    if (!film) return json(request, { error: 'not_found' }, 404);
    const eps = {};
    (film.eps || []).forEach((e, i) => {
      if (!e || !e.full) return;
      eps[i + 1] = { locked: e.locked !== false, free: !!e.free, freeUrl: e.free || undefined };
    });
    (film.long || []).forEach((e, i) => {
      if (!e || !e.full) return;
      eps['L' + (i + 1)] = { locked: e.locked !== false, free: !!e.free, freeUrl: e.free || undefined };
    });
    return json(request, { title: film.title || '', eps });
  }
  if (request.method !== 'POST') return json(request, { error: 'method' }, 405);

  let body = {};
  try { body = JSON.parse(await request.text()); } catch (e) { return json(request, { error: 'bad_json' }, 400); }
  const film = await loadFilm(env, body.film);
  if (!film) return json(request, { error: 'not_found' }, 404);
  const now = Date.now();

  /* [3S] bấm link/mã Shopee → server ghi mốc thời gian */
  if (body.action === 'start') {
    const ep = epOf(film, body.ep);
    if (!ep) return json(request, { error: 'not_found' }, 404);
    return json(request, { token: await sign(env, { k: 'start', f: body.film, e: ep.n, t: now }) });
  }

  /* [3S] quay lại → server kiểm tra đã đủ thời gian chưa rồi cấp quyền xem */
  if (body.action === 'finish') {
    const p = await verify(env, body.token);
    const ep = epOf(film, body.ep);
    if (!p || p.k !== 'start' || !ep || p.f !== body.film || p.e !== ep.n) return json(request, { error: 'invalid' }, 400);
    const sec = (now - p.t) / 1000;
    if (sec > START_TTL) return json(request, { error: 'expired' }, 400);
    if (sec < MIN_SECONDS) return json(request, { error: 'too_soon' }, 400);
    return json(request, { grant: await sign(env, { k: 'grant', f: body.film, s: 'ep:' + ep.n, x: now + GRANT_TTL * 1000 }) });
  }

  /* [PASS] kiểm tra mật khẩu bằng hash từ API sẵn có (/api?index=N) */
  if (body.action === 'pass') {
    const idx = parseInt(body.idx, 10);
    const pw = String(body.password || '').trim().toLowerCase().replace(/\s+/g, '');
    if (!(idx >= 1 && idx <= 999) || !pw || pw.length > 100) return json(request, { error: 'invalid' }, 400);
    let hash = '';
    try { const hints = await loadCached(env, 'ALL_HINTS', () => fetchHints(env), waitUntil); hash = (hints && hints[idx] && hints[idx].storyHash) || ''; } catch (e) {}
    if (!hash) return json(request, { error: 'upstream' }, 502);
    if (await md5hex(pw) !== hash) return json(request, { error: 'wrong' }, 401);
    return json(request, { grant: await sign(env, { k: 'grant', f: body.film, s: 'idx:' + idx, x: now + GRANT_TTL * 1000 }) });
  }

  /* Lấy link bản Full: tập không khóa → trả luôn; tập khóa → cần quyền xem hoặc VIP */
  if (body.action === 'get') {
    const ep = epOf(film, body.ep);
    if (!ep) return json(request, { error: 'not_found' }, 404);
    if (!ep.locked) return json(request, { url: ep.full });

    const grants = Array.isArray(body.grants) ? body.grants.slice(0, 40) : [];
    for (const g of grants) {
      const p = await verify(env, g);
      if (!p || p.k !== 'grant' || p.f !== body.film || !(p.x > now)) continue;
      if (p.s === 'ep:' + ep.n) return json(request, { url: ep.full });
      if (typeof p.s === 'string' && p.s.startsWith('idx:') && (ep.lock === null || String(ep.lock) === p.s.slice(4))) return json(request, { url: ep.full });
    }
    if (body.vip && String(body.vip).length <= 100) {
      try {
        if (await isVipValid(env, waitUntil, body.vip)) return json(request, { url: ep.full });
      } catch (e) { return json(request, { error: 'upstream' }, 502); }
    }
    return json(request, { error: 'locked' }, 403);
  }

  return json(request, { error: 'unknown_action' }, 400);
}
