/**
 * CinéLingua Casting — API complète (Node 20+, zéro dépendance)
 * ---------------------------------------------------------------------------
 * Ce fichier est un serveur autonome : il sert la page du votant, le classement,
 * l'envoi des prises, les votes, la liste email, les partages et les liens
 * personnels. Il calcule aussi le coefficient viral K en temps réel.
 *
 * Lancement :   node backend/server.mjs
 * Puis :        http://localhost:3000/casting?r=nour
 *
 * Stockage : fichier JSON local (dev) ou Supabase (prod).
 * Le portage vers Supabase est direct : voir backend/README.md (§3).
 */
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DATA_DIR = process.env.DATA_DIR || join(ROOT, 'backend', 'data');  // ex. /data sur Fly.io (disque persistant)
const UPLOAD_DIR = join(DATA_DIR, 'audio');
const DB_FILE = join(DATA_DIR, 'db.json');
const PORT = Number(process.env.PORT || 3000);
const PUBLIC = join(ROOT, 'site');
const ENV = process.env.NODE_ENV || 'development';
const PROD = ENV === 'production';
const SALT = process.env.VOTE_SALT || 'change-me-en-prod';
const ADMIN = process.env.MODERATION_TOKEN || 'dev-token';   // en prod : variable d'environnement
const BASE_URL = (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL ||
                  `http://localhost:${PORT}`).replace(/\/$/, '');
const CLOSED = process.env.CASTING_CLOSED === '1';           // fermer les candidatures

/* Refus de démarrer en production avec les secrets par défaut. */
if (PROD) {
  const pb = [];
  if (!process.env.MODERATION_TOKEN || process.env.MODERATION_TOKEN === 'dev-token') pb.push('MODERATION_TOKEN');
  if (!process.env.VOTE_SALT || process.env.VOTE_SALT === 'change-me-en-prod') pb.push('VOTE_SALT');
  if (pb.length) {
    console.error(`\n✗ Démarrage refusé : ${pb.join(' et ')} doivent être définies en production.\n`);
    process.exit(1);
  }
}

/* En-têtes de sécurité + HTTPS forcé (derrière un proxy type Render/Fly/Cloudflare). */
const headers = (extra = {}) => ({
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), geolocation=(), microphone=(self)',
  'strict-transport-security': 'max-age=15552000',
  ...extra
});
const isHttps = req => req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket.encrypted);

/* ------------------------------------------------------------------ base */
const EMPTY = {
  castings: [{ id: 'c1', slug: 'trente-secondes', title: 'Trente Secondes', status: 'open',
    opensAt: new Date().toISOString(), closesAt: new Date(Date.now() + 21 * 864e5).toISOString() }],
  roles: [
    { id: 'r-nour',  key: 'nour',  name: 'NOUR',  age: '28 ans', img: '/assets/lead1.jpg' },
    { id: 'r-sami',  key: 'sami',  name: 'SAMI',  age: '12 ans', img: '/assets/lead3.jpg' },
    { id: 'r-idriss',key: 'idriss',name: 'IDRISS',age: '38 ans', img: '/assets/lead2.jpg' },
    { id: 'r-yaya',  key: 'yaya',  name: 'YAYA',  age: '74 ans', img: '/assets/lead4.jpg' }
  ],
  entries: [], votes: [], waitlist: [], events: [], profiles: []
};
let db = structuredClone(EMPTY);
let dbLoaded = false;

async function loadDb() {
  if (dbLoaded) return db;
  try {
    db = JSON.parse(await readFile(DB_FILE, 'utf8'));
  } catch {
    db = structuredClone(EMPTY);
  }
  dbLoaded = true;
  return db;
}
let saveTimer = null;
function queueSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    await mkdir(DATA_DIR, { recursive: true });
    await writeFile(DB_FILE, JSON.stringify(db, null, 1));
  }, 120);
}

/* --------------------------------------------------------------- helpers */
const uid = (p = 'id') => p + '-' + randomBytes(5).toString('hex');
const today = () => new Date().toISOString().slice(0, 10);
const hash = (v) => createHash('sha256').update(SALT + v).digest('hex');
const isEmail = (v) => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
const clientKey = (req) => hash((req.headers['x-forwarded-for'] || req.socket.remoteAddress) +
  '|' + (req.headers['user-agent'] || ''));
const track = (name, extra = {}) => { db.events.push({ id: uid('ev'), name, at: new Date().toISOString(), ...extra }); queueSave(); };

function json(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, headers({
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store'
  }));
  res.end(data);
}

async function body(req, limit = 6 * 1024 * 1024) {
  const chunks = []; let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error('payload_too_large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('bad_json'); }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.webm': 'audio/webm', '.mp3': 'audio/mpeg',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };

async function serveFile(res, path) {
  try {
    const buf = await readFile(path);
    res.writeHead(200, headers({ 'content-type': MIME[extname(path)] || 'application/octet-stream',
      'cache-control': extname(path) === '.html' ? 'no-cache' : 'public, max-age=3600' }));
    res.end(buf);
    return true;
  } catch { return false; }
}

/* ------------------------------------------------------- logique métier */
function publishedEntries() {
  return db.entries.filter(e => e.status === 'approved');
}
function votesFor(entryId) {
  return db.votes.filter(v => v.entryId === entryId).length;
}
function leaderboard(roleKey) {
  const rows = publishedEntries()
    .filter(e => !roleKey || roleKey === 'all' || e.roleKey === roleKey)
    .map(e => ({
      id: e.id, displayName: e.displayName, roleKey: e.roleKey, lang: e.lang,
      duration: e.duration, votes: votesFor(e.id),
      shareUrl: BASE_URL + '/casting/r/' + e.id, audioUrl: '/api/audio/' + e.id
    }))
    .sort((a, b) => b.votes - a.votes);
  return rows;
}
function kFactor() {
  // K = (partages / candidats) × (visites par partage) × (conversion en candidat)
  const entries = db.entries.length || 1;
  const shares = db.events.filter(e => e.name === 'share_click').length;
  const visits = db.events.filter(e => e.name === 'view_referral').length;
  const converts = db.events.filter(e => e.name === 'entry_created' && e.referral).length;
  const perShare = shares ? visits / shares : 0;
  const conv = visits ? converts / visits : 0;
  return {
    candidates: db.entries.length,
    shares, referralViews: visits, referralCandidates: converts,
    avgVisitsPerShare: +perShare.toFixed(2),
    referralConversion: +(conv * 100).toFixed(1),
    K: +((shares / entries) * perShare * conv).toFixed(2)
  };
}

/* ------------------------------------------------------------- ROUTES */
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const method = req.method || 'GET';
  await loadDb();

  /* ---------- 0. forcer HTTPS en production ---------- */
  if (PROD && req.headers.host && !isHttps(req) &&
      !['localhost', '127.0.0.1'].includes(req.headers.host.split(':')[0])) {
    res.writeHead(301, { location: `https://${req.headers.host}${req.url}` });
    return res.end();
  }

  /* ---------- CORS (site sur un autre domaine) + préflight ---------- */
  const origin = req.headers.origin;
  const allowed = (process.env.ALLOWED_ORIGINS || '').split(',').map(o => o.trim()).filter(Boolean);
  const corsOk = origin && (allowed.includes(origin) || allowed.includes('*') ||
    origin === BASE_URL || /^https?:\/\/localhost(:\d+)?$/.test(origin));
  if (corsOk) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'origin');
    res.setHeader('access-control-allow-headers', 'content-type, x-admin-token');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.setHeader('access-control-max-age', '86400');
  }
  if (method === 'OPTIONS') { res.writeHead(204, headers()); return res.end(); }

  try {
    /* ---------- API ---------- */
    if (p === '/api/health') return json(res, 200, {
      ok: true,
      entries: db.entries.length,
      env: ENV,
      version: (process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || '').slice(0, 7) || 'dev',
      baseUrl: BASE_URL
    });

    if (p === '/api/roles' && method === 'GET') {
      return json(res, 200, db.roles.map(r => ({ ...r, entries: publishedEntries().filter(e => e.roleKey === r.key).length })));
    }

    if (p === '/api/leaderboard' && method === 'GET') {
      return json(res, 200, { rows: leaderboard(url.searchParams.get('role')), k: kFactor() });
    }

    /* ----- sauvegarde / restauration (disque éphémère d'un hébergeur gratuit) ----- */
    if (p === '/api/admin/export' && method === 'GET') {
      if (req.headers['x-admin-token'] !== ADMIN) return json(res, 401, { error: 'token de modération requis' });
      const payload = JSON.stringify({ exportedAt: new Date().toISOString(), db });
      res.writeHead(200, headers({
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="cinelingua-${Date.now()}.json"`
      }));
      return res.end(payload);
    }
    if (p === '/api/admin/restore' && method === 'POST') {
      if (req.headers['x-admin-token'] !== ADMIN) return json(res, 401, { error: 'token de modération requis' });
      const b = await body(req, 40 * 1024 * 1024);
      const next = b.db || b;
      if (!next || !Array.isArray(next.entries) || !Array.isArray(next.votes))
        return json(res, 422, { error: 'sauvegarde invalide' });
      db = next; queueSave();
      return json(res, 200, { ok: true, entries: db.entries.length, votes: db.votes.length });
    }

    /* ----- observabilité : les chiffres restent sincères ----- */
    if (p === '/api/metrics' && method === 'GET') {
      const shareClicks = db.events.filter(e => e.name === 'share_click').length;
      const referralViews = db.events.filter(e => e.name === 'view_referral').length;
      const k = kFactor();
      return json(res, 200, {
        entries: db.entries.length, approved: publishedEntries().length,
        votes: db.votes.length, waitlist: db.waitlist.length,
        shareClicks, referralViews,
        k: { ...k, status: shareClicks === 0 ? 'aucune donnée de partage' :
              k.K >= 1 ? 'viral' : k.K >= 0.5 ? 'en croissance' : 'à renforcer' }
      });
    }

    /* ----- envoi d'une prise (multipart simplifié : JSON + base64) ----- */
    if (p === '/api/entry' && method === 'POST') {
      if (CLOSED) return json(res, 403, { error: 'Le casting est fermé. Merci à toutes les voix envoyées.' });
      const b = await body(req);
      const missing = ['roleKey', 'displayName', 'lang', 'audio'].filter(k => !b[k]);
      if (missing.length) return json(res, 400, { error: 'champs manquants', missing });
      if (!db.roles.some(r => r.key === b.roleKey)) return json(res, 400, { error: 'rôle inconnu' });
      if (b.isMinor && !b.guardianEmail) return json(res, 422, { error: 'autorisation parentale requise' });
      if (!b.consent) return json(res, 422, { error: 'autorisation de diffusion requise' });

      const buf = Buffer.from(String(b.audio).replace(/^data:[^;]+;base64,/, ''), 'base64');
      if (buf.length < 2000) return json(res, 422, { error: 'enregistrement trop court' });
      if (buf.length > 4 * 1024 * 1024) return json(res, 422, { error: 'enregistrement trop lourd (max 4 Mo)' });

      const id = uid('entry');
      await mkdir(UPLOAD_DIR, { recursive: true });
      await writeFile(join(UPLOAD_DIR, id + '.webm'), buf);

      const entry = {
        id, roleKey: b.roleKey, displayName: String(b.displayName).slice(0, 40),
        lang: String(b.lang).slice(0, 5), duration: Number(b.duration) || 0,
        email: isEmail(b.email) ? String(b.email).toLowerCase() : null,
        isMinor: !!b.isMinor, guardianEmail: b.guardianEmail || null,
        consent: true, status: 'pending', referral: b.referral || null,
        audioPath: 'audio/' + id + '.webm', createdAt: new Date().toISOString()
      };
      db.entries.push(entry);
      if (entry.email && !db.profiles.some(pr => pr.email === entry.email)) {
        db.profiles.push({ email: entry.email, firstName: entry.displayName, lang: entry.lang,
          isMinor: entry.isMinor, consentAt: new Date().toISOString() });
      }
      track('entry_created', { roleKey: entry.roleKey, entryId: id, referral: entry.referral });
      queueSave();
      return json(res, 201, { ok: true, id, shareUrl: BASE_URL + '/casting/r/' + id,
        message: 'Prise reçue. Elle sera publiée après vérification (généralement sous 24 h).' });
    }

    /* ----- vote : 1 par appareil et par jour ----- */
    if (p === '/api/vote' && method === 'POST') {
      const b = await body(req);
      const entry = db.entries.find(e => e.id === b.entryId);
      if (!entry) return json(res, 404, { error: 'enregistrement introuvable' });
      if (entry.status !== 'approved') return json(res, 409, { error: 'enregistrement pas encore publié' });
      const voter = clientKey(req);
      const day = today();
      const already = db.votes.some(v => v.entryId === entry.id && v.voter === voter && v.day === day);
      if (already) return json(res, 409, { error: 'Vous avez déjà voté pour cette voix aujourd\'hui.' });
      const perDay = db.votes.filter(v => v.voter === voter && v.day === day).length;
      if (perDay >= 10) return json(res, 429, { error: 'Limite de votes atteinte pour aujourd\'hui.' });
      db.votes.push({ id: uid('v'), entryId: entry.id, voter, day, at: new Date().toISOString() });
      track('vote', { entryId: entry.id, roleKey: entry.roleKey });
      queueSave();
      return json(res, 200, { ok: true, votes: votesFor(entry.id) });
    }

    /* ----- liste email (avant-première) ----- */
    if (p === '/api/waitlist' && method === 'POST') {
      const b = await body(req);
      if (!isEmail(b.email)) return json(res, 400, { error: 'email invalide' });
      const email = b.email.toLowerCase().trim();
      if (!db.waitlist.some(w => w.email === email)) {
        db.waitlist.push({ id: uid('w'), email, source: b.source || 'casting',
          referral: b.referral || null, lang: b.lang || 'fr', at: new Date().toISOString() });
        track('signup', { referral: b.referral || null });
        queueSave();
      }
      return json(res, 200, { ok: true, total: db.waitlist.length });
    }

    if (p === '/api/share-click' && method === 'POST') {
      const b = await body(req);
      track('share_click', { entryId: b.entryId || null, channel: b.channel || null });
      return json(res, 200, { ok: true });
    }

    /* ----- modération (privé : header x-admin-token) ----- */
    if (p === '/api/admin/entries' && method === 'GET') {
      if (req.headers['x-admin-token'] !== ADMIN) return json(res, 401, { error: 'token invalide' });
      const status = url.searchParams.get('status') || 'pending';
      return json(res, 200, db.entries.filter(e => status === 'all' || e.status === status)
        .map(e => ({ id: e.id, roleKey: e.roleKey, displayName: e.displayName, lang: e.lang,
          duration: e.duration, isMinor: e.isMinor, status: e.status, createdAt: e.createdAt })));
    }

    if (p === '/api/admin/moderate' && method === 'POST') {
      if (req.headers['x-admin-token'] !== ADMIN) return json(res, 401, { error: 'token invalide' });
      const b = await body(req);
      const entry = db.entries.find(e => e.id === b.entryId);
      if (!entry) return json(res, 404, { error: 'introuvable' });
      if (!['approve', 'reject'].includes(b.action)) return json(res, 400, { error: 'action invalide' });
      entry.status = b.action === 'approve' ? 'approved' : 'rejected';
      entry.rejectReason = b.note || null;
      entry.moderatedAt = new Date().toISOString();
      db.moderation = db.moderation || [];
      db.moderation.push({ entryId: entry.id, action: b.action, note: b.note || null, at: entry.moderatedAt });
      queueSave();
      return json(res, 200, { ok: true, id: entry.id, status: entry.status });
    }

    if (p === '/api/stats' && method === 'GET') {
      return json(res, 200, {
        entries: db.entries.length, approved: publishedEntries().length,
        votes: db.votes.length, waitlist: db.waitlist.length, k: kFactor()
      });
    }

    /* ----- audio privé (lecture seule, pas de listing) ----- */
    if (p.startsWith('/api/audio/')) {
      const id = p.split('/').pop().replace(/[^a-z0-9-]/gi, '');
      const entry = db.entries.find(e => e.id === id);
      if (!entry || entry.status !== 'approved') { res.writeHead(404); return res.end('not found'); }
      const ok = await serveFile(res, join(UPLOAD_DIR, id + '.webm'));
      if (!ok) { res.writeHead(404); res.end(); }
      return;
    }

    /* ---------- PAGES ---------- */
    const PAGES = {
      '/studio': 'CineLingua.html', '/scene': 'scene.html', '/videos': 'videos.html',
      '/emails': 'emails.html', '/jour-j': 'jour-j.html', '/soir-j1': 'soir-j1.html',
      '/kit-jour-j': 'jour-j.html', '/checklist': 'soir-j1.html', '/site': 'index.html',
      '/accueil': 'index.html', '/bienvenue': 'hub.html', '/deploiement': 'deploiement.html'
    };
    if (PAGES[p]) return sendPage(res, PAGES[p], {});
    if (p === '/') return sendPage(res, 'hub.html', {});
    if (p === '/casting' || p === '/voter') return sendPage(res, 'voter.html', {});
    if (p.startsWith('/casting/r/')) {
      const id = p.split('/').pop();
      const entry = db.entries.find(e => e.id === id);
      if (entry && entry.referral) track('view_referral', { entryId: id, referral: entry.referral });
      return sendPage(res, 'voter.html', { entryId: id });
    }

    /* ---------- STATIQUES (site) ---------- */
    if (p === '/index.html' || p === '/index') return sendPage(res, 'index.html', {});
    const safe = normalize(p).replace(/^(\.\.[/\\])+/, '');
    const filePath = join(PUBLIC, safe === '/' ? 'index.html' : safe);
    if (filePath.startsWith(PUBLIC)) {
      if (await serveFile(res, filePath)) return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Page introuvable');
  } catch (err) {
    const code = err.message === 'payload_too_large' ? 413 : 500;
    json(res, code, { error: err.message });
  }
});

async function sendPage(res, file, vars) {
  try {
    let html = await readFile(join(PUBLIC, file), 'utf8');
    for (const [k, v] of Object.entries(vars)) html = html.replaceAll('{{' + k + '}}', v);
    html = html.replace(/\{\{\w+\}\}/g, '');   // aucun gabarit ne doit rester visible
    res.writeHead(200, headers({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }));
    res.end(html);
  } catch {
    res.writeHead(500); res.end('template manquant');
  }
}

function startupWarnings() {
  const w = [];
  if (ADMIN === 'dev-token') w.push("MODERATION_TOKEN par défaut : n'importe qui peut modérer. Définissez-le.");
  if (SALT === 'change-me-en-prod') w.push('VOTE_SALT par défaut : les votes sont devinables. Définissez-le.');
  if (/localhost|127\.0\.0\.1/.test(BASE_URL) && !PROD)
    w.push('BASE_URL = ' + BASE_URL + ' → les liens de partage envoyés par email seront cassés en ligne.');
  if (w.length) {
    console.log('\n⚠ AVERTISSEMENTS DE CONFIGURATION');
    for (const x of w) console.log('  · ' + x);
    console.log('');
  }
}

server.listen(PORT, '0.0.0.0', () => {
  startupWarnings();
  console.log(`CinéLingua Casting — http://localhost:${PORT}/casting`);
  console.log(`Classement : http://localhost:${PORT}/api/leaderboard`);
  console.log(`Pages : /accueil  /studio  /scene  /videos  /emails  /jour-j  /soir-j1  /deploiement`);
});
