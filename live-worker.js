// Live arrival times for the DePaul commute planner: a Cloudflare Worker.
//
// The planner is a public page, so the API keys live here, as Worker secrets, never in the page.
// Set them in the Cloudflare dashboard: your Worker > Settings > Variables and Secrets > Add, type "Secret":
//   CTA_TRAIN_KEY  - CTA Train Tracker key
//   CTA_BUS_KEY    - CTA Bus Tracker key
//   METRA_KEY      - Metra GTFS-realtime API token (metra.com/developers)
//
// GET /live?t=30233,30236&b=1224,6597&m=GENEVA,CUS
//   t = CTA train platform IDs (up to 6), b = CTA bus stop IDs (up to 10), m = Metra GTFS stop IDs (up to 6)
// Answers {t:{id:[...]}, b:{id:[...]}, m:{id:[...]}, err:{...}} where each CTA arrival is
//   {rt: route, dest: destination, m: minutes away, dly: delayed, sch: schedule-based (not tracked)}
// and each Metra departure is
//   {rt: line (BNSF, UP-N...), tr: train number, dest: last stop ID, m: minutes away,
//    late: minutes late (from Metra, or live time minus the timetable in metra-sched.json; null if neither),
//    x: canceled or skipping this stop}
// Each stop is fetched from CTA at most once every 30 seconds, to stay well inside the daily limits;
// Metra sends one feed for the whole system, fetched at most once every 30 seconds.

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
    const mIds = [...new Set((url.searchParams.get('m') || '').split(',').filter(x => /^[A-Za-z0-9_-]{1,24}$/.test(x)))].slice(0, 6);
    const out = { t: {}, b: {}, m: {}, err: {} };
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

    // Metra: one feed for every station
    const metraJob = mIds.length ? metra(env).then(byStop => {
      for (const id of mIds) out.m[id] = byStop.get(id) || [];
    }).catch(e => { out.err.metra = String(e.message || e); }) : null;

    await Promise.all([...trainJobs, busJob, metraJob]);
    if (mIds.length && schedErr) out.err.metraTimetable = schedErr;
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

// ---------- Metra (GTFS-realtime trip updates, protocol buffers) ----------
const METRA_URL = 'https://gtfspublic.metrarr.com/gtfs/public/tripupdates';
let metraMemo = null;   // {at, byStop}
let metraAuth = 'query'; // Metra's docs differ on how the token is sent: try ?api_token=, then a Bearer header

async function metra(env) {
  const now = Date.now();
  if (metraMemo && now - metraMemo.at < FRESH_MS) return metraMemo.byStop;
  if (!env.METRA_KEY) throw new Error('METRA_KEY is not set');
  try {
    let r;
    for (const how of metraAuth === 'query' ? ['query', 'bearer'] : ['bearer', 'query']) {
      r = how === 'query'
        ? await fetch(`${METRA_URL}?api_token=${encodeURIComponent(env.METRA_KEY)}`)
        : await fetch(METRA_URL, { headers: { Authorization: 'Bearer ' + env.METRA_KEY } });
      if (r.ok) { metraAuth = how; break; }
      if (r.status !== 401 && r.status !== 403) break;
    }
    if (!r.ok) throw new Error('Metra HTTP ' + r.status);
    const sched = await metraSched();
    const byStop = metraParse(new Uint8Array(await r.arrayBuffer()), now, sched);
    metraMemo = { at: now, byStop };
    return byStop;
  } catch (e) {
    if (metraMemo && now - metraMemo.at < 300000) return metraMemo.byStop; // keep using a feed up to 5 minutes old
    throw e;
  }
}

// Metra's live feed has times but no lateness, so the scheduled times come from metra-sched.json,
// built from Metra's timetable by build_live_ids.py and served by the planner's site. Re-read hourly.
const SCHED_URL = 'https://yomerz.github.io/depaul-commute/metra-sched.json?v=2';
let schedMemo = null; // {at, stops, trips, cache}
let schedErr = '';    // why the timetable couldn't be read, reported in the answer's err
async function metraSched() {
  const now = Date.now();
  if (schedMemo && now - schedMemo.at < (schedMemo.trips ? 3600000 : 300000)) return schedMemo;
  try {
    // cache only good copies at Cloudflare, so a missing file is looked for again next time
    const r = await fetch(SCHED_URL, { cf: { cacheTtlByStatus: { '200-299': 3600, '300-599': 0 } } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    schedMemo = { at: now, stops: j.stops, trips: j.trips, cache: new Map() };
    schedErr = '';
  } catch (e) {
    schedErr = 'Metra timetable: ' + String(e.message || e);
    // without it, trains still show, just with no lateness; try again in 5 minutes
    if (!schedMemo || !schedMemo.trips) schedMemo = { at: now, stops: null, trips: null, cache: new Map() };
    else schedMemo.at = now - 3600000 + 300000;
  }
  return schedMemo;
}
// one trip's scheduled minutes after midnight, by stop ID
function schedFor(sched, tripId) {
  if (!sched || !sched.trips) return null;
  let m = sched.cache.get(tripId);
  if (m !== undefined) return m;
  const code = sched.trips[tripId];
  m = null;
  if (code) {
    m = new Map();
    let t = 0;
    for (let i = 0; i < code.length; ) {
      const s = sched.stops[parseInt(code.substr(i, 2), 36)]; i += 2;
      if (i === 2) { t = parseInt(code.substr(i, 3), 36); i += 3; } else { t += parseInt(code.substr(i, 2), 36); i += 2; }
      if (!m.has(s)) m.set(s, t);
    }
  }
  if (sched.cache.size > 3000) sched.cache.clear();
  sched.cache.set(tripId, m);
  return m;
}
// timetable trip IDs with the same line and train number, e.g. UP-N_UN376_V9_A and UP-N_UN376_V9_B
const trainKey = id => id.split('_').slice(0, 2).join('_');
function sameTrain(sched, tripId) {
  if (!sched || !sched.trips) return [];
  if (!sched.byTrain) {
    sched.byTrain = new Map();
    for (const id in sched.trips) { const k = trainKey(id); if (!sched.byTrain.has(k)) sched.byTrain.set(k, []); sched.byTrain.get(k).push(id); }
  }
  return sched.byTrain.get(trainKey(tripId)) || [];
}
// minutes after midnight in Chicago for a Unix time in seconds
const chiFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });
function chiMinutes(sec) {
  const p = Object.fromEntries(chiFmt.formatToParts(new Date(sec * 1000)).map(x => [x.type, x.value]));
  return +p.hour * 60 + +p.minute + +p.second / 60;
}

// Minimal protobuf reader: just the GTFS-realtime fields used here.
function pb(buf, start, end) {
  let p = start, lo = 0;
  const varint = () => {
    let x = 0, mul = 1, b, i = 0; lo = 0;
    do { b = buf[p++]; if (i < 5) lo |= (b & 0x7f) << (7 * i); x += (b & 0x7f) * mul; mul *= 128; i++; } while (b & 0x80 && p < end);
    return x;
  };
  return {
    // calls f(field, wire, value) where value is a number (varint), or [start, end] (length-delimited)
    each(f) {
      while (p < end) {
        const key = varint(), field = Math.floor(key / 8), wire = key & 7;
        if (wire === 0) { const v = varint(); f(field, 0, v, lo | 0); }
        else if (wire === 2) { const n = varint(), s = p; p += n; f(field, 2, [s, p]); }
        else if (wire === 1) p += 8;
        else if (wire === 5) p += 4;
        else throw new Error('Metra feed: bad protobuf');
      }
    },
  };
}
const td = new TextDecoder();
const str = (buf, [s, e]) => td.decode(buf.subarray(s, e));

function metraParse(buf, fetchedAt, sched) {
  let ts = 0;
  const trips = [];
  pb(buf, 0, buf.length).each((f, w, v) => {
    if (f === 1 && w === 2) pb(buf, v[0], v[1]).each((g, w2, x) => { if (g === 3 && w2 === 0) ts = x; }); // header.timestamp
    if (f !== 2 || w !== 2) return;
    pb(buf, v[0], v[1]).each((g, w2, x) => { // entity
      if (g !== 3 || w2 !== 2) return; // trip_update
      const t = { id: '', rt: '', cancel: false, delay: null, stops: [] };
      pb(buf, x[0], x[1]).each((h, w3, y, y32) => {
        if (h === 1 && w3 === 2) pb(buf, y[0], y[1]).each((k, w4, z) => { // trip descriptor
          if (k === 1 && w4 === 2) t.id = str(buf, z);
          else if (k === 5 && w4 === 2) t.rt = str(buf, z);
          else if (k === 4 && w4 === 0 && z === 3) t.cancel = true;
        });
        else if (h === 5 && w3 === 0) t.delay = y32;
        else if (h === 2 && w3 === 2) { // stop_time_update
          const s = { id: '', time: 0, delay: null, skip: false };
          pb(buf, y[0], y[1]).each((k, w4, z) => {
            if (k === 4 && w4 === 2) s.id = str(buf, z);
            else if (k === 5 && w4 === 0 && z === 1) s.skip = true;
            else if ((k === 2 || k === 3) && w4 === 2) pb(buf, z[0], z[1]).each((q, w5, a, a32) => { // arrival / departure: departure wins
              if (q === 2 && w5 === 0 && a && (k === 3 || !s.time)) s.time = a;
              if (q === 1 && w5 === 0 && (k === 3 || s.delay === null)) s.delay = a32;
            });
          });
          if (s.id) t.stops.push(s);
        }
      });
      if (t.stops.length) trips.push(t);
    });
  });
  const nowS = ts || fetchedAt / 1000, byStop = new Map();
  for (const t of trips) {
    const dest = t.stops[t.stops.length - 1].id, tr = (t.id.match(/_[A-Z]*(\d+)_/) || [])[1] || '';
    // the timetable for this trip ID or, if Metra's live IDs differ (another service day or timetable version),
    // every timetable trip of the same line and train number: the closest one is used
    const exact = schedFor(sched, t.id);
    const plans = exact ? [exact] : sameTrain(sched, t.id).map(id => schedFor(sched, id)).filter(Boolean);
    for (const s of t.stops) {
      if (!s.time) continue;
      const m = Math.round((s.time - nowS) / 6) / 10;
      if (m < -2 || m > 180) continue;
      let d = s.delay !== null ? s.delay : t.delay;
      if (d === null && plans.length) { // live time minus timetable time, in seconds (wrapping at midnight)
        const live = chiMinutes(s.time);
        let best = null;
        for (const plan of plans) {
          if (!plan.has(s.id)) continue;
          const diff = ((live - plan.get(s.id)) % 1440 + 2160) % 1440 - 720;
          if (best === null || Math.abs(diff) < Math.abs(best)) best = diff;
        }
        if (best !== null && Math.abs(best) < 240) d = Math.round(best * 60);
      }
      if (!byStop.has(s.id)) byStop.set(s.id, []);
      byStop.get(s.id).push({ rt: t.rt, tr, dest, m, late: d === null ? null : Math.round(d / 6) / 10, x: t.cancel || s.skip });
    }
  }
  return byStop;
}
