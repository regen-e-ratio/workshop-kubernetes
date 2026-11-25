// Talks to a real cluster (kind, minikube, Docker Desktop, k3d...).
const http = require('http');
const crypto = require('crypto');
const { Kube, resourcePath } = require('./kube');

function cpuToMilli(q) {
  if (q == null) return 0;
  q = String(q);
  if (q.endsWith('n')) return parseInt(q) / 1e6;
  if (q.endsWith('u')) return parseInt(q) / 1e3;
  if (q.endsWith('m')) return parseFloat(q);
  return parseFloat(q) * 1000;
}
function memToMi(q) {
  if (q == null) return 0;
  q = String(q);
  const units = { Ki: 1 / 1024, Mi: 1, Gi: 1024, Ti: 1024 * 1024, K: 1e3 / 1048576, M: 1e6 / 1048576, G: 1e9 / 1048576 };
  const m = q.match(/^([\d.]+)([A-Za-z]*)$/);
  if (!m) return 0;
  return parseFloat(m[1]) * (units[m[2]] ?? 1 / 1048576);
}

function podStatus(p) {
  if (p.metadata.deletionTimestamp) return 'Terminating';
  const cs = p.status.containerStatuses || [];
  for (const c of cs) {
    if (c.state?.waiting?.reason) return c.state.waiting.reason;
    if (c.state?.terminated?.reason) return c.state.terminated.reason;
  }
  if (p.status.phase === 'Pending') {
    const sched = (p.status.conditions || []).find((c) => c.type === 'PodScheduled');
    if (sched && sched.status === 'False') return 'Unschedulable';
  }
  return p.status.phase;
}

function envOf(container, name) {
  return (container?.env || []).find((e) => e.name === name)?.value;
}

// Why a pod is stuck, in the cluster's own words (what `kubectl describe pod` shows).
function podMessage(p) {
  for (const c of p.status.containerStatuses || []) if (c.state?.waiting?.message) return c.state.waiting.message;
  const sched = (p.status.conditions || []).find((c) => c.type === 'PodScheduled' && c.status === 'False');
  return sched?.message;
}

function resourcesOf(c) {
  const r = c?.resources || {};
  return { cpuReqM: cpuToMilli(r.requests?.cpu), cpuLimM: cpuToMilli(r.limits?.cpu), memReqMi: memToMi(r.requests?.memory), memLimMi: memToMi(r.limits?.memory) };
}

// Who last changed an object's spec/data, from metadata.managedFields. Controllers and
// status writers are skipped, so what is left is a person or a tool: kubectl, this page...
const FRIENDLY = {
  'kubectl-client-side-apply': 'kubectl apply',
  'kubectl-create': 'kubectl create',
  'kubectl-edit': 'kubectl edit',
  'kubectl-label': 'kubectl label',
  'kubectl-annotate': 'kubectl annotate',
  'kubectl-rollout': 'kubectl rollout',
  'kubectl-scale': 'kubectl scale',
  'kubectl-set': 'kubectl set',
  'kubectl-patch': 'kubectl patch',
  'kubectl-run': 'kubectl run',
  'kubectl-expose': 'kubectl expose',
};
function lastChange(o) {
  // times have 1 s resolution; on a tie, the entry listed later is the more recent one
  const mf = (o.metadata.managedFields || [])
    .map((f, i) => ({ ...f, i }))
    .filter((f) => f.subresource !== 'status' && !/^(kube-controller-manager|kube-scheduler|kubelet|kube-apiserver)/.test(f.manager || ''))
    .sort((a, b) => new Date(b.time) - new Date(a.time) || b.i - a.i);
  const m = mf[0];
  if (!m) return null;
  let by = FRIENDLY[m.manager] || m.manager;
  if (m.manager === 'kubectl' && m.operation === 'Apply') by = 'kubectl apply --server-side';
  else if (m.manager === 'kubectl' && m.subresource === 'scale') by = 'kubectl scale';
  return { by, manager: m.manager, at: m.time };
}
const fingerprint = (v) => crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 8);

class RealBackend {
  constructor() {
    this.kube = new Kube();
    this.inCluster = this.kube.cfg.mode === 'in-cluster';
    this.keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 256 });
  }

  info() {
    return { ...this.kube.info, mock: false, inCluster: this.inCluster };
  }

  async state(ns) {
    const k = this.kube;
    const q = (p) => k.get(p).catch((e) => ({ __error: `${p}: ${e.message}` }));
    const [namespaces, nodes, pods, deps, rss, svcs, slices, hpas, netpols, cms, secrets, events, podM, nodeM, version] = await Promise.all([
      q('/api/v1/namespaces'),
      q('/api/v1/nodes'),
      q(`/api/v1/namespaces/${ns}/pods`),
      q(`/apis/apps/v1/namespaces/${ns}/deployments`),
      q(`/apis/apps/v1/namespaces/${ns}/replicasets`),
      q(`/api/v1/namespaces/${ns}/services`),
      q(`/apis/discovery.k8s.io/v1/namespaces/${ns}/endpointslices`),
      q(`/apis/autoscaling/v2/namespaces/${ns}/horizontalpodautoscalers`),
      q(`/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies`),
      q(`/api/v1/namespaces/${ns}/configmaps`),
      q(`/api/v1/namespaces/${ns}/secrets`),
      q(`/api/v1/namespaces/${ns}/events`),
      q(`/apis/metrics.k8s.io/v1beta1/namespaces/${ns}/pods`),
      q('/apis/metrics.k8s.io/v1beta1/nodes'),
      q('/version'),
    ]);
    const errors = [namespaces, nodes, pods, deps, svcs].filter((r) => r.__error).map((r) => r.__error);
    const items = (r) => (r && !r.__error && r.items) || [];

    const podUsage = {};
    for (const m of items(podM)) {
      podUsage[m.metadata.name] = {
        cpuM: m.containers.reduce((a, c) => a + cpuToMilli(c.usage.cpu), 0),
        memMi: m.containers.reduce((a, c) => a + memToMi(c.usage.memory), 0),
      };
    }
    const nodeUsage = {};
    for (const m of items(nodeM)) nodeUsage[m.metadata.name] = { cpuM: cpuToMilli(m.usage.cpu), memMi: memToMi(m.usage.memory) };

    const rsToDep = {};
    const replicasets = items(rss).map((r) => {
      const dep = (r.metadata.ownerReferences || []).find((o) => o.kind === 'Deployment')?.name;
      rsToDep[r.metadata.name] = dep;
      return {
        name: r.metadata.name,
        deployment: dep,
        replicas: r.spec.replicas || 0,
        ready: r.status.readyReplicas || 0,
        revision: r.metadata.annotations?.['deployment.kubernetes.io/revision'],
        hash: r.metadata.labels?.['pod-template-hash'],
        version: envOf(r.spec.template.spec.containers[0], 'VERSION'),
        color: envOf(r.spec.template.spec.containers[0], 'COLOR'),
      };
    });

    const outPods = items(pods).map((p) => {
      const c0 = p.spec.containers[0];
      const rs = (p.metadata.ownerReferences || []).find((o) => o.kind === 'ReplicaSet')?.name;
      const last = (p.status.containerStatuses || []).map((c) => c.lastState?.terminated).find(Boolean);
      return {
        name: p.metadata.name,
        status: podStatus(p),
        phase: p.status.phase,
        ready: (p.status.conditions || []).some((c) => c.type === 'Ready' && c.status === 'True'),
        ip: p.status.podIP,
        node: p.spec.nodeName,
        labels: p.metadata.labels || {},
        replicaset: rs,
        deployment: rs ? rsToDep[rs] : undefined,
        restarts: (p.status.containerStatuses || []).reduce((a, c) => a + c.restartCount, 0),
        created: p.metadata.creationTimestamp,
        image: c0?.image,
        version: envOf(c0, 'VERSION'),
        color: envOf(c0, 'COLOR'),
        cpuReqM: p.spec.containers.reduce((a, c) => a + cpuToMilli(c.resources?.requests?.cpu), 0),
        cpuLimM: p.spec.containers.reduce((a, c) => a + cpuToMilli(c.resources?.limits?.cpu), 0),
        memReqMi: p.spec.containers.reduce((a, c) => a + memToMi(c.resources?.requests?.memory), 0),
        memLimMi: p.spec.containers.reduce((a, c) => a + memToMi(c.resources?.limits?.memory), 0),
        message: podMessage(p),
        lastReason: last?.reason,
        lastExitCode: last?.exitCode,
        usage: podUsage[p.metadata.name],
      };
    });

    const slicesBySvc = {};
    for (const s of items(slices)) {
      const svc = s.metadata.labels?.['kubernetes.io/service-name'];
      if (!svc) continue;
      for (const e of s.endpoints || []) {
        (slicesBySvc[svc] ||= []).push({
          ip: e.addresses[0],
          pod: e.targetRef?.name,
          node: e.nodeName,
          ready: e.conditions?.ready !== false,
        });
      }
    }

    const evs = items(events)
      .map((e) => ({
        time: e.lastTimestamp || e.eventTime || e.firstTimestamp || e.metadata.creationTimestamp,
        type: e.type,
        reason: e.reason,
        object: `${e.involvedObject.kind}/${e.involvedObject.name}`,
        message: e.message,
        count: e.count || 1,
      }))
      .sort((a, b) => new Date(b.time) - new Date(a.time))
      .slice(0, 60);

    return {
      cluster: { ...this.info(), version: version.gitVersion },
      namespaces: items(namespaces).map((n) => n.metadata.name),
      namespacePhase: items(namespaces).find((n) => n.metadata.name === ns)?.status?.phase || null,
      nodes: items(nodes).map((n) => ({
        name: n.metadata.name,
        roles: Object.keys(n.metadata.labels || {}).filter((l) => l.startsWith('node-role.kubernetes.io/')).map((l) => l.split('/')[1]),
        ready: (n.status.conditions || []).some((c) => c.type === 'Ready' && c.status === 'True'),
        ip: (n.status.addresses || []).find((a) => a.type === 'InternalIP')?.address,
        cpuM: cpuToMilli(n.status.allocatable?.cpu),
        memMi: memToMi(n.status.allocatable?.memory),
        usage: nodeUsage[n.metadata.name],
      })),
      pods: outPods,
      deployments: items(deps).map((d) => ({
        name: d.metadata.name,
        replicas: d.spec.replicas,
        ready: d.status.readyReplicas || 0,
        updated: d.status.updatedReplicas || 0,
        available: d.status.availableReplicas || 0,
        selector: d.spec.selector.matchLabels || {},
        image: d.spec.template.spec.containers[0]?.image,
        version: envOf(d.spec.template.spec.containers[0], 'VERSION'),
        color: envOf(d.spec.template.spec.containers[0], 'COLOR'),
        strategy: d.spec.strategy?.type,
        res: resourcesOf(d.spec.template.spec.containers[0]),
        envNames: (d.spec.template.spec.containers[0]?.env || []).map((e) => e.name),
      })),
      replicasets,
      services: items(svcs).map((s) => ({
        name: s.metadata.name,
        type: s.spec.type,
        clusterIP: s.spec.clusterIP,
        ports: (s.spec.ports || []).map((p) => ({ name: p.name, port: p.port, targetPort: p.targetPort, nodePort: p.nodePort, protocol: p.protocol })),
        selector: s.spec.selector || {},
        endpoints: slicesBySvc[s.metadata.name] || [],
      })),
      hpas: items(hpas).map((h) => {
        const res = (h.spec.metrics || []).find((m) => m.type === 'Resource' && m.resource.name === 'cpu');
        const cur = (h.status.currentMetrics || []).find((m) => m.type === 'Resource' && m.resource.name === 'cpu');
        return {
          name: h.metadata.name,
          target: `${h.spec.scaleTargetRef.kind}/${h.spec.scaleTargetRef.name}`,
          targetName: h.spec.scaleTargetRef.name,
          min: h.spec.minReplicas ?? 1,
          max: h.spec.maxReplicas,
          current: h.status.currentReplicas ?? 0,
          desired: h.status.desiredReplicas ?? 0,
          cpuTarget: res?.resource.target.averageUtilization,
          cpuNow: cur?.resource.current.averageUtilization,
          lastScale: h.status.lastScaleTime,
          conditions: (h.status.conditions || []).map((c) => ({ type: c.type, status: c.status, reason: c.reason, message: c.message })),
        };
      }),
      netpols: items(netpols).map((n) => ({ name: n.metadata.name, podSelector: n.spec.podSelector?.matchLabels || {} })),
      configmaps: items(cms)
        .filter((c) => c.metadata.name !== 'kube-root-ca.crt')
        .map((c) => ({ name: c.metadata.name, data: c.data || {} })),
      secrets: items(secrets)
        .filter((x) => x.type !== 'kubernetes.io/service-account-token')
        .map((x) => ({
          name: x.metadata.name,
          type: x.type,
          keys: Object.keys(x.data || {}),
          // a fingerprint, so the page can tell a value changed without ever holding it
          fp: Object.fromEntries(Object.entries(x.data || {}).map(([k, v]) => [k, fingerprint(Buffer.from(v, 'base64').toString())])),
        })),
      namespaceLabels: items(namespaces).find((n) => n.metadata.name === ns)?.metadata.labels || {},
      // the last change to each object made by someone other than a controller
      changes: [
        ...items(namespaces).filter((n) => n.metadata.name === ns).map((o) => ['Namespace', o]),
        ...items(deps).map((o) => ['Deployment', o]),
        ...items(svcs).map((o) => ['Service', o]),
        ...items(cms).filter((c) => c.metadata.name !== 'kube-root-ca.crt').map((o) => ['ConfigMap', o]),
        ...items(secrets).map((o) => ['Secret', o]),
        ...items(hpas).map((o) => ['HorizontalPodAutoscaler', o]),
        ...items(netpols).map((o) => ['NetworkPolicy', o]),
        ...items(pods).map((o) => ['Pod', o]),
      ].map(([kind, o]) => ({ ref: `${kind}/${o.metadata.name}`, ...lastChange(o) })).filter((c) => c.at),
      events: evs,
      metricsAvailable: !podM.__error,
      errors,
    };
  }

  withNs(obj, ns) {
    if (!obj.metadata) obj.metadata = {};
    if (!obj.metadata.namespace && obj.kind !== 'Namespace') obj.metadata.namespace = ns;
    return obj;
  }

  async apply(objs, ns) {
    const out = [];
    for (const o of objs) {
      this.withNs(o, ns);
      try {
        await this.kube.apply(o);
        out.push({ ok: true, ref: `${o.kind}/${o.metadata.name}`, msg: 'applied' });
      } catch (e) {
        out.push({ ok: false, ref: `${o.kind}/${o.metadata?.name}`, msg: e.message });
      }
    }
    return out;
  }

  async remove(objs, ns) {
    const out = [];
    for (const o of objs) {
      this.withNs(o, ns);
      try {
        await this.kube.remove(o);
        out.push({ ok: true, ref: `${o.kind}/${o.metadata.name}`, msg: 'deleted' });
      } catch (e) {
        out.push({ ok: false, ref: `${o.kind}/${o.metadata?.name}`, msg: e.message });
      }
    }
    return out;
  }

  // What the cluster actually stored for each object in the YAML: spec (with defaults
  // filled in) plus the status that controllers write. Like `kubectl get -o yaml`.
  async live(objs, ns) {
    const out = [];
    for (const o of objs) {
      this.withNs(o, ns);
      const ref = `${o.kind}/${o.metadata?.name}`;
      try {
        const p = resourcePath(o.apiVersion, o.kind, o.metadata.namespace, o.metadata.name);
        out.push({ ref, found: true, obj: await this.kube.get(p) });
      } catch (e) {
        out.push({ ref, found: false, error: e.status === 404 ? 'not found' : e.message });
      }
    }
    return out;
  }

  async reset(ns) {
    try {
      await this.kube.deleteNamespace(ns);
      return { deleted: true };
    } catch (e) {
      if (e.status === 404) return { deleted: false };
      throw e;
    }
  }

  scale(ns, name, replicas) { return this.kube.scale(ns, name, replicas); }
  restart(ns, name) { return this.kube.restart(ns, name); }
  deletePod(ns, name) { return this.kube.deletePod(ns, name); }
  logs(ns, pod) { return this.kube.logs(ns, pod); }

  // Send one HTTP request to a Service.
  //  - in-cluster: straight to the Service DNS name -> kube-proxy picks a pod
  //  - on a laptop: through the API server's service proxy (it also picks a random ready pod)
  callService({ ns, service, port, path, keepAlive }) {
    const t0 = performance.now();
    if (this.inCluster) {
      return new Promise((resolve) => {
        const req = http.request(
          {
            hostname: `${service}.${ns}.svc.cluster.local`,
            port,
            path,
            agent: keepAlive ? this.keepAliveAgent : false,
            headers: keepAlive ? {} : { connection: 'close' },
            timeout: 30000,
          },
          (res) => {
            let text = '';
            res.on('data', (c) => (text += c));
            res.on('end', () => resolve(this.result(res.statusCode, text, t0)));
          },
        );
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', (e) => resolve({ ok: false, status: 0, ms: performance.now() - t0, error: e.message }));
        req.end();
      });
    }
    const p = `/api/v1/namespaces/${ns}/services/${service}:${port}/proxy${path}`;
    return this.kube
      .request('GET', p, { raw: true, timeout: 30000 })
      .then((r) => this.result(r.status, r.text, t0))
      .catch((e) => ({ ok: false, status: 0, ms: performance.now() - t0, error: e.message }));
  }

  result(status, text, t0) {
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { ok: status < 400, status, ms: performance.now() - t0, pod: body?.pod, node: body?.node, upstream: body?.quote?.from || body?.upstreamPod, body };
  }
}

module.exports = { RealBackend };
