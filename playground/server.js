// K8s Playground — a local web UI on top of the Kubernetes API.
//   npm start        -> uses your kubeconfig (or in-cluster ServiceAccount when run as a pod)
//   npm run mock     -> simulated cluster, no Docker needed
const http = require('http');
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const PORT = Number(process.env.PORT || 3000);
const MOCK = process.env.MOCK === '1' || process.argv.includes('--mock');
const PUBLIC = path.join(__dirname, 'public');
const MANIFESTS = [path.join(__dirname, 'manifests'), path.join(__dirname, '..', 'manifests')].find((d) => fs.existsSync(d));

let backend;
if (MOCK) {
  backend = new (require('./backend-mock').MockBackend)();
} else {
  try {
    backend = new (require('./backend-real').RealBackend)();
  } catch (e) {
    console.error(`\n  Could not load a Kubernetes config: ${e.message}`);
    console.error('  Start your cluster first, or run `npm run mock` for the simulator.\n');
    process.exit(1);
  }
}

// ---------------- traffic generator ----------------
const recentHits = []; // {t, pod, ok}
function recordHit(r) {
  recentHits.push({ t: Date.now(), pod: r.pod, ok: r.ok });
  // echo -> quotes: light up the quotes pod that echo called, too
  if (r.upstream) recentHits.push({ t: Date.now(), pod: r.upstream, ok: r.ok });
  while (recentHits.length && recentHits[0].t < Date.now() - 4000) recentHits.shift();
}

let job = null;
const stageRps = (stages, t) => {
  const s = stages.find((x) => t >= x.from && t < x.to) || stages[stages.length - 1];
  const f = Math.min(1, Math.max(0, (t - s.from) / (s.to - s.from)));
  return s.rps0 + (s.rps1 - s.rps0) * f;
};
function startLoad(opts) {
  if (job?.running) job.running = false;
  const j = {
    id: Date.now(),
    opts,
    running: true,
    started: Date.now(),
    sent: 0,
    done: 0,
    errors: 0,
    perPod: {},
    latencies: [],
    timeline: [], // per-second buckets
    inflight: new Map(), // request id -> start time (requests still waiting for an answer)
    lastError: null,
  };
  let seq = 0;
  job = j;
  const total = opts.total || Infinity;
  const until = opts.durationSec ? Date.now() + opts.durationSec * 1000 : Infinity;
  const bucket = () => {
    const sec = Math.floor((Date.now() - j.started) / 1000);
    while (j.timeline.length <= sec) j.timeline.push({ t: j.timeline.length, ok: 0, err: 0, sumMs: 0, lat: [], n: 0 });
    return j.timeline[sec];
  };
  // Optional fixed arrival rate ("open loop"): requests are spaced 1000/rps ms apart,
  // and `concurrency` only caps how many may be in flight at once. `stages` makes the
  // rate change over time (the challenge's load shape).
  const rpsNow = () => (opts.stages ? stageRps(opts.stages, (Date.now() - j.started) / 1000) : opts.rps);
  let nextAt = Date.now();
  const worker = async (w) => {
    while (j.running && j.sent < total && Date.now() < until) {
      let due = Date.now();
      const rps = rpsNow();
      if (rps > 0) {
        due = nextAt;
        nextAt = Math.max(nextAt + 1000 / rps, Date.now() - 1000);
        if (due > Date.now()) await new Promise((r) => setTimeout(r, due - Date.now()));
        if (!j.running || Date.now() >= until) break;
      }
      j.sent++;
      const id = ++seq;
      j.inflight.set(id, opts.fromSchedule ? due : Date.now());
      const r = await backend.callService({ ...opts, worker: `${j.id}-${w}` });
      // measured from when the request was due, not when it went out: if the generator
      // itself falls behind, that delay is the service's fault and must count
      if (opts.fromSchedule) r.ms = Math.max(r.ms, Date.now() - due);
      j.inflight.delete(id);
      j.done++;
      recordHit(r);
      const b = bucket();
      if (r.ok) {
        j.perPod[r.pod] = (j.perPod[r.pod] || 0) + 1;
        if (j.latencies.length < 50000) j.latencies.push(r.ms);
        b.ok++;
        b.sumMs += r.ms;
        // keep a fixed-size random sample of each second's latencies, for percentiles
        b.n++;
        if (b.lat.length < 400) b.lat.push(r.ms);
        else { const k = Math.floor(Math.random() * b.n); if (k < 400) b.lat[k] = r.ms; }
      } else {
        j.errors++;
        b.err++;
        j.lastError = r.error || `HTTP ${r.status}`;
      }
    }
  };
  Promise.all(Array.from({ length: Math.min(opts.concurrency || 10, 200) }, (_, i) => worker(i))).then(() => {
    j.running = false;
    j.finished = Date.now();
  });
  return j;
}

function jobView(j) {
  if (!j) return null;
  const lat = [...j.latencies].sort((a, b) => a - b);
  const pct = (p) => (lat.length ? Math.round(lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))]) : null);
  const elapsed = ((j.finished || Date.now()) - j.started) / 1000;
  return {
    id: j.id, opts: j.opts, running: j.running, sent: j.sent, done: j.done, errors: j.errors, perPod: j.perPod,
    p50: pct(50), p95: pct(95), p99: pct(99), elapsed, rps: elapsed > 0 ? Math.round(j.done / elapsed) : 0,
    lastError: j.lastError,
    timeline: j.timeline.slice(-120).map((b) => ({ t: b.t, ok: b.ok, err: b.err, avgMs: b.ok ? Math.round(b.sumMs / b.ok) : null })),
  };
}

// ---------------- the final challenge ----------------
const challenge = new (require('./challenge').Challenge)({ backend, startLoad, currentJob: () => job, stageRps });

// ---------------- SLO ----------------
// The SLO lives in the cluster as a ConfigMap (manifests/07-slo.yaml).
function sloConfig(configmaps) {
  const cm = (configmaps || []).find((c) => c.data && c.data.latencyThresholdMs);
  if (!cm) return null;
  const num = (k, d) => (Number.isFinite(Number(cm.data[k])) && cm.data[k] !== '' ? Number(cm.data[k]) : d);
  return {
    name: cm.name,
    service: cm.data.service || 'echo',
    percentile: num('latencyPercentile', 95),
    thresholdMs: num('latencyThresholdMs', 500),
    maxErrorPct: num('maxErrorRatePercent', 1),
    windowSec: Math.max(5, num('windowSeconds', 30)),
  };
}

const percentile = (arr, p) => {
  if (!arr.length) return null;
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))];
};

// Judge the load test against the SLO over a rolling window.
// Requests still waiting for an answer count too: an overloaded pod that answers
// nothing must show up as a violation, not as "no data".
function evaluateSlo(cfg, j) {
  if (!j) return { cfg, status: 'idle' };
  if (j.opts.service !== cfg.service) return { cfg, status: 'other-service' };
  const now = j.finished || Date.now();
  const lastSec = Math.floor((now - j.started) / 1000) - 1; // last completed second
  const W = cfg.windowSec;
  const win = (end, withInflight) => {
    const sample = [];
    let ok = 0, err = 0;
    for (let t = Math.max(0, end - W + 1); t <= end; t++) {
      const b = j.timeline[t];
      if (!b) continue;
      ok += b.ok; err += b.err;
      sample.push(...b.lat);
    }
    let waiting = 0;
    if (withInflight) {
      for (const st of j.inflight.values()) {
        const age = now - st;
        if (age > cfg.thresholdMs) { sample.push(age); waiting++; }
      }
    }
    const total = ok + err + waiting;
    if (total < 10) return null;
    const p = percentile(sample, cfg.percentile);
    const errPct = (err / Math.max(1, ok + err)) * 100;
    return { end, p: p == null ? null : Math.round(p), errPct: Math.round(errPct * 10) / 10, total, waiting, met: p != null && p <= cfg.thresholdMs && errPct <= cfg.maxErrorPct };
  };
  const history = [];
  for (let end = Math.max(0, lastSec - 180); end <= lastSec; end++) {
    if (end % 2 && end !== lastSec) continue; // one point every 2 s keeps it cheap
    const v = win(end, false);
    if (v) history.push({ t: end, p: v.p, errPct: v.errPct, met: v.met });
  }
  const current = win(lastSec, j.running);
  return {
    cfg,
    status: !current ? 'collecting' : current.met ? 'met' : 'violated',
    current,
    history,
    running: j.running,
    elapsed: Math.round((now - j.started) / 1000),
    // over the whole run: how much of the time was the SLO met?
    metPct: history.length ? Math.round((history.filter((h) => h.met).length / history.length) * 100) : null,
  };
}

// ---------------- http plumbing ----------------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png' };

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (c) => (s += c));
    req.on('end', () => {
      try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); }
    });
  });
}

function parseDocs(text) {
  return yaml.loadAll(text).filter((d) => d && typeof d === 'object');
}

// Render a live object as YAML, tagging every line with who wrote it:
//   you    - the field is in the YAML you applied
//   server - the API server or a controller filled it in (defaults, uid, ...)
//   status - the status block, which reports what actually exists
function annotatedYaml(live, mine) {
  const lines = [];
  const has = (path) => {
    let cur = mine;
    for (const k of path) {
      if (cur == null || typeof cur !== 'object' || !(k in cur)) return false;
      cur = cur[k];
    }
    return true;
  };
  const tag = (path) => (path[0] === 'status' ? 'status' : has(path) ? 'you' : 'server');
  const scalar = (v) => {
    if (typeof v === 'string' && v.includes('\n')) return JSON.stringify(v);
    return yaml.dump(v, { lineWidth: -1, flowLevel: 0 }).trimEnd();
  };
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const entries = (obj, path, ind, firstPrefix) =>
    Object.entries(obj).forEach(([k, v], i) => emit(k, v, path.concat(k), ind, i === 0 ? firstPrefix : ind));
  function emit(key, val, path, ind, prefix) {
    const t = tag(path);
    if (isObj(val)) {
      if (!Object.keys(val).length) return lines.push({ t: `${prefix}${key}: {}`, tag: t });
      lines.push({ t: `${prefix}${key}:`, tag: t });
      return entries(val, path, ind + '  ', ind + '  ');
    }
    if (Array.isArray(val)) {
      if (!val.length) return lines.push({ t: `${prefix}${key}: []`, tag: t });
      lines.push({ t: `${prefix}${key}:`, tag: t });
      return val.forEach((item, i) => {
        if (isObj(item) && Object.keys(item).length) entries(item, path.concat(i), ind + '  ', ind + '- ');
        else lines.push({ t: `${ind}- ${scalar(item)}`, tag: tag(path.concat(i)) });
      });
    }
    lines.push({ t: `${prefix}${key}: ${scalar(val)}`, tag: t });
  }
  // put the familiar top-level keys first, in kubectl's order
  const order = ['apiVersion', 'kind', 'metadata', 'spec', 'data', 'status'];
  const keys = [...order.filter((k) => k in live), ...Object.keys(live).filter((k) => !order.includes(k))];
  keys.forEach((k) => emit(k, live[k], [k], '', ''));
  return lines;
}

function templates() {
  if (!MANIFESTS) return [];
  const walk = (dir, prefix = '') =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(dir, e.name), `${prefix}${e.name}/`) : e.name.endsWith('.yaml') ? [{ name: prefix + e.name, file: path.join(dir, e.name) }] : [],
    );
  return walk(MANIFESTS).map((t) => ({ name: t.name, yaml: fs.readFileSync(t.file, 'utf8') }));
}

// Namespaces the Reset button must never delete.
const PROTECTED_NS = new Set(['default', 'kube-system', 'kube-public', 'kube-node-lease', 'local-path-storage', 'playground']);

const routes = {
  'GET /api/info': async () => backend.info(),
  'GET /api/state': async (req, url) => {
    const st = await backend.state(url.searchParams.get('ns') || 'workshop');
    const cfg = sloConfig(st.configmaps);
    return { ...st, load: jobView(job), hits: hitsView(), slo: cfg ? evaluateSlo(cfg, job) : null, challenge: challenge.view() };
  },
  'GET /api/templates': async () => templates(),
  'POST /api/apply': async (req, url, body) => backend.apply(parseDocs(body.yaml), body.ns || 'workshop'),
  'POST /api/live': async (req, url, body) => {
    const mine = parseDocs(body.yaml);
    const res = await backend.live(parseDocs(body.yaml), body.ns || 'workshop');
    return res.map((r, i) => {
      if (!r.found) return r;
      const o = r.obj;
      delete o.metadata?.managedFields;
      if (o.metadata?.annotations) {
        delete o.metadata.annotations['kubectl.kubernetes.io/last-applied-configuration'];
        if (!Object.keys(o.metadata.annotations).length) delete o.metadata.annotations;
      }
      return { ref: r.ref, found: true, lines: annotatedYaml(o, mine[i] || {}) };
    });
  },
  'POST /api/delete': async (req, url, body) => backend.remove(parseDocs(body.yaml), body.ns || 'workshop'),
  'POST /api/scale': async (req, url, b) => (await backend.scale(b.ns, b.name, Number(b.replicas)), { ok: true }),
  'POST /api/restart': async (req, url, b) => (await backend.restart(b.ns, b.name), { ok: true }),
  'POST /api/pod/delete': async (req, url, b) => (await backend.deletePod(b.ns, b.name), { ok: true }),
  'GET /api/logs': async (req, url) => ({ text: await backend.logs(url.searchParams.get('ns'), url.searchParams.get('pod')) }),
  'POST /api/request': async (req, url, b) => {
    const r = await backend.callService(b);
    recordHit(r);
    return r;
  },
  'POST /api/reset': async (req, url, b) => {
    const ns = b.ns || 'workshop';
    if (PROTECTED_NS.has(ns)) {
      const e = new Error(`Refusing to delete the system namespace "${ns}"`);
      e.status = 400;
      throw e;
    }
    challenge.reset(ns);
    if (job) job.running = false;
    job = null;
    recentHits.length = 0;
    return { ns, ...(await backend.reset(ns)) };
  },
  'POST /api/load': async (req, url, b) => jobView(startLoad(b)),
  'POST /api/challenge/start': async (req, url, b) => challenge.start(b.ns || 'workshop'),
  'POST /api/challenge/stop': async () => challenge.stop(),
  'POST /api/load/stop': async () => {
    if (job) job.running = false;
    return jobView(job);
  },
};

function hitsView() {
  const out = {};
  const now = Date.now();
  for (const h of recentHits) if (h.pod && now - h.t < 1500) out[h.pod] = (out[h.pod] || 0) + 1;
  return out;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const handler = routes[`${req.method} ${url.pathname}`];
  if (handler) {
    try {
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      return json(res, 200, await handler(req, url, body));
    } catch (e) {
      return json(res, e.status || 500, { error: e.message });
    }
  }
  if (url.pathname === '/healthz') return json(res, 200, { ok: true });
  let file = path.normalize(path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC, 'index.html');
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

server.listen(PORT, () => {
  const i = backend.info();
  console.log(`\n  ⎈  K8s Playground  →  http://localhost:${PORT}`);
  console.log(`     cluster: ${i.context}  (${i.mode})\n`);
});
