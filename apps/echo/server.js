// "echo" — the tiny service students deploy during the workshop.
// Zero dependencies: plain Node.js http module.
//
//   GET /            -> who answered (pod, node, IP, version, colour, message)
//   GET /work?ms=150 -> burns CPU for ~ms milliseconds, then answers (drives the HPA)
//   GET /healthz     -> liveness probe
//   GET /readyz      -> readiness probe (can be toggled off with POST /toggle-ready)
//   POST /crash      -> process exits; watch Kubernetes restart the container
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
const started = Date.now();
let served = 0;
let ready = true;
let shuttingDown = false;

// Burn `ms` milliseconds of *CPU time* (not wall-clock time). Under a CPU limit the
// kernel throttles the container, so the same work takes longer, and an overloaded
// pod really does get slower. That is what makes the autoscaling demo visible.
function burn(ms) {
  const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };
  const end = cpu() + ms;
  let x = 0;
  while (cpu() < end) for (let i = 0; i < 2000; i++) x += Math.sqrt(i);
  return x;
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
    case '/work': {
      const ms = Math.min(Number(url.searchParams.get('ms') || 100), 5000);
      burn(ms);
      served++;
      return send(res, 200, { ...info, served, workMs: ms, tookMs: Date.now() - t0 });
    }
    default:
      served++;
      return send(res, 200, {
        ...info,
        served,
        uptimeSec: Math.round((Date.now() - started) / 1000),
        time: new Date().toISOString(),
      });
  }
});

server.listen(PORT, () => console.log(`echo ${info.version} listening on :${PORT} as ${info.pod} on ${info.node}`));

// Graceful shutdown: fail readiness first so the Service stops sending traffic,
// then finish in-flight requests. This is what Kubernetes expects on SIGTERM.
process.on('SIGTERM', () => {
  console.log('SIGTERM received, draining...');
  shuttingDown = true;
  setTimeout(() => server.close(() => process.exit(0)), 2000);
});
