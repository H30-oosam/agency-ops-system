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

const UPSTREAM =
  process.env.AGS_URL ||
  'https://script.google.com/macros/s/AKfycbx8PGk_vAzNX_7pUYyRfTCyPHSXQjwoqaD2ofhzASoVQaEiKPUEegAX9iH4KpHPhYmkTA/exec';

const FRESH_MS = 60 * 1000;      // serve without asking upstream
const STALE_MS = 10 * 60 * 1000; // may be served while revalidating

// Only read routes may pass through here. Writes always go straight to Apps Script.
const READ_ROUTES = new Set([
  'apiPublic', 'apiBootstrap', 'apiDashboard', 'apiDashboardAll', 'apiWorkSummary',
  'apiTeam', 'apiTeamOptions', 'apiClients', 'apiContracts', 'apiSettings', 'apiLists',
  'apiOnboarding', 'apiProjects', 'apiTasks', 'apiInstallments', 'apiPayments',
  'apiPayroll', 'apiCommissions', 'apiListRows', 'apiUsers', 'apiPerms',
]);

const cache = new Map();   // key -> { t, body }
const inflight = new Map(); // key -> Promise

function keyOf(fn, args, bust) {
  return fn + '|' + JSON.stringify(args || []) + '|' + String(bust || 0);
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

  if (!READ_ROUTES.has(fn)) {
    res.status(400).json({ error: 'route not allowed through the read proxy' });
    return;
  }

  const key = keyOf(fn, args, bust);
  const hit = cache.get(key);
  const age = hit ? Date.now() - hit.t : Infinity;

  if (hit && !bust && age < FRESH_MS) {
    res.setHeader('X-Proxy-Cache', 'hit');
    res.status(200).send(hit.body);
    return;
  }

  // A read that carries a bust flag (the app just saved something) must be fresh.
  // If the plain key is already fresh we can still use it: it was refreshed by the
  // first bust read that followed the write.
  const plainKey = keyOf(fn, args, 0);
  if (bust) {
    const plain = cache.get(plainKey);
    if (plain && Date.now() - plain.t < FRESH_MS) {
      res.setHeader('X-Proxy-Cache', 'hit-after-bust');
      res.status(200).send(plain.body);
      return;
    }
  }

  if (hit && !bust && age < STALE_MS) {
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
    if (hit && age < STALE_MS) {
      res.setHeader('X-Proxy-Cache', 'stale-error');
      res.status(200).send(hit.body);
      return;
    }
    res.setHeader('X-Proxy-Cache', 'error');
    res.status(502).json({ error: 'upstream unavailable' });
  }
};
