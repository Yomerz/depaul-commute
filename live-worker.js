// Live arrival times for the DePaul commute planner: a Cloudflare Worker.
//
// The planner is a public page, so the API keys live here, as Worker secrets, never in the page.
// Set them in the Cloudflare dashboard: your Worker > Settings > Variables and Secrets > Add, type "Secret":
//   CTA_TRAIN_KEY  - CTA Train Tracker key
//   CTA_BUS_KEY    - CTA Bus Tracker key
//   (METRA_KEY     - added later)
//
// GET /live?t=30233,30236&b=1224,6597
//   t = CTA train platform IDs (up to 6), b = CTA bus stop IDs (up to 10)
// Answers {t:{id:[...]}, b:{id:[...]}, err:{...}} where each arrival is
//   {rt: route, dest: destination, m: minutes away, dly: delayed, sch: schedule-based (not tracked)}
// Each stop is fetched from CTA at most once every 30 seconds, to stay well inside the daily limits.

const ORIGINS = ['https://yomerz.github.io', 'http://localhost:8765'];
const FRESH_MS = 30000;
const memo = new Map(); // 'tID' / 'bID' -> {at, data}
// Abuse guard: the page asks about twice a minute, so more than 30 a minute from one address is a script, not a rider.
// (Counted per Cloudflare server, so it slows abuse rather than stopping it outright; the CTA daily limits are the backstop.)
const PER_MIN = 30;
const seen = new Map(); // visitor IP -> {n, t}

export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ORIGINS.includes(origin) ? origin : ORIGINS[0],
      'Vary': 'Origin',
      'Cache-Control': 'no-store',
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: { ...cors, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' } });
    const url = new URL(req.url);
    if (url.pathname !== '/live') return new Response('DePaul commute planner: live times relay. Ask /live?t=...&b=...', { headers: cors });
    if (origin && !ORIGINS.includes(origin)) return new Response('Not allowed', { status: 403 });
    if (req.method !== 'GET') return new Response('Not allowed', { status: 405, headers: cors });
    const ip = req.headers.get('CF-Connecting-IP') || '';
    const w = seen.get(ip), t = Date.now();
    if (!w || t - w.t > 60000) seen.set(ip, { n: 1, t });
    else if (++w.n > PER_MIN) return new Response('Too many requests', { status: 429, headers: { ...cors, 'Retry-After': '60' } });
    if (seen.size > 5000) seen.clear();

    const list = (k, max) => [...new Set((url.searchParams.get(k) || '').split(',').filter(x => /^\d{1,6}$/.test(x)))].slice(0, max);
    const tIds = list('t', 6), bIds = list('b', 10);
    const out = { t: {}, b: {}, err: {} };
    const now = Date.now();

    // trains: one request per platform
    const trainJobs = tIds.map(async id => {
      const hit = memo.get('t' + id);
      if (hit && now - hit.at < FRESH_MS) { out.t[id] = hit.data; return; }
      try { const data = await train(env, id); memo.set('t' + id, { at: now, data }); out.t[id] = data; }
      catch (e) { out.err.train = String(e.message || e); if (hit) out.t[id] = hit.data; }
    });
    // buses: one request for all the stops not fetched in the last 30 seconds
    const need = [];
    for (const id of bIds) { const hit = memo.get('b' + id); if (hit && now - hit.at < FRESH_MS) out.b[id] = hit.data; else need.push(id); }
    const busJob = need.length ? bus(env, need).then(res => {
      for (const id of need) { memo.set('b' + id, { at: now, data: res[id] }); out.b[id] = res[id]; }
    }).catch(e => { out.err.bus = String(e.message || e); for (const id of need) { const hit = memo.get('b' + id); if (hit) out.b[id] = hit.data; } }) : null;

    await Promise.all([...trainJobs, busJob]);
    if (memo.size > 2000) memo.clear();
    if (!Object.keys(out.err).length) delete out.err;
    return Response.json(out, { headers: cors });
  },
};

// CTA times are Chicago local time with no time zone; only differences are used, so read them all as UTC.
const local = s => Date.parse(s + 'Z');
// Bus Tracker style: "20261214 08:42" or "20261214 08:42:10"
const bt = s => Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9)}${s.length <= 14 ? ':00' : ''}Z`);

async function train(env, id) {
  if (!env.CTA_TRAIN_KEY) throw new Error('CTA_TRAIN_KEY is not set');
  const r = await fetch(`https://lapi.transitchicago.com/api/1.0/ttarrivals.aspx?key=${encodeURIComponent(env.CTA_TRAIN_KEY)}&stpid=${id}&max=6&outputType=JSON`);
  if (!r.ok) throw new Error('Train Tracker HTTP ' + r.status);
  const c = (await r.json()).ctatt;
  if (!c) throw new Error('Train Tracker: unexpected reply');
  if (c.errCd && c.errCd !== '0') throw new Error('Train Tracker: ' + (c.errNm || c.errCd));
  const t0 = local(c.tmst);
  return (c.eta || []).map(e => ({
    rt: e.rt, dest: e.destNm,
    m: Math.round((local(e.arrT) - t0) / 6000) / 10,
    dly: e.isDly === '1', sch: e.isSch === '1',
  }));
}

async function bus(env, ids) {
  if (!env.CTA_BUS_KEY) throw new Error('CTA_BUS_KEY is not set');
  const out = {}; ids.forEach(id => (out[id] = []));
  let j;
  for (const v of ['v2', 'v3']) { // v2 first; v3 if CTA has retired v2
    const r = await fetch(`https://www.ctabustracker.com/bustime/api/${v}/getpredictions?key=${encodeURIComponent(env.CTA_BUS_KEY)}&stpid=${ids.join(',')}&top=30&format=json`);
    if (!r.ok) { if (v === 'v3') throw new Error('Bus Tracker HTTP ' + r.status); continue; }
    j = (await r.json())['bustime-response'] || {};
    const fatal = (j.error || []).find(e => !e.stpid && !/no service|no arrival|no data found/i.test(e.msg || ''));
    if (fatal && /access path|version/i.test(fatal.msg || '') && v === 'v2') continue;
    if (fatal) throw new Error('Bus Tracker: ' + fatal.msg);
    break;
  }
  for (const p of (j && j.prd) || []) {
    if (!out[p.stpid]) continue;
    out[p.stpid].push({ rt: p.rt, dest: p.des, m: Math.round((bt(p.prdtm) - bt(p.tmstmp)) / 6000) / 10, dly: !!p.dly, sch: false });
  }
  return out;
}
