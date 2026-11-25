// The final challenge: meet an SLO under a fixed load, as cheaply as possible.
//
// Results have to be comparable between laptops, so:
//  - the load is the same for everyone: a fixed shape of requests to /work?ms=50, and each
//    request burns 50 ms of *CPU time* (not wall time). How many requests a pod can serve
//    depends on its CPU limit, not on how fast the laptop is.
//  - the cost is computed from what you *reserve*, never from what was measured: every pod
//    behind the Service is billed at max(request, limit) for every second it exists on a
//    node, like a cloud bills reserved capacity. Same config -> same price, on any machine.
//  - reserved CPU is capped (2 vCPU at any moment), which every 4-CPU Docker VM can give
//    without contention. Going over the cap makes the run invalid.
// What still varies a little between machines is timing (pod start-up, metrics lag), so
// treat differences of a few percent as a tie.

const SPEC = {
  service: 'echo',
  port: 80,
  path: '/work?ms=50',
  durationSec: 240,
  // requests per second over time: quiet, a 2-minute ramp, a peak, quiet again.
  // The ramp is slow enough for an HPA that starts scaling early, too fast for one that waits.
  stages: [
    { from: 0, to: 30, rps0: 4, rps1: 4 },
    { from: 30, to: 150, rps0: 4, rps1: 30 },
    { from: 150, to: 200, rps0: 30, rps1: 30 },
    { from: 200, to: 240, rps0: 4, rps1: 4 },
  ],
  slo: { percentile: 95, thresholdMs: 500, maxErrorPct: 1 },
  // roughly what managed Kubernetes charges for reserved capacity
  price: { vcpuHour: 0.04, gibHour: 0.005 },
  hoursPerMonth: 730,
  // a container without a limit could use a whole node, so it's billed like one
  noLimit: { cpuM: 2000, memMi: 4096 },
  capCpuM: 2000,
};

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : null);
const matches = (sel, labels) => Object.keys(sel || {}).length > 0 && Object.entries(sel).every(([k, v]) => labels[k] === v);
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

function billOf(p) {
  return {
    cpuM: Math.max(p.cpuReqM || 0, p.cpuLimM || SPEC.noLimit.cpuM),
    memMi: Math.max(p.memReqMi || 0, p.memLimMi || SPEC.noLimit.memMi),
  };
}
const hourly = (cpuM, memMi) => (cpuM / 1000) * SPEC.price.vcpuHour + (memMi / 1024) * SPEC.price.gibHour;

// What the student chose: used to show the config next to the result, and to notice
// edits during the run (changing the setup halfway is not allowed; the HPA scaling is).
function configOf(st) {
  const d = st.deployments.find((x) => x.name === SPEC.service);
  const hpa = st.hpas.find((h) => h.targetName === SPEC.service);
  return {
    replicas: hpa ? null : d?.replicas ?? null,
    res: d?.res || null,
    hpa: hpa ? { min: hpa.min, max: hpa.max, cpuTarget: hpa.cpuTarget } : null,
  };
}

class Challenge {
  constructor({ backend, startLoad, currentJob, stageRps }) {
    Object.assign(this, { backend, startLoad, currentJob, stageRps });
    this.run = null;
    this.results = [];
  }

  async start(ns) {
    if (this.run?.running) throw Object.assign(new Error('A challenge run is already in progress'), { status: 409 });
    const st = await this.backend.state(ns);
    if (!st.services.some((s) => s.name === SPEC.service)) throw Object.assign(new Error(`Service "${SPEC.service}" not found in ${ns}`), { status: 400 });
    const job = this.startLoad({
      ns, service: SPEC.service, port: SPEC.port, path: SPEC.path,
      durationSec: SPEC.durationSec, stages: SPEC.stages, concurrency: 300, fromSchedule: true, keepAlive: false,
    });
    this.run = {
      id: job.id, ns, job, running: true, started: Date.now(), lastAt: Date.now(),
      cost: 0, samples: [], peakCpuM: 0, peakPods: 0, podSeconds: 0,
      capExceeded: false, edited: false, config: configOf(st),
    };
    this.tick();
    this.timer = setInterval(() => this.tick(), 1000);
    return this.view();
  }

  stop() {
    if (!this.run?.running) return this.view();
    this.run.job.running = false;
    this.run.stopped = true;
    return this.view();
  }

  // Reset lab: forget this namespace's runs
  reset(ns) {
    this.stop();
    if (this.run?.ns === ns) { clearInterval(this.timer); this.run = null; }
    this.results = this.results.filter((r) => r.ns !== ns);
  }

  async tick() {
    const run = this.run;
    if (!run || !run.running || this.busy) return;
    this.busy = true;
    try {
      const st = await this.backend.state(run.ns);
      const now = Date.now();
      const svc = st.services.find((s) => s.name === SPEC.service);
      // billed: every pod the Service selects that is placed on a node, until it is gone
      const pods = st.pods.filter((p) => p.node && svc && matches(svc.selector, p.labels));
      const cpuM = pods.reduce((a, p) => a + billOf(p).cpuM, 0);
      const memMi = pods.reduce((a, p) => a + billOf(p).memMi, 0);
      const rate = hourly(cpuM, memMi);
      const dt = Math.min(3000, now - run.lastAt) / 1000;
      run.lastAt = now;
      run.cost += (rate / 3600) * dt;
      run.podSeconds += pods.length * dt;
      run.peakCpuM = Math.max(run.peakCpuM, cpuM);
      run.peakPods = Math.max(run.peakPods, pods.length);
      if (cpuM > SPEC.capCpuM) run.capExceeded = true;
      if (JSON.stringify(configOf(st)) !== JSON.stringify(run.config)) run.edited = true;
      const t = (now - run.started) / 1000;
      run.samples.push({ t: round(t, 1), cpuM, memMi, pods: pods.length, ready: pods.filter((p) => p.ready).length, rps: round(this.stageRps(SPEC.stages, Math.min(t, SPEC.durationSec)), 1) });

      const replaced = this.currentJob() !== run.job;
      if (!run.job.running || replaced) {
        if (replaced) { run.job.running = false; run.replaced = true; }
        if (run.job.finished || replaced) this.finish();
      }
    } catch (e) {
      run.lastError = e.message;
    } finally {
      this.busy = false;
    }
  }

  finish() {
    const run = this.run;
    run.running = false;
    clearInterval(this.timer);
    const j = run.job;
    const lat = [...j.latencies].sort((a, b) => a - b);
    const total = j.done;
    const errorPct = total ? (j.errors / total) * 100 : 100;
    const p = pct(lat, SPEC.slo.percentile);
    const elapsed = ((j.finished || Date.now()) - j.started) / 1000;
    const reasons = [];
    if (run.stopped) reasons.push('stopped before the end');
    if (run.replaced) reasons.push('another load test replaced it');
    if (run.capExceeded) reasons.push(`went over the ${SPEC.capCpuM / 1000} vCPU cap (peak ${run.peakCpuM / 1000})`);
    if (run.edited) reasons.push('the setup was changed during the run');
    const sloMet = p != null && p <= SPEC.slo.thresholdMs && errorPct <= SPEC.slo.maxErrorPct;
    const billedSec = (run.lastAt - run.started) / 1000;
    const avgHourly = billedSec > 0 ? (run.cost / billedSec) * 3600 : 0;
    const result = {
      id: run.id, ns: run.ns, at: new Date(run.started).toISOString(),
      verdict: reasons.length ? 'invalid' : sloMet ? 'pass' : 'fail',
      reasons,
      p95: p == null ? null : Math.round(p),
      p50: lat.length ? Math.round(pct(lat, 50)) : null,
      errorPct: round(errorPct, 2),
      requests: total,
      runCost: round(run.cost, 5),
      monthly: round(avgHourly * SPEC.hoursPerMonth, 2),
      peakCpuM: run.peakCpuM,
      peakPods: run.peakPods,
      avgPods: billedSec > 0 ? round(run.podSeconds / billedSec, 1) : 0,
      config: run.config,
      mock: !!this.backend.info().mock,
    };
    run.result = result;
    this.results.unshift(result);
    this.results.length = Math.min(this.results.length, 30);
  }

  view() {
    const run = this.run;
    let live = null;
    if (run) {
      const j = run.job;
      const t = ((run.running ? Date.now() : j.finished || Date.now()) - run.started) / 1000;
      const lat = [...j.latencies].sort((a, b) => a - b);
      const elapsed = Math.max(1, t);
      const last = run.samples[run.samples.length - 1];
      live = {
        id: run.id,
        running: run.running,
        elapsed: Math.min(SPEC.durationSec, Math.round(t)),
        targetRps: round(this.stageRps(SPEC.stages, Math.min(t, SPEC.durationSec)), 1),
        done: j.done,
        errors: j.errors,
        p95: lat.length ? Math.round(pct(lat, SPEC.slo.percentile)) : null,
        cost: round(run.cost, 5),
        monthlyNow: last ? round(hourly(last.cpuM, last.memMi) * SPEC.hoursPerMonth, 2) : 0,
        monthlyAvg: run.lastAt > run.started ? round((run.cost / ((run.lastAt - run.started) / 1000)) * 3600 * SPEC.hoursPerMonth, 2) : 0,
        cpuM: last?.cpuM ?? 0,
        pods: last?.pods ?? 0,
        capExceeded: run.capExceeded,
        edited: run.edited,
        samples: run.samples,
        result: run.result || null,
      };
    }
    return { spec: SPEC, run: live, results: this.results };
  }
}

module.exports = { Challenge, SPEC, billOf, hourly };
