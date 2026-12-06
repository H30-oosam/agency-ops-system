// api/read.js — read-only proxy in front of the Apps Script backend.
//
// HANDOFF NOTE (future work, not built):
//   The eventual sub-second first load needs a Google service account (Sheets API)
//   read by this function. Requirements, when someone picks it up:
//     1. Service account in Hossam's Google Cloud project, Sheets API enabled, JSON key.
//     2. The account gets VIEWER on the database sheet only (writes stay in Apps Script).
//     3. The key lives only in a Vercel env var named GOOGLE_SERVICE_ACCOUNT_JSON.
//        It must never be pasted into a message, the repo, the bundle or a log line.
//     4. Creating the key needs Hossam signed in to Google Cloud, and he must paste the
//        key into Vercel himself: the key cannot be moved out of a browser sandbox.
//   Until then this proxy only fronts Apps Script, with its own cache.

const crypto = require('crypto');

const UPSTREAM =
  process.env.AGS_URL ||
  'https://script.google.com/macros/s/AKfycbx8PGk_vAzNX_7pUYyRfTCyPHSXQjwoqaD2ofhzASoVQaEiKPUEegAX9iH4KpHPhYmkTA/exec';

const FRESH_MS = 60 * 1000;           // public routes: serve without asking upstream
const STALE_MS = 10 * 60 * 1000;      // public routes may be served while revalidating
// Routes that answer for one session are reused for AUTH_FRESH_MS, then may be served
// stale for AUTH_STALE_MS more while a fresh copy is fetched in the background. That is
// safe because the app purges this cache on every write (see the bust handling below):
// a revoked permission or a logged-out session is dropped within a second of the change.
// Worst case with no purge at all is AUTH_FRESH_MS + AUTH_STALE_MS.
const AUTH_FRESH_MS = 120 * 1000;
const AUTH_STALE_MS = 60 * 1000;
const PUBLIC_ROUTES = new Set(['apiPublic', 'apiPayInfo']);

// Only read routes may pass through here. Writes always go straight to Apps Script.
const READ_ROUTES = new Set([
  'apiPublic', 'apiBootstrap', 'apiDashboard', 'apiDashboardAll', 'apiWorkSummary',
  'apiTeam', 'apiTeamOptions', 'apiClients', 'apiContracts', 'apiSettings', 'apiLists',
  'apiOnboarding', 'apiProjects', 'apiTasks', 'apiInstallments', 'apiPayments',
  'apiPayroll', 'apiCommissions', 'apiListRows', 'apiUsers', 'apiPerms',
]);

// A purge only ever costs a cache miss, but keep it behind a value both sides can
// derive without provisioning a secret.
const PURGE_SIG = crypto.createHash('sha256').update('purge|' + UPSTREAM).digest('hex').slice(0, 24);

const cache = new Map();   // key -> { t, body }
const inflight = new Map(); // key -> Promise

// Every entry belongs to one session: the token is hashed into the key, so two
// users can never read each other's cached answer, and a purge can drop exactly
// one session's entries.
function tokenHash(t) {
  return crypto.createHash('sha256').update(String(t || '')).digest('hex').slice(0, 16);
}

function keyOf(fn, args, bust) {
  const list = args || [];
  const who = tokenHash(list[0]);
  const rest = JSON.stringify(list.slice(1));
  return fn + '|' + who + '|' + rest + '|' + String(bust || 0);
}

function purge(scope, token) {
  if (scope === 'all') {
    const n = cache.size;
    cache.clear();
    return n;
  }
  const tag = '|' + tokenHash(token) + '|';
  let n = 0;
  for (const k of Array.from(cache.keys())) {
    if (k.indexOf(tag) > 0) { cache.delete(k); n += 1; }
  }
  return n;
}

async function fetchUpstream(fn, args) {
  const r = await fetch(UPSTREAM, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ fn, args: args || [] }),
    redirect: 'follow',
  });
  const text = await r.text();
  if (!r.ok) throw new Error('upstream ' + r.status);
  return text;
}

function refresh(key, fn, args, plainKey) {
  if (inflight.has(key)) return inflight.get(key);
  const p = fetchUpstream(fn, args)
    .then((text) => {
      // Never cache an error answer: an expired session or a thrown route must not
      // be replayed for ten minutes.
      if (!/^\s*\{\s*"error"/.test(text)) {
        const entry = { t: Date.now(), body: text };
        cache.set(key, entry);
        // A cache-busting read also refreshes the normal key, so the reads that
        // follow a save are served from the fresh copy instead of the old one.
        if (plainKey) cache.set(plainKey, entry);
      }
      return text;
    })
    .finally(() => { inflight.delete(key); });
  inflight.set(key, p);
  return p;
}

// After a session bootstraps, warm the tabs the app is most likely to open next,
// so switching tabs is a cache hit instead of a cold trip to Apps Script. Only
// routes the caller may read end up cached: a refused route answers with an error,
// and error answers are never stored.
const WARM_ROUTES = ['apiTasks', 'apiClients', 'apiProjects', 'apiInstallments', 'apiPayments', 'apiTeam'];

function warmFor(args) {
 const token = (args || [])[0];
 if (!token) return;
 for (const route of WARM_ROUTES) {
 const key = keyOf(route, [token], 0);
 if (cache.has(key)) continue;
 refresh(key, route, [token]).catch(() => {});
 }
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  // The response is per-user (it carries a session token in the request body),
  // so no shared browser or CDN cache may keep it; the cache below is ours.
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method not allowed' });
    return;
  }

  let body = req.body;
  try {
    if (typeof body === 'string') body = JSON.parse(body);
    if (!body || typeof body !== 'object') body = {};
  } catch (e) {
    res.status(400).json({ error: 'bad request body' });
    return;
  }

  const fn = String(body.fn || '');
  const args = Array.isArray(body.args) ? body.args : [];
  const bust = Number(body.bust || 0);

  // A bust means the app has just saved, deleted, logged out or changed a permission.
  // Another session may be affected, so drop the whole cache rather than one key.
  if (bust) purge('all');

  // Cache purge. Scope 'token' drops one session's entries and needs that session's
  // token; scope 'all' is used when permissions or a user's status changed and needs
  // the shared signature.
  if (fn === '__purge') {
    const scope = String(body.scope || 'all');
    const tok = String(body.token || '');
    const sig = String(body.sig || '');
    if (scope === 'token' && !tok) {
      res.status(400).json({ error: 'token required for a token purge' });
      return;
    }
    if (scope === 'all' && sig !== PURGE_SIG) {
      res.status(403).json({ error: 'bad purge signature' });
      return;
    }
    const n = purge(scope, tok);
    res.setHeader('X-Proxy-Cache', 'purged');
    res.status(200).json({ purged: n, scope: scope, at: Date.now() });
    return;
  }

  if (!READ_ROUTES.has(fn)) {
    res.status(400).json({ error: 'route not allowed through the read proxy' });
    return;
  }

  // A bootstrap or a dashboard load means someone just opened the app: warm the
  // next few tabs in the background while this response goes out.
  if (fn === 'apiBootstrap' || fn === 'apiDashboardAll') warmFor(args);

  const key = keyOf(fn, args, bust);
  const hit = cache.get(key);
  const age = hit ? Date.now() - hit.t : Infinity;

  const freshLimit = PUBLIC_ROUTES.has(fn) ? FRESH_MS : AUTH_FRESH_MS;
  if (hit && !bust && age < freshLimit) {
    res.setHeader('X-Proxy-Cache', 'hit');
    res.status(200).send(hit.body);
    return;
  }

  // A read that carries a bust flag means the app has just saved something, so it
  // must go to the source. It refreshes the plain key too, which is what the reads
  // after it are served from.
  const plainKey = keyOf(fn, args, 0);

  const staleLimit = PUBLIC_ROUTES.has(fn) ? STALE_MS : AUTH_STALE_MS;
  if (hit && !bust && staleLimit && age < staleLimit) {
    // Serve what we have and refresh in the background.
    refresh(key, fn, args).catch(() => {});
    res.setHeader('X-Proxy-Cache', 'stale');
    res.status(200).send(hit.body);
    return;
  }

  try {
    const text = await refresh(key, fn, args, bust ? plainKey : null);
    res.setHeader('X-Proxy-Cache', 'miss');
    res.status(200).send(text);
  } catch (e) {
    if (hit && staleLimit && age < staleLimit) {
      res.setHeader('X-Proxy-Cache', 'stale-error');
      res.status(200).send(hit.body);
      return;
    }
    res.setHeader('X-Proxy-Cache', 'error');
    res.status(502).json({ error: 'upstream unavailable' });
  }
};
