// "echo" — the tiny service students deploy during the workshop.
// Zero dependencies: plain Node.js http module.
//
//   GET /            -> who answered (pod, node, IP, version, colour, message)
//   GET /work?ms=150 -> burns CPU for ~ms milliseconds, then answers (drives the HPA)
//   GET /healthz     -> liveness probe
//   GET /readyz      -> readiness probe (can be toggled off with POST /toggle-ready)
//   POST /crash      -> process exits; watch Kubernetes restart the container
//   GET /alloc?mb=50 -> holds ~50 MB of memory for 15 s (go past the memory limit: OOMKilled)
//
// Two roles, chosen with the MODE environment variable:
//   MODE unset   -> "echo" (service A). If QUOTES_URL is set, GET / also calls the quotes
//                   service, sending QUOTES_USERNAME / QUOTES_PASSWORD, and includes its answer.
//   MODE=quotes  -> "quotes" (service B). GET / returns a quote, but only to callers that send
//                   the username and password in QUOTES_USERNAME / QUOTES_PASSWORD.
const http = require('http');
const os = require('os');

const PORT = Number(process.env.PORT || 8080);
const info = {
  pod: process.env.POD_NAME || os.hostname(),
  node: process.env.NODE_NAME || 'unknown',
  podIP: process.env.POD_IP || 'unknown',
  version: process.env.VERSION || 'v1',
  color: process.env.COLOR || '#4f7cff',
  message: process.env.MESSAGE || 'Hello from Kubernetes!',
};
const MODE = process.env.MODE || 'echo';
const QUOTES = { url: process.env.QUOTES_URL, username: process.env.QUOTES_USERNAME, password: process.env.QUOTES_PASSWORD };
const QUOTE_LIST = [
  'Cattle, not pets.',
  'Declare what you want; let the controllers make it so.',
  'Everything fails, all the time. Plan for it.',
  'A pod is mortal. A Deployment is not.',
  'Labels are cheap. Use them.',
  'If it is not in git, it does not exist.',
  'Latency is part of correctness.',
  'Readiness decides traffic; liveness decides restarts.',
  'Requests are for the scheduler; limits are for the kernel.',
  'There is no cloud, just other people’s computers.',
];
const started = Date.now();
let served = 0;
let ready = true;
let shuttingDown = false;

// CPU work runs on a worker thread, one request at a time, in arrival order.
// The main thread only does HTTP, so health probes are answered instantly even when the
// pod is overloaded. (If the CPU work ran on the main thread, an overloaded pod would
// fail its liveness probe and be restarted mid-overload: a real production failure mode,
// but not the lesson of the SLO steps.)
//
// Each job burns `ms` milliseconds of *CPU time*, not wall-clock time. Under a CPU limit
// the kernel throttles the container, so a job takes longer, the queue grows, and an
// overloaded pod really does get slower. That is what makes autoscaling visible.
const { Worker } = require('worker_threads');
const WORKER_CODE = `
  const { parentPort } = require('worker_threads');
  const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };
  parentPort.on('message', ({ id, ms }) => {
    const end = cpu() + ms;
    let x = 0;
    while (cpu() < end) for (let i = 0; i < 2000; i++) x += Math.sqrt(i);
    parentPort.postMessage({ id, x });
  });`;
const worker = new Worker(WORKER_CODE, { eval: true });
const pending = new Map();
let jobId = 0;
worker.on('message', ({ id }) => { pending.get(id)?.(); pending.delete(id); });
worker.on('error', (e) => { console.error('worker failed', e); process.exit(1); });
function burn(ms) {
  return new Promise((resolve) => {
    const id = ++jobId;
    pending.set(id, resolve);
    worker.postMessage({ id, ms });
  });
}
const queued = () => pending.size;

// Memory: hold `mb` megabytes for a while. Pages are written, not just reserved, so they
// really count against the container's memory limit. Past the limit the kernel kills the
// process (OOMKilled) and the kubelet restarts the container.
const hoard = new Set();
function alloc(mb, holdSec) {
  const chunks = [];
  for (let i = 0; i < mb; i++) chunks.push(Buffer.allocUnsafe(1024 * 1024).fill(i % 251 + 1));
  hoard.add(chunks);
  setTimeout(() => hoard.delete(chunks), holdSec * 1000);
}
const rssMb = () => Math.round(process.memoryUsage.rss() / 1048576);

// Service A -> service B. A fresh connection per call, so kube-proxy spreads the calls
// over all quotes pods (with keep-alive each echo pod would stick to one of them).
function callQuotes() {
  return new Promise((resolve) => {
    const auth = 'Basic ' + Buffer.from(`${QUOTES.username || ''}:${QUOTES.password || ''}`).toString('base64');
    const req = http.get(QUOTES.url, { agent: false, timeout: 3000, headers: { authorization: auth } }, (r) => {
      let text = '';
      r.on('data', (c) => (text += c));
      r.on('end', () => {
        let body;
        try { body = JSON.parse(text); } catch { body = { error: text }; }
        resolve({ status: r.statusCode, body });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out after 3 s')));
    req.on('error', (e) => resolve({ status: 0, error: e.code === 'ENOTFOUND' ? `no such host (${e.hostname}): is there a Service with that name?` : e.message }));
  });
}
function checkAuth(req) {
  const [scheme, b64] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Basic' || !b64) return 'no username or password sent';
  const raw = Buffer.from(b64, 'base64').toString();
  const i = raw.indexOf(':');
  const user = raw.slice(0, i), pass = raw.slice(i + 1);
  if (!QUOTES.username || !QUOTES.password) return 'quotes has no credentials configured';
  if (user !== QUOTES.username) return `unknown user "${user}"`;
  if (pass !== QUOTES.password) return `wrong password for user "${user}"`;
  return null;
}

function send(res, code, body) {
  const json = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json',
    'x-served-by': info.pod,
  });
  res.end(json);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const t0 = Date.now();
  switch (url.pathname) {
    case '/healthz':
      return send(res, 200, { ok: true });
    case '/readyz':
      return ready && !shuttingDown ? send(res, 200, { ready: true }) : send(res, 503, { ready: false });
    case '/toggle-ready':
      ready = !ready;
      return send(res, 200, { ...info, ready });
    case '/crash':
      send(res, 200, { ...info, crashing: true });
      return setTimeout(() => process.exit(1), 100);
    case '/alloc': {
      const mb = Math.max(1, Math.min(Number(url.searchParams.get('mb') || 50), 2048));
      const hold = Math.max(1, Math.min(Number(url.searchParams.get('hold') || 15), 120));
      alloc(mb, hold);
      return send(res, 200, { ...info, allocatedMb: mb, heldForSec: hold, rssMb: rssMb() });
    }
    case '/work': {
      const ms = Math.min(Number(url.searchParams.get('ms') || 100), 5000);
      return burn(ms).then(() => {
        served++;
        send(res, 200, { ...info, served, workMs: ms, tookMs: Date.now() - t0, queued: queued() });
      });
    }
    default: {
      const base = () => ({ ...info, served, uptimeSec: Math.round((Date.now() - started) / 1000), time: new Date().toISOString() });
      if (MODE === 'quotes') {
        const denied = checkAuth(req);
        if (denied) {
          console.log(`401 ${denied}`);
          return send(res, 401, { pod: info.pod, error: `401 Unauthorized: ${denied}` });
        }
        served++;
        return send(res, 200, { ...base(), quote: QUOTE_LIST[Math.floor(Math.random() * QUOTE_LIST.length)] });
      }
      served++;
      if (!QUOTES.url) return send(res, 200, base());
      return callQuotes().then((q) => {
        if (q.status === 200) return send(res, 200, { ...base(), quote: { text: q.body.quote, from: q.body.pod } });
        const why = q.status ? `quotes answered ${q.body?.error || q.status}` : `cannot reach ${QUOTES.url}: ${q.error}`;
        console.log(`502 ${why}`);
        return send(res, 502, { ...info, error: why, calledAs: QUOTES.username || '(no username)', upstream: QUOTES.url, upstreamPod: q.body?.pod });
      });
    }
  }
});

server.listen(PORT, () => console.log(`${MODE} ${info.version} listening on :${PORT} as ${info.pod} on ${info.node}${QUOTES.url ? ` (calls ${QUOTES.url} as ${QUOTES.username})` : ''}`));

// Graceful shutdown: fail readiness first so the Service stops sending traffic,
// then finish in-flight requests. This is what Kubernetes expects on SIGTERM.
process.on('SIGTERM', () => {
  console.log('SIGTERM received, draining...');
  shuttingDown = true;
  setTimeout(() => server.close(() => process.exit(0)), 2000);
});
