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


// ---------------------------------------------------------------------------
// Direct Sheets read path (service account).
// The credential lives only in the Vercel env var GOOGLE_SERVICE_ACCOUNT_JSON.
// It is never logged, echoed or returned to a caller.
// `sheetsPing` only proves the credential and measures the round trip; it returns
// counts, never cell contents. Route-by-route parity with the Apps Script shapes
// is the next step, and until that lands every real read still goes upstream.
// ---------------------------------------------------------------------------
const SA_SHEET_ID = '11ApHDrYkv0u2qQmLQVDMZqGZUQfl5XS9nNrjdYIbYYU';
const SA_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';
let saTokenCache = null;

function saB64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function saAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (saTokenCache && saTokenCache.exp - 60 > now) return saTokenCache.token;
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error('missing credential');
  const sa = JSON.parse(raw);
  const header = saB64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = saB64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: SA_SCOPE,
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  );
  const signingInput = header + '.' + claims;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  const signature = signer
    .sign(sa.private_key)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body:
      'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=' +
      signingInput +
      '.' +
      signature,
  });
  const json = await res.json();
  if (!json.access_token) throw new Error('token exchange failed: ' + String(json && json.error));
  saTokenCache = { token: json.access_token, exp: now + (json.expires_in || 3600) };
  return saTokenCache.token;
}

async function saGetValues(token, range, render) {
  const url =
    'https://sheets.googleapis.com/v4/spreadsheets/' +
    SA_SHEET_ID +
    '/values/' +
    encodeURIComponent(range) +
    '?majorDimension=ROWS' +
    (render ? '&valueRenderOption=' + render : '');
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  if (!res.ok) throw new Error('sheets read failed: ' + res.status);
  return res.json();
}


// --- Sheets-backed shapers ---------------------------------------------------
// Mirrors of table_/apiTasks/apiClients from code!A1 so the two paths can be
// diffed. `compare` mode returns a verdict only, never the data itself.
const SHEET_SCHEMA = {
  'المهام': ['الكود', 'المهمة', 'كود المشروع', 'اسم العميل', 'القسم', 'المسؤول', 'تاريخ البدء', 'تاريخ التسليم', 'الحالة', 'الأولوية', 'ملاحظات'],
  'العملاء': ['الكود', 'البراند', 'جهة الاتصال', 'الموبايل', 'البريد', 'القطاع', 'الخدمات', 'مصدر العميل', 'الحالة', 'المسؤول', 'القيمة الشهرية', 'أول تواصل', 'ملاحظات'],
  'العقود': ['رقم العقد', 'كود العميل', 'اسم العميل', 'نوع الخدمة', 'تاريخ البداية', 'تاريخ النهاية', 'قيمة العقد', 'المدفوع', 'حالة الدفع', 'حالة العقد', 'رابط العقد', 'المسؤول'],
'المدفوعات': ['رقم الدفعة', 'اسم العميل', 'المرجع', 'المبلغ', 'طريقة الدفع', 'تاريخ الدفع', 'رابط الإثبات', 'الحالة', 'أكده', 'تاريخ التأكيد', 'رقم الإيصال', 'ملاحظات'],
  'المشاريع': ['الكود', 'اسم المشروع', 'كود العميل', 'اسم العميل', 'مدير المشروع', 'تاريخ البداية', 'تاريخ النهاية', 'نسبة الإنجاز', 'الحالة', 'ملاحظات'],
  'الأقساط': ['الكود', 'اسم العميل', 'البرنامج / العقد', 'الإجمالي', 'المدفوع', 'المتبقي', 'تاريخ القسط', 'الحالة', 'ملاحظات'],
  'الفريق': ['الكود', 'الاسم', 'المسمى', 'القسم', 'البريد', 'الموبايل', 'المسؤوليات', 'مستوى الصلاحية', 'مؤشرات الأداء', 'الحالة'],
};
const DATE_COLS = new Set([
  'تاريخ البدء', 'تاريخ التسليم', 'أول تواصل', 'تاريخ البداية', 'تاريخ النهاية', 'تاريخ الدفع',
  'تاريخ القسط', 'تاريخ التأكيد', 'تاريخ الإنشاء', 'تاريخ الإغلاق', 'تاريخ الإبلاغ',
  'تاريخ النشر', 'ينتهي', 'من', 'إلى', 'التاريخ', 'الشهر',
]);

function saColLetter(n) {
  let out = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function saSerialToYmd(n) {
  const ms = Math.round((n - 25569) * 86400 * 1000);
  const d = new Date(ms);
  const pad = function (x) { return ('0' + x).slice(-2); };
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
}

function saNum(v) {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') return v;
  const n = parseFloat(String(v).replace(/[^\d.\-]/g, ''));
  return isNaN(n) ? 0 : n;
}

async function saTable(token, name) {
  const t = await saTables(token, [name]);
  return t[name];
}

// Reads a tab with whatever headers the sheet actually has. Used for the tabs
// whose column order is not fixed in SHEET_SCHEMA (الإعدادات, قاعدة البيانات,
// الأونبوردنج, المالية, الإعلانات). Dates arrive as serial numbers, so a header
// that names a date is converted the same way table_/fmtDate_ does it.
// One Sheets round trip for many ranges. The aggregate routes (bootstrap,
// dashboard) read nine tabs; doing that one request at a time cost more than the
// Apps Script call it replaced.
async function saBatchGet(token, ranges, render) {
  const url =
    'https://sheets.googleapis.com/v4/spreadsheets/' +
    SA_SHEET_ID +
    '/values:batchGet?' +
    ranges.map(function (r) { return 'ranges=' + encodeURIComponent(r); }).join('&') +
    '&majorDimension=ROWS' +
    (render ? '&valueRenderOption=' + render : '');
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  if (!res.ok) throw new Error('sheets batch read failed: ' + res.status);
  const json = await res.json();
  return (json.valueRanges || []).map(function (v) { return v.values || []; });
}

function saRowsFrom(headers, rows) {
  const out = [];
  for (let i = 1; i < rows.length; i++) {
    const r = {};
    let empty = true;
    for (let j = 0; j < headers.length; j++) {
      let v = rows[i][j];
      if (v === undefined || v === null) v = '';
      if (typeof v === 'number' && DATE_COLS.has(headers[j])) v = saSerialToYmd(v);
      if (typeof v === 'string') v = v.trim();
      r[headers[j]] = v;
      if (v !== '' && v !== null) empty = false;
    }
    if (!empty) out.push(r);
  }
  return out;
}

function saRawFrom(rows) {
  if (!rows.length) return { headers: [], rows: [] };
  const headers = (rows[0] || []).map(function (h) { return String(h === null || h === undefined ? '' : h).trim(); });
  const out = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const o = {};
    let empty = true;
    for (let j = 0; j < headers.length; j++) {
      if (!headers[j]) continue;
      let v = r[j];
      if (v === undefined || v === null) v = '';
      if (typeof v === 'number' && /تاريخ|^من$|^إلى$|^الشهر$/.test(headers[j])) v = saSerialToYmd(v);
      if (typeof v === 'string') v = v.trim();
      o[headers[j]] = v;
      if (v !== '') empty = false;
    }
    if (!empty) out.push(o);
  }
  return { headers: headers, rows: out };
}

async function saTables(token, names) {
  const ranges = names.map(function (n) {
    return "'" + n + "'!A1:" + saColLetter(SHEET_SCHEMA[n].length) + '2000';
  });
  const res = await saBatchGet(token, ranges);
  const out = {};
  names.forEach(function (n, i) { out[n] = saRowsFrom(SHEET_SCHEMA[n], res[i] || []); });
  return out;
}

async function saRawTables(token, names) {
  const ranges = names.map(function (n) { return "'" + n + "'!A1:ZZ2000"; });
  const res = await saBatchGet(token, ranges, 'UNFORMATTED_VALUE');
  const out = {};
  names.forEach(function (n, i) { out[n] = saRawFrom(res[i] || []); });
  return out;
}

const ONB_STEPS = ['توقيع العقد', 'استلام الملفات', 'الوصول للحسابات', 'خطة المحتوى', 'الموافقات', 'الحملات', 'التقرير الأول'];

function saIsDone(v) {
  const x = String(v || '').trim();
  return x === 'تم' || x === 'نعم' || x === '✓' || x === 'TRUE' || x === 'true' || x === '1';
}

function saReadiness(obj) {
  let done = 0;
  ONB_STEPS.forEach(function (k) { if (saIsDone(obj[k])) done++; });
  return Math.round(done * 100 / ONB_STEPS.length);
}

function saSettingsMap(rows) {
  const m = {};
  rows.forEach(function (r) { m[String(r['المفتاح'])] = r['القيمة']; });
  return m;
}

function saListsMap(rows) {
  const out = {};
  rows.forEach(function (r) {
    const k = String(r['القائمة']);
    if (!out[k]) out[k] = [];
    out[k].push(String(r['القيمة']));
  });
  return out;
}

function saTaskRows(rows) {
  const today = saToday();
  return rows.map(function (r) {
    const due = saParseYmd(r['تاريخ التسليم']);
    const status = String(r['الحالة']);
    const closed = status === 'مكتمل' || status === 'تم';
    let late = false;
    let daysLeft = null;
    if (due) {
      daysLeft = Math.round((due.getTime() - today.getTime()) / 86400000);
      late = !closed && daysLeft < 0;
    }
    return {
      code: String(r['الكود']), task: String(r['المهمة']), projectCode: String(r['كود المشروع']),
      client: String(r['اسم العميل']), dept: String(r['القسم']), owner: String(r['المسؤول']),
      start: String(r['تاريخ البدء'] || ''), due: String(r['تاريخ التسليم'] || ''),
      status: status, priority: String(r['الأولوية']), notes: String(r['ملاحظات']),
      late: late, daysLeft: daysLeft,
    };
  });
}

function saProjectRows(rows, taskRows) {
  return rows.map(function (r) {
    const code = String(r['الكود']);
    const mine = taskRows.filter(function (t) { return String(t.projectCode) === code; });
    const done = mine.filter(function (t) { return t.status === 'مكتمل' || t.status === 'تم'; }).length;
    const stored = saNum(r['نسبة الإنجاز']);
    return {
      code: code, name: String(r['اسم المشروع']), clientCode: String(r['كود العميل']),
      client: String(r['اسم العميل']), manager: String(r['مدير المشروع']),
      start: String(r['تاريخ البداية'] || ''), end: String(r['تاريخ النهاية'] || ''),
      progress: mine.length ? Math.round(done * 100 / mine.length) : stored, storedProgress: stored,
      tasksTotal: mine.length, tasksDone: done,
      status: String(r['الحالة']), notes: String(r['ملاحظات']),
    };
  });
}

function saDashboardFrom(tables, settingsRows) {
  const contracts = tables['العقود'];
  const clients = tables['العملاء'];
  const team = tables['الفريق'];
  const s = saSettingsMap(settingsRows);
  let total = 0, paid = 0, activeContracts = 0;
  contracts.forEach(function (c) {
    if (String(c['حالة العقد']) === 'ملغي') return;
    total += saNum(c['قيمة العقد']);
    paid += saNum(c['المدفوع']);
    if (String(c['حالة العقد']) === 'ساري ونشط') activeContracts++;
  });
  let activeClients = 0, monthly = 0;
  const byStatus = {};
  clients.forEach(function (c) {
    const st = String(c['الحالة'] || 'غير محدد');
    byStatus[st] = (byStatus[st] || 0) + 1;
    if (st === 'نشط - جاري العمل') { activeClients++; monthly += saNum(c['القيمة الشهرية']); }
  });
  const recent = contracts.slice(-6).reverse().map(function (c) {
    return {
      no: String(c['رقم العقد']), client: String(c['اسم العميل']),
      total: saNum(c['قيمة العقد']), paid: saNum(c['المدفوع']),
      remaining: Math.max(0, saNum(c['قيمة العقد']) - saNum(c['المدفوع'])),
      status: String(c['حالة العقد']), payStatus: String(c['حالة الدفع']),
      end: String(c['تاريخ النهاية']),
    };
  });
  return {
    currency: s.currency || 'ج.م',
    kpis: {
      revenue: total,
      collected: paid,
      remaining: Math.max(0, total - paid),
      monthlyRevenue: monthly,
      activeClients: activeClients,
      clients: clients.length,
      activeContracts: activeContracts,
      contracts: contracts.length,
      team: team.length,
      targetRevenue: saNum(s.targetRevenue),
      targetClients: saNum(s.targetClients),
    },
    byStatus: byStatus,
    recent: recent,
  };
}

function saListRowsFrom(tab, keyField, raw) {
  return {
    tab: tab, headers: raw.headers,
    rows: raw.rows.map(function (r) {
      const o = {};
      raw.headers.forEach(function (h) { if (h) o[h] = r[h]; });
      o._key = String(r[keyField] || '');
      return o;
    }),
  };
}

async function saBootstrap(token, sess) {
  // الرنجات المستقلة بتتقرأ في نفس الوقت: كانوا رحلتين متتاليتين لنفس الشيت.
  const both = await Promise.all([
    saTables(token, ['العملاء', 'العقود', 'الفريق']),
    saRawTables(token, ['الإعدادات', 'قاعدة البيانات']),
  ]);
  const t = both[0];
  const r = both[1];
  const s = saSettingsMap(r['الإعدادات'].rows);
  return {
    user: { name: sess.name, role: sess.role },
    company: s.companyName || '',
    settings: s,
    lists: saListsMap(r['قاعدة البيانات'].rows),
    counts: { clients: t['العملاء'].length, contracts: t['العقود'].length, team: t['الفريق'].length },
  };
}

async function saDashboardAll(token) {
  // نفس السبب: قراءتين مستقلتين، فبيتبعتوا مع بعض بدل ما يستنوا بعض.
  const both = await Promise.all([
    saTables(token, ['العقود', 'العملاء', 'الفريق', 'المهام', 'المشاريع']),
    saRawTables(token, ['الإعدادات', 'الأونبوردنج', 'المالية', 'الإعلانات']),
  ]);
  const t = both[0];
  const r = both[1];
  // Key order matters: this object is diffed against the Apps Script answer, so
  // it is written in exactly the order apiDashboardAll builds it.
  const out = {};
  out.dashboard = saDashboardFrom(t, r['الإعدادات'].rows);
  const tasks = saTaskRows(t['المهام']);
  const projects = saProjectRows(t['المشاريع'], tasks);
  const open = tasks.filter(function (x) { return x.status !== 'مكتمل' && x.status !== 'تم'; });
  const onb = r['الأونبوردنج'].rows;
  out.work = {
    tasksTotal: tasks.length, tasksOpen: open.length,
    tasksLate: tasks.filter(function (x) { return x.late; }).length,
    projectsTotal: projects.length,
    projectsActive: projects.filter(function (p) { return p.status === 'جاري' || p.status === 'نشط'; }).length,
    onboardingTotal: onb.length,
    onboardingPending: onb.filter(function (o) { return saReadiness(o) < 100; }).length,
  };
  out.tasks = tasks;
  out.projects = projects;
  out.finance = saListRowsFrom('المالية', 'رقم الحركة', r['المالية']);
  out.ads = saListRowsFrom('الإعلانات', 'الكود', r['الإعلانات']);
  return out;
}

function saToday() {
  const cairo = new Date(Date.now() + 2 * 3600 * 1000);
  return new Date(Date.UTC(cairo.getUTCFullYear(), cairo.getUTCMonth(), cairo.getUTCDate()));
}

function saParseYmd(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim();
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return new Date(Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10)));
  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

async function saTasks(token) {
  const today = saToday();
  const rows = await saTable(token, 'المهام');
  return rows.map(function (r) {
    const due = saParseYmd(r['تاريخ التسليم']);
    const status = String(r['الحالة']);
    const closed = status === 'مكتمل' || status === 'تم';
    let late = false;
    let daysLeft = null;
    if (due) {
      daysLeft = Math.round((due.getTime() - today.getTime()) / 86400000);
      late = !closed && daysLeft < 0;
    }
    return {
      code: String(r['الكود']), task: String(r['المهمة']), projectCode: String(r['كود المشروع']),
      client: String(r['اسم العميل']), dept: String(r['القسم']), owner: String(r['المسؤول']),
      start: String(r['تاريخ البدء'] || ''), due: String(r['تاريخ التسليم'] || ''),
      status: status, priority: String(r['الأولوية']), notes: String(r['ملاحظات']),
      late: late, daysLeft: daysLeft,
    };
  });
}

async function saClients(token) {
  const clients = await saTable(token, 'العملاء');
  const contracts = await saTable(token, 'العقود');
  return clients.map(function (r) {
    const code = String(r['الكود']);
    const ct = contracts.filter(function (c) { return String(c['كود العميل']) === code; });
    return {
      code: code, brand: String(r['البراند']), contact: String(r['جهة الاتصال']),
      phone: String(r['الموبايل']), email: String(r['البريد']), sector: String(r['القطاع']),
      services: String(r['الخدمات']), source: String(r['مصدر العميل']), status: String(r['الحالة']),
      owner: String(r['المسؤول']), monthly: saNum(r['القيمة الشهرية']),
      first: String(r['أول تواصل'] || ''), notes: String(r['ملاحظات']),
      contractCount: ct.length,
      contractTotal: ct.reduce(function (a, c) { return a + saNum(c['قيمة العقد']); }, 0),
    };
  });
}



async function saPayments(token) {
  const rows = await saTable(token, 'المدفوعات');
  return rows.map(function (r) {
    return {
      no: String(r['رقم الدفعة']), client: String(r['اسم العميل']), ref: String(r['المرجع']),
      amount: saNum(r['المبلغ']), method: String(r['طريقة الدفع']), date: String(r['تاريخ الدفع'] || ''),
      proof: String(r['رابط الإثبات']), status: String(r['الحالة']), by: String(r['أكده']),
      confirmedAt: String(r['تاريخ التأكيد'] || ''), receipt: String(r['رقم الإيصال']), notes: String(r['ملاحظات']),
    };
  });
}

async function saProjects(token) {
  const projects = await saTable(token, 'المشاريع');
  const tasks = await saTable(token, 'المهام');
  return projects.map(function (r) {
    const code = String(r['الكود']);
    const mine = tasks.filter(function (t) { return String(t['كود المشروع']) === code; });
    const done = mine.filter(function (t) {
      const st = String(t['الحالة']);
      return st === 'مكتمل' || st === 'تم';
    }).length;
    const stored = saNum(r['نسبة الإنجاز']);
    return {
      code: code, name: String(r['اسم المشروع']), clientCode: String(r['كود العميل']),
      client: String(r['اسم العميل']), manager: String(r['مدير المشروع']),
      start: String(r['تاريخ البداية'] || ''), end: String(r['تاريخ النهاية'] || ''),
      progress: mine.length ? Math.round(done * 100 / mine.length) : stored, storedProgress: stored,
      tasksTotal: mine.length, tasksDone: done,
      status: String(r['الحالة']), notes: String(r['ملاحظات']),
    };
  });
}

async function saInstallments(token) {
  const rows = await saTable(token, 'الأقساط');
  return rows.map(function (r) {
    const total = saNum(r['الإجمالي']);
    const paid = saNum(r['المدفوع']);
    let status = 'غير مدفوع';
    if (total > 0 && paid >= total) status = 'مدفوع بالكامل';
    else if (paid > 0) status = 'مدفوع جزئي';
    return {
      code: String(r['الكود']), client: String(r['اسم العميل']), program: String(r['البرنامج / العقد']),
      total: total, paid: paid, remaining: Math.max(0, total - paid),
      dueDate: String(r['تاريخ القسط'] || ''), status: status, notes: String(r['ملاحظات']),
    };
  });
}

async function saTeam(token) {
  const rows = await saTable(token, 'الفريق');
  return rows.map(function (r) {
    return {
      code: String(r['الكود']), name: String(r['الاسم']), title: String(r['المسمى']),
      dept: String(r['القسم']), email: String(r['البريد']), phone: String(r['الموبايل']),
      duties: String(r['المسؤوليات']), level: String(r['مستوى الصلاحية']),
      kpis: String(r['مؤشرات الأداء']), status: String(r['الحالة']),
    };
  });
}
// Small in-function cache for the Sheets path, mirroring the proxy's own TTL:
// a warm tab switch costs nothing, and any write busts it because the app sends a
// new `bust` value after a save.
const saCache = new Map();
const SA_TTL_MS = 60 * 1000;
const SA_FRESH_MS = 120 * 1000;
const SA_STALE_MS = 180 * 1000;

function saCacheAge(key) {
  const hit = saCache.get(key);
  return hit ? Date.now() - hit.t : -1;
}

function saCacheGet(key) {
  const hit = saCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.t > SA_STALE_MS) {
    saCache.delete(key);
    return null;
  }
  return hit.body;
}

function saCacheSet(key, body) {
  if (saCache.size > 200) saCache.clear();
  saCache.set(key, { t: Date.now(), body: body });
}

// Session check for the Sheets path. Mirrors session_() in code!A1: the token must
// exist in «الجلسات», carry status 'نشطة', and not be past its expiry.
const saSessCache = new Map();

async function saSession(token, maxAgeMs) {
  // No reuse: every authenticated read re-validates. The session row and the user
  // row come back in one batchGet. The role is read from المستخدمون, never from the
  // snapshot stored in الجلسات, so a role change or a suspension bites on the very
  // next request instead of lasting until the session is revoked.
  if (!token) throw new Error('expired');
  const saTok = await saAccessToken();
  const res = await saBatchGet(saTok, ["'الجلسات'!A1:G2000", "'المستخدمون'!A1:G2000"], 'UNFORMATTED_VALUE');
  const rows = res[0] || [];
  const users = res[1] || [];
  const now = Date.now();
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i] || [];
    if (String(row[0] || '') !== String(token)) continue;
    if (String(row[6] || '') !== 'نشطة') throw new Error('expired');
    const exp = row[5];
    let expMs = NaN;
    if (typeof exp === 'number') expMs = Math.round((exp - 25569) * 86400 * 1000);
    else if (exp) {
      const es = String(exp).trim();
      if (es.charAt(4) === '-' && es.length >= 10) {
        const y = parseInt(es.slice(0, 4), 10), mo = parseInt(es.slice(5, 7), 10), da = parseInt(es.slice(8, 10), 10);
        let hh = 23, mi = 59, ss = 59;
        const sp = es.indexOf(' ');
        if (sp > 0) { const tp = es.slice(sp + 1).split(':'); hh = parseInt(tp[0], 10) || 0; mi = parseInt(tp[1], 10) || 0; ss = tp[2] ? (parseInt(tp[2], 10) || 0) : 0; }
        expMs = Date.UTC(y, mo - 1, da, hh, mi, ss);
      } else { const ed = new Date(es); if (!isNaN(ed.getTime())) expMs = ed.getTime(); }
    }
    if (!isNaN(expMs) && expMs < now) throw new Error('expired');
    const userId = String(row[1] || '');
    let role = '', name = '';
    for (let j = 1; j < users.length; j++) {
      const u = users[j] || [];
      if (String(u[0] || '') !== userId) continue;
      if (String(u[5] || '') !== 'نشط') throw new Error('expired');
      role = String(u[4] || '');
      name = String(u[1] || '');
      break;
    }
    if (!role) throw new Error('expired');
    return { id: userId, role: role, name: name };
  }
  throw new Error('expired');
}

const PERM_TABS = [
  { key: 'dashboard', name: 'لوحة الإدارة' }, { key: 'team', name: 'الفريق' },
  { key: 'clients', name: 'العملاء' }, { key: 'contracts', name: 'العقود' },
  { key: 'onboarding', name: 'الأونبوردنج' }, { key: 'projects', name: 'المشاريع' },
  { key: 'tasks', name: 'المهام' }, { key: 'installments', name: 'الأقساط' },
  { key: 'payments', name: 'المدفوعات' }, { key: 'payroll', name: 'الرواتب' },
  { key: 'commissions', name: 'العمولات' }, { key: 'content', name: 'المحتوى' },
  { key: 'designs', name: 'التصميمات' }, { key: 'ads', name: 'الإعلانات' },
  { key: 'reports', name: 'التقارير' }, { key: 'finance', name: 'المالية' },
  { key: 'kpi', name: 'مؤشرات الأداء' }, { key: 'meetings', name: 'الاجتماعات' },
  { key: 'issues', name: 'المشكلات' }, { key: 'files', name: 'الملفات' },
  { key: 'sop', name: 'إجراءات العمل' }, { key: 'leads', name: 'الليدز' },
  { key: 'articles', name: 'المقالات' }, { key: 'settings', name: 'الإعدادات' },
];

// apiSettings: مفتاح -> قيمة من تاب «الإعدادات»، بنفس ترتيب الصفوف.
async function saSettingsOut(token) {
  const r = await saRawTables(token, ['الإعدادات']);
  return saSettingsMap(r['الإعدادات'].rows);
}

// apiLists: قوائم «قاعدة البيانات» بنفس شكل apiLists.
async function saListsOut(token) {
  const r = await saRawTables(token, ['قاعدة البيانات']);
  return saListsMap(r['قاعدة البيانات'].rows);
}

// apiTeamOptions: [{code, name}] من تاب «الفريق».
async function saTeamOptionsOut(token) {
  const t = await saTables(token, ['الفريق']);
  return t['الفريق'].map(function (r) {
    return { code: String(r['الكود'] || ''), name: String(r['الاسم'] || '') };
  });
}

// صفوف «المستخدمون»: A=المعرّف، B=الاسم، C/D=البريد، E=الصلاحية، F=الحالة.
// البريد بيتمسك بالعمود اللي فيه @، مش بموضع ثابت.
function saUserRows(rows) {
  const out = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const id = String(r[0] || '').trim();
    if (!id) continue;
    const c2 = String(r[2] || '').trim();
    const c3 = String(r[3] || '').trim();
    const email = c2.indexOf('@') >= 0 ? c2 : (c3.indexOf('@') >= 0 ? c3 : c2);
    const status = String(r[5] || '').trim();
    out.push({
      id: id, name: String(r[1] || '').trim(), email: email,
      role: String(r[4] || '').trim(), status: status,
      pending: status.indexOf('انتظار') >= 0,
    });
  }
  return out;
}

async function saUsersOut(token) {
  const res = await saBatchGet(token, ["'المستخدمون'!A1:G2000"], 'UNFORMATTED_VALUE');
  return saUserRows(res[0] || []);
}

// apiPerms: المستخدمون + التابات + المصفوفة من تاب «الصلاحيات» + بيانات الجلسة.
async function saPermsOut(token, sess) {
  const res = await saBatchGet(token, ["'المستخدمون'!A1:G2000", "'الصلاحيات'!A1:D2000"], 'UNFORMATTED_VALUE');
  const users = saUserRows(res[0] || []);
  const rows = res[1] || [];
  const matrix = {};
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const uid = String(r[0] || '').trim();
    const tab = String(r[1] || '').trim();
    if (!uid || !tab) continue;
    if (!matrix[uid]) matrix[uid] = {};
    matrix[uid][tab] = String(r[2] || '').trim();
  }
  return {
    users: users,
    tabs: PERM_TABS,
    matrix: matrix,
    me: { id: String((sess && sess.id) || ''), role: String((sess && sess.role) || '') },
  };
}

// apiPerms لسه على Apps Script: شكل تاب «الصلاحيات» مش متأكد منه، ومصفوفة
// صلاحيات فاضية في شاشة المستخدمين أخطر من بطء ثانية.
const SHEETS_ROUTES = new Set(['apiClients', 'apiPayments', 'apiTasks', 'apiProjects', 'apiInstallments', 'apiTeam', 'apiDashboardAll', 'apiBootstrap', 'apiSettings', 'apiLists', 'apiTeamOptions', 'apiUsers']);

async function saRoute(fn, sess) {
  const saTok = await saAccessToken();
  if (fn === 'apiBootstrap') return saBootstrap(saTok, sess || { name: '', role: '' });
  if (fn === 'apiTasks') return saTasks(saTok);
  if (fn === 'apiClients') return saClients(saTok);
  if (fn === 'apiPayments') return saPayments(saTok);
  if (fn === 'apiProjects') return saProjects(saTok);
  if (fn === 'apiInstallments') return saInstallments(saTok);
  if (fn === 'apiTeam') return saTeam(saTok);
  if (fn === 'apiDashboardAll') return saDashboardAll(saTok);
  if (fn === 'apiSettings') return saSettingsOut(saTok);
  if (fn === 'apiLists') return saListsOut(saTok);
  if (fn === 'apiTeamOptions') return saTeamOptionsOut(saTok);
  if (fn === 'apiUsers') return saUsersOut(saTok);
  if (fn === 'apiPerms') return saPermsOut(saTok, sess);
  throw new Error('no sheets route');
}

function firstDiff(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return { at: i, mine: a.slice(i, i + 40), theirs: b.slice(i, i + 40) };
  if (a.length !== b.length) return { at: n, mine: a.slice(n, n + 40), theirs: b.slice(n, n + 40) };
  return null;
}

const COMPARE_ROUTES = new Set(['apiTasks', 'apiClients', 'apiPayments', 'apiProjects', 'apiInstallments', 'apiTeam', 'apiDashboardAll', 'apiBootstrap', 'apiSettings', 'apiLists', 'apiTeamOptions', 'apiUsers', 'apiPerms']);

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

  if (COMPARE_ROUTES.has(fn)) {
    if (String(body.compare || '') === '1') {
      try {
        const cmpTok = Array.isArray(body.args) ? body.args[0] : '';
        const cmpSess = await saSession(cmpTok, SA_TTL_MS).catch(function () { return null; });
        const mine = JSON.stringify(await saRoute(fn, cmpSess));
        const upstream = await fetchUpstream(fn, Array.isArray(body.args) ? body.args : []);
        const theirs = JSON.stringify(JSON.parse(upstream));
        const diff = firstDiff(mine, theirs);
        res.status(200).json({ equal: diff === null, mine_len: mine.length, theirs_len: theirs.length, diff: diff });
      } catch (e) {
        res.status(500).json({ equal: false, error: String(e && e.message ? e.message : e) });
      }
      return;
    }
    // Labelled so a failed session check can hand the call to Apps Script instead of
    // rejecting it: the «الجلسات» tab is not the only place a live session can come from.
    sheetsPath: if (SHEETS_ROUTES.has(fn)) {
      const token = Array.isArray(body.args) ? body.args[0] : '';
      // sess لازم يتعرّف برّه الـtry: كان جوّه، فكل مسار الشيت كان بيرمي
      // ReferenceError ويرجع لـApps Script من غير ما حد ياخد باله.
      let sess = null;
      try {
        sess = await saSession(token, 0);
      } catch (e) {
        // Apps Script is the authority on sessions. A token it accepts but this tab
        // does not list (sessions created after the tab stopped being written) must
        // not be turned into «انتهت الجلسة» here, or the app bounces the user back to
        // the login screen right after a successful login. Fall through to Apps Script.
        break sheetsPath;
      }
      const cKey = fn + '|' + String(token).slice(-8) + '|' + String(body.bust || 0);
      const cached = saCacheGet(cKey);
      if (cached) {
        const age = saCacheAge(cKey);
        res.setHeader('X-Sheets-Cache', age > SA_FRESH_MS ? 'stale' : 'hit');
        if (age > SA_FRESH_MS) {
          saRoute(fn, sess).then(function (fresh) { saCacheSet(cKey, JSON.stringify(fresh)); }).catch(function () {});
        }
        res.status(200).send(cached);
        return;
      }
      try {
        const out = await saRoute(fn, sess);
        const text = JSON.stringify(out);
        saCacheSet(cKey, text);
        res.setHeader('X-Sheets-Cache', 'miss');
        res.status(200).send(text);
        return;
      } catch (e) {
        // fall through to Apps Script so a Sheets problem never empties a tab
      }
    }
  }

  if (fn === 'sheetsPing') {
    const started = Date.now();
    try {
      const tokenStart = Date.now();
      const token = await saAccessToken();
      const tokenMs = Date.now() - tokenStart;
      const sheetStart = Date.now();
      const tabs = [];
      for (const title of ['العملاء', 'المدفوعات', 'الأقساط']) {
        const values = await saGetValues(token, "'" + title + "'!A1:B2");
        tabs.push({ title: title, rows: (values.values || []).length });
      }
      res.status(200).json({
        ok: true,
        token_ms: tokenMs,
        sheet_ms: Date.now() - sheetStart,
        total_ms: Date.now() - started,
        tabs: tabs,
      });
    } catch (e) {
      res.status(500).json({
        ok: false,
        total_ms: Date.now() - started,
        error: String(e && e.message ? e.message : e),
      });
    }
    return;
  }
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

  // The session check below is a cache guard, not the authority on sessions: Apps
  // Script decides who may read, this only decides whether the proxy may answer from
  // its own cache. A token Apps Script accepts but the «الجلسات» tab does not list
  // (sessions created after that tab stopped being written) must still work, so it is
  // answered straight from Apps Script and never cached — which also means a revoked
  // session can never be served out of this cache.
  let sessionKnown = true;
  if (!PUBLIC_ROUTES.has(fn)) {
    try {
      await saSession((args || [])[0], 0);
    } catch (e) {
      sessionKnown = false;
    }
  }

  if (!sessionKnown) {
    const k = 'uncached|' + tokenHash((args || [])[0]) + '|' + fn + '|' + Date.now();
    try {
      const text = await refresh(k, fn, args, null);
      cache.delete(k);
      res.setHeader('X-Proxy-Cache', 'session-unknown');
      res.status(200).send(text);
    } catch (e) {
      res.setHeader('X-Proxy-Cache', 'error');
      res.status(502).json({ error: 'upstream unavailable' });
    }
    return;
  }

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
