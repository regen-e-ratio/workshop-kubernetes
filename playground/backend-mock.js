// A small in-memory "cluster" simulator. Start with `npm run mock`.
// Useful for rehearsing the talk without Docker, or when the venue Wi-Fi melts.
// It mimics the controllers we teach: Deployment -> ReplicaSet -> Pods, Services/endpoints,
// readiness, rolling updates, self-healing and the HPA. It is NOT a real Kubernetes.

const NODES = [
  { name: 'kind-control-plane', roles: ['control-plane'], ip: '172.18.0.2', cpuM: 4000, memMi: 7800, tainted: true },
  { name: 'kind-worker', roles: [], ip: '172.18.0.3', cpuM: 4000, memMi: 7800 },
  { name: 'kind-worker2', roles: [], ip: '172.18.0.4', cpuM: 4000, memMi: 7800 },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (n) => Math.random().toString(36).slice(2, 2 + n);
const hash = (s) => {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36).slice(0, 9).padEnd(9, 'x');
};
const matches = (sel, labels) => Object.keys(sel || {}).length > 0 && Object.entries(sel).every(([k, v]) => labels[k] === v);
const cpuToMilli = (q) => (q == null ? 0 : String(q).endsWith('m') ? parseFloat(q) : parseFloat(q) * 1000);
const env = (c, n) => (c?.env || []).find((e) => e.name === n);
function memToMi(q) {
  if (q == null) return 0;
  const m = String(q).match(/^([\d.]+)([A-Za-z]*)$/);
  if (!m) return 0;
  const units = { Ki: 1 / 1024, Mi: 1, Gi: 1024, Ti: 1048576, K: 1e3 / 1048576, M: 1e6 / 1048576, G: 1e9 / 1048576, '': 1 / 1048576 };
  return parseFloat(m[1]) * (units[m[2]] ?? 1 / 1048576);
}
const BASE_MEM_MI = 45; // what a Node.js process uses before doing anything
const QUOTE_LIST = ['Cattle, not pets.', 'A pod is mortal. A Deployment is not.', 'Labels are cheap. Use them.', 'Latency is part of correctness.', 'Requests are for the scheduler; limits are for the kernel.'];

class MockBackend {
  constructor() {
    this.namespaces = new Set(['default', 'kube-system', 'kube-public', 'kube-node-lease', 'playground']);
    this.terminating = new Set(); // namespaces being deleted
    this.nsLabels = new Map();
    this.objs = new Map(); // kind/ns/name -> manifest
    this.rs = new Map(); // ns/name -> {name, ns, deployment, key, template, replicas, revision, hash}
    this.pods = new Map(); // ns/name -> sim pod
    this.events = [];
    this.hpaRecs = {};
    this.ipSeq = 10;
    this.sticky = new Map();
    setInterval(() => this.reconcile(), 400);
    setInterval(() => this.autoscale(), 3000);
  }

  info() {
    return { mode: 'mock', context: 'mock-cluster (simulated)', server: 'in-memory', mock: true, inCluster: false };
  }

  event(ns, type, reason, object, message) {
    this.events.unshift({ ns, time: new Date().toISOString(), type, reason, object, message, count: 1 });
    this.events.length = Math.min(this.events.length, 200);
  }

  key(kind, ns, name) { return `${kind}/${ns}/${name}`; }
  list(kind, ns) { return [...this.objs.entries()].filter(([k]) => k.startsWith(`${kind}/${ns}/`)).map(([, v]) => v); }

  // ---------- API ----------
  async apply(objs, ns) {
    const out = [];
    for (const o of objs) {
      try {
        if (!o?.kind || !o.metadata?.name) throw new Error('object needs kind and metadata.name');
        if (o.kind === 'Namespace') {
          this.namespaces.add(o.metadata.name);
          this.nsLabels.set(o.metadata.name, { ...(this.nsLabels.get(o.metadata.name) || {}), ...(o.metadata.labels || {}) });
          out.push({ ok: true, ref: `Namespace/${o.metadata.name}`, msg: 'applied' });
          continue;
        }
        const n = o.metadata.namespace || ns;
        if (!this.namespaces.has(n)) throw new Error(`namespaces "${n}" not found`);
        if (this.terminating.has(n)) throw new Error(`unable to create new content in namespace ${n} because it is being terminated`);
        o.metadata.namespace = n;
        if (o.kind === 'Secret') {
          // like the API server: stringData is write-only; it is stored base64-encoded under data
          o.data = { ...(o.data || {}) };
          for (const [k, v] of Object.entries(o.stringData || {})) o.data[k] = Buffer.from(String(v)).toString('base64');
          delete o.stringData;
          o.type ??= 'Opaque';
        }
        if (o.kind === 'Deployment') {
          (o.spec?.template?.spec?.containers || []).forEach((c, i) => {
            const r = c.resources || {};
            for (const [res, conv] of [['cpu', cpuToMilli], ['memory', memToMi]]) {
              const req = r.requests?.[res], lim = r.limits?.[res];
              if (req != null && lim != null && conv(req) > conv(lim))
                throw new Error(`Deployment.apps "${o.metadata.name}" is invalid: spec.template.spec.containers[${i}].resources.requests: Invalid value: "${req}": must be less than or equal to ${res} limit of ${lim}`);
            }
          });
          if (!matches(o.spec?.selector?.matchLabels, o.spec?.template?.metadata?.labels || {}))
            throw new Error('`selector` does not match template `labels`');
          const prev = this.objs.get(this.key('Deployment', n, o.metadata.name));
          if (o.spec.replicas == null) o.spec.replicas = prev?.spec.replicas ?? 1;
          if (prev && this.list('HorizontalPodAutoscaler', n).some((h) => h.spec.scaleTargetRef.name === o.metadata.name)) {
            // like real SSA with an HPA: keep the HPA-managed replica count if the YAML has the same value as before
            if (prev.__appliedReplicas === o.spec.replicas) o.spec.replicas = prev.spec.replicas;
          }
          o.__appliedReplicas = o.spec.replicas;
        }
        const prevObj = this.objs.get(this.key(o.kind, n, o.metadata.name));
        o.__created = prevObj?.__created || new Date().toISOString();
        o.__generation = (prevObj?.__generation || 0) + (prevObj && JSON.stringify(prevObj.spec) === JSON.stringify(o.spec) ? 0 : 1);
        if (o.kind === 'Pod') this.createPod(n, o, null);
        this.objs.set(this.key(o.kind, n, o.metadata.name), o);
        out.push({ ok: true, ref: `${o.kind}/${o.metadata.name}`, msg: 'applied' });
      } catch (e) {
        out.push({ ok: false, ref: `${o?.kind}/${o?.metadata?.name}`, msg: e.message });
      }
    }
    return out;
  }

  async remove(objs, ns) {
    const out = [];
    for (const o of objs) {
      const n = o.metadata?.namespace || ns;
      if (o.kind === 'Namespace') {
        this.namespaces.delete(o.metadata.name);
        this.nsLabels.delete(o.metadata.name);
        for (const k of [...this.objs.keys()]) if (k.split('/')[1] === o.metadata.name) this.objs.delete(k);
        out.push({ ok: true, ref: `Namespace/${o.metadata.name}`, msg: 'deleted' });
        continue;
      }
      const k = this.key(o.kind, n, o.metadata.name);
      if (!this.objs.has(k)) {
        out.push({ ok: false, ref: `${o.kind}/${o.metadata.name}`, msg: 'not found' });
        continue;
      }
      this.objs.delete(k);
      if (o.kind === 'Pod') this.terminate(this.pods.get(`${n}/${o.metadata.name}`));
      out.push({ ok: true, ref: `${o.kind}/${o.metadata.name}`, msg: 'deleted' });
    }
    return out;
  }

  // The simulated equivalent of `kubectl get -o yaml`: the stored object plus a status.
  async live(objs, ns) {
    const st = await this.state(ns);
    const strip = (o) => JSON.parse(JSON.stringify(o, (k, v) => (k.startsWith('__') ? undefined : v)));
    return objs.map((o) => {
      const n = o.metadata?.namespace || ns;
      const ref = `${o.kind}/${o.metadata?.name}`;
      if (o.kind === 'Namespace') {
        const has = this.namespaces.has(o.metadata.name);
        return has
          ? { ref, found: true, obj: { apiVersion: 'v1', kind: 'Namespace', metadata: { name: o.metadata.name, labels: { ...(this.nsLabels.get(o.metadata.name) || {}), 'kubernetes.io/metadata.name': o.metadata.name } }, spec: { finalizers: ['kubernetes'] }, status: { phase: this.terminating.has(o.metadata.name) ? 'Terminating' : 'Active' } } }
          : { ref, found: false, error: 'not found' };
      }
      const src = this.objs.get(this.key(o.kind, n, o.metadata?.name));
      if (!src) return { ref, found: false, error: 'not found' };
      const obj = strip(src);
      obj.metadata = { ...obj.metadata, namespace: n, uid: `sim-${hash(ref + src.__created)}`, generation: src.__generation, creationTimestamp: src.__created };
      if (o.kind === 'Deployment') {
        const d = st.deployments.find((x) => x.name === o.metadata.name);
        const rs = st.replicasets.filter((r) => r.deployment === o.metadata.name);
        obj.metadata.annotations = { ...(obj.metadata.annotations || {}), 'deployment.kubernetes.io/revision': String(Math.max(1, ...rs.map((r) => Number(r.revision)))) };
        obj.spec.progressDeadlineSeconds ??= 600;
        obj.spec.revisionHistoryLimit ??= 10;
        obj.status = { observedGeneration: src.__generation, replicas: d.updated + (d.replicas - d.updated), updatedReplicas: d.updated, readyReplicas: d.ready, availableReplicas: d.available,
          conditions: [{ type: 'Available', status: d.available >= d.replicas ? 'True' : 'False', reason: d.available >= d.replicas ? 'MinimumReplicasAvailable' : 'MinimumReplicasUnavailable' }] };
      }
      if (o.kind === 'Service') {
        const s = st.services.find((x) => x.name === o.metadata.name);
        obj.spec = { type: 'ClusterIP', clusterIP: s.clusterIP, clusterIPs: [s.clusterIP], sessionAffinity: 'None', ...obj.spec };
        obj.spec.ports = (obj.spec.ports || []).map((p) => ({ protocol: 'TCP', ...p }));
        obj.status = { loadBalancer: {} };
      }
      if (o.kind === 'HorizontalPodAutoscaler') {
        const h = st.hpas.find((x) => x.name === o.metadata.name);
        obj.status = { currentReplicas: h.current, desiredReplicas: h.desired, lastScaleTime: h.lastScale,
          currentMetrics: h.cpuNow == null ? [] : [{ type: 'Resource', resource: { name: 'cpu', current: { averageUtilization: h.cpuNow } } }] };
      }
      return { ref, found: true, obj };
    });
  }

  // Like deleting a namespace: everything in it goes, then the namespace itself.
  async reset(ns) {
    if (!this.namespaces.has(ns)) return { deleted: false };
    this.terminating.add(ns);
    for (const k of [...this.objs.keys()]) if (k.split('/')[1] === ns) this.objs.delete(k);
    for (const [k, r] of this.rs) if (r.ns === ns) this.rs.delete(k);
    for (const p of this.pods.values()) if (p.ns === ns) this.terminate(p);
    delete this.hpaRecs;
    this.hpaRecs = {};
    setTimeout(() => {
      this.namespaces.delete(ns);
      this.nsLabels.delete(ns);
      this.terminating.delete(ns);
      this.events = this.events.filter((e) => e.ns !== ns);
    }, 3500);
    return { deleted: true };
  }

  async scale(ns, name, replicas) {
    const d = this.objs.get(this.key('Deployment', ns, name));
    if (!d) throw new Error('deployment not found');
    d.spec.replicas = replicas;
    this.event(ns, 'Normal', 'ScalingReplicaSet', `Deployment/${name}`, `Scaled to ${replicas}`);
  }

  async restart(ns, name) {
    const d = this.objs.get(this.key('Deployment', ns, name));
    if (!d) throw new Error('deployment not found');
    d.spec.template.metadata.annotations = { ...(d.spec.template.metadata.annotations || {}), 'kubectl.kubernetes.io/restartedAt': new Date().toISOString() };
  }

  async deletePod(ns, name) {
    const p = this.pods.get(`${ns}/${name}`);
    if (!p) throw new Error('pod not found');
    this.objs.delete(this.key('Pod', ns, name));
    this.terminate(p);
  }

  async logs(ns, name) {
    const p = this.pods.get(`${ns}/${name}`);
    if (!p) throw new Error('pod not found');
    return p.logs.join('\n');
  }

  // ---------- controllers ----------
  reconcile() {
    const now = Date.now();
    // Deployment controller
    for (const [k, d] of this.objs) {
      if (!k.startsWith('Deployment/')) continue;
      const ns = d.metadata.namespace;
      const key = JSON.stringify(d.spec.template);
      const mine = [...this.rs.values()].filter((r) => r.ns === ns && r.deployment === d.metadata.name);
      let cur = mine.find((r) => r.key === key);
      if (!cur) {
        const h = hash(key);
        cur = {
          ns, name: `${d.metadata.name}-${h}`, deployment: d.metadata.name, key,
          template: JSON.parse(key), replicas: 0, hash: h,
          revision: Math.max(0, ...mine.map((r) => r.revision)) + 1,
        };
        this.rs.set(`${ns}/${cur.name}`, cur);
        this.event(ns, 'Normal', 'ScalingReplicaSet', `Deployment/${d.metadata.name}`, `Created new replica set ${cur.name}`);
      }
      const desired = d.spec.replicas;
      const readyOf = (r) => this.podsOfRs(r).filter((p) => p.ready).length;
      // like the real controller: old pods that aren't available are removed first,
      // so a stuck rollout (say, pods nobody can schedule) can be replaced by a new one
      for (const r of mine) if (r !== cur && r.replicas > readyOf(r)) r.replicas = readyOf(r);
      const olds = mine.filter((r) => r !== cur && r.replicas > 0);
      const oldTotal = olds.reduce((a, r) => a + r.replicas, 0);
      if (cur.replicas > desired) cur.replicas = desired;
      if (oldTotal === 0) cur.replicas = desired;
      else {
        if (cur.replicas < desired && cur.replicas + oldTotal < desired + 1) cur.replicas++;
        const readyAll = readyOf(cur) + olds.reduce((a, r) => a + readyOf(r), 0);
        if (readyAll > desired || (readyOf(cur) >= desired)) {
          const victim = olds[0];
          victim.replicas = readyOf(cur) >= desired ? 0 : victim.replicas - 1;
          this.event(ns, 'Normal', 'ScalingReplicaSet', `Deployment/${d.metadata.name}`, `Scaled down replica set ${victim.name} to ${victim.replicas}`);
        }
      }
    }
    // Garbage-collect ReplicaSets whose Deployment is gone
    for (const [k, r] of this.rs) {
      if (!this.objs.has(this.key('Deployment', r.ns, r.deployment))) {
        r.replicas = 0;
        if (this.podsOfRs(r).length === 0) this.rs.delete(k);
      }
    }
    // ReplicaSet controller
    for (const r of this.rs.values()) {
      const pods = this.podsOfRs(r);
      if (pods.length < r.replicas) {
        for (let i = pods.length; i < r.replicas; i++) this.createPod(r.ns, { metadata: { name: `${r.name}-${rnd(5)}`, labels: { ...r.template.metadata.labels, 'pod-template-hash': r.hash } }, spec: r.template.spec }, r);
      } else if (pods.length > r.replicas) {
        pods.sort((a, b) => a.ready - b.ready || b.created - a.created);
        pods.slice(0, pods.length - r.replicas).forEach((p) => this.terminate(p));
      }
    }
    // kubelet: pod lifecycle
    for (const [k, p] of this.pods) {
      const age = now - p.created;
      if (p.status === 'Terminating') {
        p.ready = false;
        if (now - p.terminatingSince > 2500) this.pods.delete(k);
        continue;
      }
      if (p.status === 'Unschedulable') continue;
      if ((p.status === 'Error' || p.status === 'OOMKilled') && now - p.crashedAt > 1500) {
        p.restarts++;
        this.startContainer(p, now);
      }
      if (p.status === 'Pending' && age > 400) {
        p.status = 'ContainerCreating';
        this.event(p.ns, 'Normal', 'Scheduled', `Pod/${p.name}`, `Successfully assigned ${p.ns}/${p.name} to ${p.node}`);
      }
      if (p.status === 'ContainerCreating' && age > 1400) this.startContainer(p, now);
      if (p.status === 'CreateContainerConfigError' && now > p.retryAt) this.startContainer(p, now);
      p.ready = p.status === 'Running' && now - p.started > 1500 && p.readyFlag;
    }
  }

  // The kubelet starts the container. Environment variables are resolved now, from the
  // ConfigMaps and Secrets as they are at this moment, and never again while it runs.
  startContainer(p, now) {
    const r = this.resolveEnv(p.ns, p.container);
    if (r.error) {
      if (p.status !== 'CreateContainerConfigError') this.event(p.ns, 'Warning', 'Failed', `Pod/${p.name}`, `Error: ${r.error}`);
      p.status = 'CreateContainerConfigError';
      p.message = r.error;
      p.retryAt = now + 2000;
      return;
    }
    p.env = r.env;
    p.message = undefined;
    p.greeting = r.env.MESSAGE ?? 'Hello from Kubernetes!';
    p.mode = r.env.MODE || 'echo';
    p.status = 'Running';
    p.started = now;
    p.held = [];
    if (!p.ip) p.ip = `10.244.${NODES.findIndex((n) => n.name === p.node)}.${this.ipSeq++ % 250 + 2}`;
    p.logs.push(`${p.mode} ${p.version || 'v1'} listening on :8080 as ${p.name} on ${p.node}${r.env.QUOTES_URL && p.mode !== 'quotes' ? ` (calls ${r.env.QUOTES_URL} as ${r.env.QUOTES_USERNAME})` : ''}`);
    this.event(p.ns, 'Normal', 'Started', `Pod/${p.name}`, `Started container ${p.container.name || 'app'}`);
  }

  resolveEnv(ns, c) {
    const out = {};
    for (const e of c.env || []) {
      if (e.value != null) { out[e.name] = String(e.value); continue; }
      const cm = e.valueFrom?.configMapKeyRef, sk = e.valueFrom?.secretKeyRef;
      if (!cm && !sk) continue;
      const ref = cm || sk, kind = cm ? 'ConfigMap' : 'Secret';
      const o = this.objs.get(this.key(kind, ns, ref.name));
      if (!o) { if (ref.optional) continue; return { error: `${kind.toLowerCase()} "${ref.name}" not found` }; }
      const raw = o.data?.[ref.key];
      if (raw == null) { if (ref.optional) continue; return { error: `couldn't find key ${ref.key} in ${kind} ${ns}/${ref.name}` }; }
      out[e.name] = cm ? String(raw) : Buffer.from(raw, 'base64').toString();
    }
    return { env: out };
  }

  crash(p, reason) {
    p.status = reason;
    p.lastReason = reason;
    p.lastExitCode = reason === 'OOMKilled' ? 137 : 1;
    p.crashedAt = Date.now();
    p.ready = false;
    p.held = [];
    p.busyUntil = 0;
    this.event(p.ns, 'Warning', 'BackOff', `Pod/${p.name}`, `Container ${p.container.name || 'app'} ${reason === 'OOMKilled' ? 'was OOMKilled (used more memory than its limit)' : 'exited with code 1'}, restarting`);
  }

  memOf(p, now = Date.now()) {
    p.held = (p.held || []).filter((h) => h.until > now);
    return BASE_MEM_MI + Math.min(10, p.served / 500) + p.held.reduce((a, h) => a + h.mb, 0);
  }

  podsOfRs(r) {
    return [...this.pods.values()].filter((p) => p.rs === r.name && p.ns === r.ns && p.status !== 'Terminating');
  }

  createPod(ns, tpl, rs) {
    const c = tpl.spec?.containers?.[0] || {};
    const workers = NODES.filter((n) => !n.tainted);
    const count = (n) => [...this.pods.values()].filter((p) => p.node === n.name && p.status !== 'Terminating').length;
    const node = workers.sort((a, b) => count(a) - count(b))[0];
    const p = {
      ns, name: tpl.metadata.name, labels: tpl.metadata.labels || {}, rs: rs?.name, deployment: rs?.deployment,
      node: node.name, created: Date.now(), status: 'Pending', ready: false, readyFlag: true, restarts: 0,
      image: c.image, version: env(c, 'VERSION')?.value, color: env(c, 'COLOR')?.value, container: c,
      cpuReqM: cpuToMilli(c.resources?.requests?.cpu), cpuLimM: cpuToMilli(c.resources?.limits?.cpu) || 1000,
      memReqMi: memToMi(c.resources?.requests?.memory), memLimMi: memToMi(c.resources?.limits?.memory),
      busyUntil: 0, work: [], served: 0, logs: [], held: [],
    };
    this.pods.set(`${ns}/${p.name}`, p);
    this.event(ns, 'Normal', 'SuccessfulCreate', rs ? `ReplicaSet/${rs.name}` : `Pod/${p.name}`, `Created pod: ${p.name}`);
    // the scheduler: a pod only goes where its *requests* fit
    if (p.memReqMi > node.memMi || p.cpuReqM > node.cpuM) {
      const what = p.memReqMi > node.memMi ? 'memory' : 'cpu';
      p.node = undefined;
      p.status = 'Unschedulable';
      p.message = `0/3 nodes are available: 1 node(s) had untolerated taint {node-role.kubernetes.io/control-plane: }, 2 Insufficient ${what}. preemption: 0/3 nodes are available: 3 Preemption is not helpful for scheduling.`;
      this.event(ns, 'Warning', 'FailedScheduling', `Pod/${p.name}`, p.message);
    }
  }

  terminate(p) {
    if (!p || p.status === 'Terminating') return;
    p.status = 'Terminating';
    p.terminatingSince = Date.now();
    this.event(p.ns, 'Normal', 'Killing', `Pod/${p.name}`, 'Stopping container echo');
  }

  cpuOf(p, now = Date.now()) {
    const win = 10000;
    p.work = p.work.filter((w) => w.end > now - win);
    let busy = 0;
    for (const w of p.work) busy += Math.max(0, Math.min(w.end, now) - Math.max(w.start, now - win));
    const frac = Math.max(0, busy) / win;
    return Math.round(2 + frac * Math.min(p.cpuLimM, 1000));
  }

  autoscale() {
    const now = Date.now();
    for (const [k, h] of this.objs) {
      if (!k.startsWith('HorizontalPodAutoscaler/')) continue;
      const ns = h.metadata.namespace;
      const d = this.objs.get(this.key('Deployment', ns, h.spec.scaleTargetRef.name));
      if (!d) continue;
      const target = h.spec.metrics?.[0]?.resource?.target?.averageUtilization || 80;
      const pods = [...this.pods.values()].filter((p) => p.ns === ns && p.deployment === d.metadata.name && p.status === 'Running' && p.cpuReqM);
      if (!pods.length) continue;
      const util = pods.reduce((a, p) => a + this.cpuOf(p, now) / p.cpuReqM, 0) / pods.length * 100;
      h.__util = Math.round(util);
      const cur = d.spec.replicas;
      let want = Math.abs(util / target - 1) <= 0.1 ? cur : Math.ceil(pods.length * util / target);
      want = Math.max(h.spec.minReplicas ?? 1, Math.min(h.spec.maxReplicas, want));
      const win = (h.spec.behavior?.scaleDown?.stabilizationWindowSeconds ?? 300) * 1000;
      const recs = (this.hpaRecs[k] ||= []);
      recs.push({ t: now, want });
      while (recs.length && recs[0].t < now - win) recs.shift();
      const stabilized = want < cur ? Math.max(...recs.map((r) => r.want)) : want;
      h.__desired = stabilized;
      if (stabilized !== cur) {
        d.spec.replicas = stabilized;
        h.__lastScale = new Date().toISOString();
        this.event(ns, 'Normal', 'SuccessfulRescale', `HorizontalPodAutoscaler/${h.metadata.name}`,
          `New size: ${stabilized}; reason: cpu resource utilization (percentage of request) ${want > cur ? 'above' : 'below'} target`);
      }
    }
  }

  // ---------- read model ----------
  async state(ns) {
    const now = Date.now();
    const pods = [...this.pods.values()].filter((p) => p.ns === ns);
    const out = (p) => ({
      name: p.name, status: p.status, phase: p.status === 'Running' ? 'Running' : 'Pending', ready: p.ready, ip: p.ip,
      node: p.node, labels: p.labels, replicaset: p.rs, deployment: p.deployment, restarts: p.restarts,
      created: new Date(p.created).toISOString(), image: p.image, version: p.version, color: p.color,
      cpuReqM: p.cpuReqM, cpuLimM: p.cpuLimM, memReqMi: p.memReqMi, memLimMi: p.memLimMi,
      message: p.message, lastReason: p.lastReason, lastExitCode: p.lastExitCode,
      usage: p.status === 'Running' ? { cpuM: this.cpuOf(p, now), memMi: this.memOf(p, now) } : undefined,
    });
    const services = this.list('Service', ns).map((s) => ({
      name: s.metadata.name, type: s.spec.type || 'ClusterIP',
      clusterIP: s.__ip || (s.__ip = `10.96.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 250) + 2}`),
      ports: (s.spec.ports || []).map((p) => ({ ...p, protocol: 'TCP', targetPort: p.targetPort ?? p.port })),
      selector: s.spec.selector || {},
      endpoints: pods.filter((p) => matches(s.spec.selector, p.labels) && p.ip && p.status !== 'Terminating')
        .map((p) => ({ ip: p.ip, pod: p.name, node: p.node, ready: p.ready })),
    }));
    return {
      cluster: { ...this.info(), version: 'v1.33.1 (simulated)' },
      namespaces: [...this.namespaces],
      namespacePhase: this.terminating.has(ns) ? 'Terminating' : this.namespaces.has(ns) ? 'Active' : null,
      nodes: NODES.map((n) => {
        const np = [...this.pods.values()].filter((p) => p.node === n.name && p.status === 'Running');
        return { ...n, ready: true, usage: { cpuM: 120 + np.reduce((a, p) => a + this.cpuOf(p, now), 0), memMi: 900 + np.length * 20 } };
      }),
      pods: pods.map(out),
      deployments: this.list('Deployment', ns).map((d) => {
        const dp = pods.filter((p) => p.deployment === d.metadata.name && p.status !== 'Terminating');
        const key = JSON.stringify(d.spec.template);
        const curRs = [...this.rs.values()].find((r) => r.key === key && r.ns === ns);
        const c = d.spec.template.spec.containers[0];
        return {
          name: d.metadata.name, replicas: d.spec.replicas, ready: dp.filter((p) => p.ready).length,
          updated: dp.filter((p) => p.rs === curRs?.name).length, available: dp.filter((p) => p.ready).length,
          selector: d.spec.selector.matchLabels, image: c.image, version: env(c, 'VERSION')?.value, color: env(c, 'COLOR')?.value,
          strategy: d.spec.strategy?.type || 'RollingUpdate',
          res: { cpuReqM: cpuToMilli(c.resources?.requests?.cpu), cpuLimM: cpuToMilli(c.resources?.limits?.cpu), memReqMi: memToMi(c.resources?.requests?.memory), memLimMi: memToMi(c.resources?.limits?.memory) },
          envNames: (c.env || []).map((e) => e.name),
        };
      }),
      replicasets: [...this.rs.values()].filter((r) => r.ns === ns).map((r) => ({
        name: r.name, deployment: r.deployment, replicas: r.replicas, ready: this.podsOfRs(r).filter((p) => p.ready).length,
        revision: String(r.revision), hash: r.hash,
        version: env(r.template.spec.containers[0], 'VERSION')?.value, color: env(r.template.spec.containers[0], 'COLOR')?.value,
      })),
      services,
      hpas: this.list('HorizontalPodAutoscaler', ns).map((h) => {
        const d = this.objs.get(this.key('Deployment', ns, h.spec.scaleTargetRef.name));
        return {
          name: h.metadata.name, target: `Deployment/${h.spec.scaleTargetRef.name}`, targetName: h.spec.scaleTargetRef.name,
          min: h.spec.minReplicas ?? 1, max: h.spec.maxReplicas,
          current: pods.filter((p) => p.deployment === h.spec.scaleTargetRef.name && p.status === 'Running').length,
          desired: h.__desired ?? d?.spec.replicas, cpuTarget: h.spec.metrics?.[0]?.resource?.target?.averageUtilization,
          cpuNow: h.__util, lastScale: h.__lastScale, conditions: [],
        };
      }),
      netpols: this.list('NetworkPolicy', ns).map((n) => ({ name: n.metadata.name, podSelector: n.spec.podSelector?.matchLabels || {} })),
      configmaps: this.list('ConfigMap', ns).map((c) => ({ name: c.metadata.name, data: c.data || {} })),
      secrets: this.list('Secret', ns).map((x) => ({
        name: x.metadata.name, type: x.type, keys: Object.keys(x.data || {}),
        fp: Object.fromEntries(Object.entries(x.data || {}).map(([k, v]) => [k, hash(Buffer.from(v, 'base64').toString())])),
      })),
      namespaceLabels: this.nsLabels.get(ns) || {},
      changes: [], // the simulator has no kubectl, so nothing changes behind the page's back
      events: this.events.filter((e) => e.ns === ns).slice(0, 60),
      metricsAvailable: true,
      errors: [],
    };
  }

  // ---------- data plane ----------
  async callService({ ns, service, path, keepAlive, worker, auth }) {
    const t0 = performance.now();
    const s = this.objs.get(this.key('Service', ns, service));
    if (!s) return { ok: false, status: 404, ms: 1, error: `services "${service}" not found` };
    const eps = [...this.pods.values()].filter((p) => p.ns === ns && p.ready && matches(s.spec.selector, p.labels));
    if (!eps.length) {
      await sleep(5);
      return { ok: false, status: 503, ms: performance.now() - t0, error: `no endpoints available for service "${service}"` };
    }
    let p;
    if (keepAlive && worker != null) {
      p = eps.find((e) => e.name === this.sticky.get(worker));
      if (!p) { p = eps[Math.floor(Math.random() * eps.length)]; this.sticky.set(worker, p.name); }
    } else p = eps[Math.floor(Math.random() * eps.length)];

    const u = new URL(path, 'http://x');
    const now = Date.now();
    if (u.pathname === '/toggle-ready') {
      p.readyFlag = !p.readyFlag;
      return this.reply(p, t0, { ready: p.readyFlag });
    }
    if (u.pathname === '/crash') {
      this.crash(p, 'Error');
      return this.reply(p, t0, { crashing: true });
    }
    if (u.pathname === '/alloc') {
      const mb = Math.max(1, Math.min(Number(u.searchParams.get('mb') || 50), 2048));
      const hold = Math.max(1, Math.min(Number(u.searchParams.get('hold') || 15), 120));
      const used = this.memOf(p, now) + mb;
      await sleep(20 + mb / 5);
      if (p.memLimMi && used > p.memLimMi) {
        this.crash(p, 'OOMKilled');
        return { ok: false, status: 503, ms: performance.now() - t0, error: `error trying to reach service: EOF (pod ${p.name} was killed mid-request)` };
      }
      p.held.push({ mb, until: now + hold * 1000 });
      return this.reply(p, t0, { allocatedMb: mb, heldForSec: hold, rssMb: Math.round(used) });
    }
    if (u.pathname === '/' && p.mode === 'quotes') {
      await sleep(2 + Math.random() * 3);
      const e = p.env || {};
      const denied = !auth ? 'no username or password sent'
        : auth.user !== e.QUOTES_USERNAME ? `unknown user "${auth.user}"`
        : auth.pass !== e.QUOTES_PASSWORD ? `wrong password for user "${auth.user}"` : null;
      if (denied) return { ok: false, status: 401, ms: performance.now() - t0, pod: p.name, body: { pod: p.name, error: `401 Unauthorized: ${denied}` } };
      p.served++;
      return this.reply(p, t0, { quote: QUOTE_LIST[Math.floor(Math.random() * QUOTE_LIST.length)] });
    }
    if (u.pathname === '/' && p.env?.QUOTES_URL) {
      const e = p.env;
      const host = new URL(e.QUOTES_URL).hostname.split('.')[0];
      const q = await this.callService({ ns, service: host, path: '/', auth: { user: e.QUOTES_USERNAME || '', pass: e.QUOTES_PASSWORD || '' } });
      p.served++;
      if (q.ok) {
        const r = this.reply(p, t0, { uptimeSec: Math.round((Date.now() - p.started) / 1000), quote: { text: q.body.quote, from: q.pod } });
        return { ...r, upstream: q.pod };
      }
      const why = q.status === 401 ? `quotes answered ${q.body.error}`
        : q.status === 404 ? `cannot reach ${e.QUOTES_URL}: no such host (${host}): is there a Service with that name?`
        : `cannot reach ${e.QUOTES_URL}: ${q.error}`;
      p.logs.push(`502 ${why}`);
      const body = { pod: p.name, node: p.node, podIP: p.ip, version: p.version, color: p.color, message: p.greeting, error: why, calledAs: e.QUOTES_USERNAME || '(no username)', upstream: e.QUOTES_URL, upstreamPod: q.pod };
      return { ok: false, status: 502, ms: performance.now() - t0, pod: p.name, node: p.node, upstream: q.pod, body };
    }
    const workMs = u.pathname === '/work' ? Math.min(Number(u.searchParams.get('ms') || 100), 5000) : 1;
    const wall = workMs * 1000 / Math.min(p.cpuLimM, 1000); // CPU limit throttling
    const start = Math.max(now, p.busyUntil);
    p.busyUntil = start + wall;
    p.work.push({ start, end: p.busyUntil });
    await sleep(p.busyUntil - now + 1 + Math.random() * 2);
    p.served++;
    return this.reply(p, t0, u.pathname === '/work' ? { workMs, tookMs: Math.round(performance.now() - t0) } : { uptimeSec: Math.round((Date.now() - p.started) / 1000) });
  }

  reply(p, t0, extra) {
    const body = { pod: p.name, node: p.node, podIP: p.ip, version: p.version, color: p.color, message: p.greeting, served: p.served, ...extra };
    return { ok: true, status: 200, ms: performance.now() - t0, pod: p.name, node: p.node, body };
  }
}

module.exports = { MockBackend };
