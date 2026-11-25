// A deliberately tiny Kubernetes API client.
// Teaching point: kubectl, dashboards and this playground all do the same thing —
// plain HTTPS requests to the API server. No magic.
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const http = require('http');
const yaml = require('js-yaml');

const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

function readMaybe(dataB64, file, base) {
  if (dataB64) return Buffer.from(dataB64, 'base64');
  if (file) return fs.readFileSync(path.isAbsolute(file) ? file : path.join(base, file));
  return undefined;
}

function loadConfig() {
  // 1) Running inside the cluster as a pod: use the mounted ServiceAccount token.
  if (process.env.KUBERNETES_SERVICE_HOST && fs.existsSync(path.join(SA_DIR, 'token'))) {
    return {
      mode: 'in-cluster',
      context: 'in-cluster',
      server: `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`,
      ca: fs.readFileSync(path.join(SA_DIR, 'ca.crt')),
      tokenFile: path.join(SA_DIR, 'token'),
    };
  }
  // 2) Running on the laptop: read ~/.kube/config (or $KUBECONFIG), like kubectl does.
  const file = (process.env.KUBECONFIG || path.join(os.homedir(), '.kube', 'config')).split(path.delimiter)[0];
  if (!fs.existsSync(file)) throw new Error(`No kubeconfig found at ${file}. Is your cluster running?`);
  const kc = yaml.load(fs.readFileSync(file, 'utf8'));
  const base = path.dirname(file);
  const ctxName = process.env.KUBE_CONTEXT || kc['current-context'];
  const ctx = (kc.contexts || []).find((c) => c.name === ctxName)?.context;
  if (!ctx) throw new Error(`Context "${ctxName}" not found in ${file}`);
  const cluster = kc.clusters.find((c) => c.name === ctx.cluster).cluster;
  const user = (kc.users || []).find((u) => u.name === ctx.user)?.user || {};
  return {
    mode: 'kubeconfig',
    context: ctxName,
    server: cluster.server.replace(/\/$/, ''),
    ca: readMaybe(cluster['certificate-authority-data'], cluster['certificate-authority'], base),
    insecure: !!cluster['insecure-skip-tls-verify'],
    cert: readMaybe(user['client-certificate-data'], user['client-certificate'], base),
    key: readMaybe(user['client-key-data'], user['client-key'], base),
    token: user.token,
  };
}

class Kube {
  constructor() {
    this.cfg = loadConfig();
    const u = new URL(this.cfg.server);
    this.isHttps = u.protocol === 'https:';
    this.agent = this.isHttps
      ? new https.Agent({
          ca: this.cfg.ca,
          cert: this.cfg.cert,
          key: this.cfg.key,
          rejectUnauthorized: !this.cfg.insecure,
          keepAlive: true,
        })
      : new http.Agent({ keepAlive: true });
  }

  get info() {
    return { mode: this.cfg.mode, context: this.cfg.context, server: this.cfg.server };
  }

  token() {
    if (this.cfg.tokenFile) return fs.readFileSync(this.cfg.tokenFile, 'utf8').trim();
    return this.cfg.token;
  }

  request(method, p, { body, contentType = 'application/json', raw = false, timeout = 15000, accept } = {}) {
    const u = new URL(this.cfg.server + p);
    const headers = { accept: accept || 'application/json' };
    const tok = this.token();
    if (tok) headers.authorization = `Bearer ${tok}`;
    let data;
    if (body !== undefined) {
      data = typeof body === 'string' ? body : JSON.stringify(body);
      headers['content-type'] = contentType;
      headers['content-length'] = Buffer.byteLength(data);
    }
    const lib = this.isHttps ? https : http;
    return new Promise((resolve, reject) => {
      const req = lib.request(
        { method, hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers, agent: this.agent, timeout },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (raw) return resolve({ status: res.statusCode, text, headers: res.headers });
            let json;
            try { json = text ? JSON.parse(text) : {}; } catch { json = { message: text }; }
            if (res.statusCode >= 400) {
              const err = new Error(json.message || `HTTP ${res.statusCode}`);
              err.status = res.statusCode;
              err.body = json;
              return reject(err);
            }
            resolve(json);
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  get(p) { return this.request('GET', p); }
  del(p) { return this.request('DELETE', p, { body: { propagationPolicy: 'Foreground' } }); }

  // Server-side apply: the same thing `kubectl apply --server-side` does.
  apply(obj) {
    const p = resourcePath(obj.apiVersion, obj.kind, obj.metadata.namespace, obj.metadata.name);
    return this.request('PATCH', `${p}?fieldManager=k8s-playground&force=true`, {
      body: obj,
      contentType: 'application/apply-patch+yaml',
    });
  }

  remove(obj) {
    const p = resourcePath(obj.apiVersion, obj.kind, obj.metadata.namespace, obj.metadata.name);
    return this.del(p);
  }

  scale(ns, name, replicas) {
    return this.request('PATCH', `/apis/apps/v1/namespaces/${ns}/deployments/${name}/scale?fieldManager=k8s-playground`, {
      body: { spec: { replicas } },
      contentType: 'application/merge-patch+json',
    });
  }

  restart(ns, name) {
    // exactly what `kubectl rollout restart` does: bump a pod-template annotation
    return this.request('PATCH', `/apis/apps/v1/namespaces/${ns}/deployments/${name}?fieldManager=k8s-playground`, {
      body: { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': new Date().toISOString() } } } } },
      contentType: 'application/merge-patch+json',
    });
  }

  // `kubectl delete namespace <ns>`: everything inside is garbage-collected with it.
  deleteNamespace(ns) { return this.request('DELETE', `/api/v1/namespaces/${ns}`); }

  deletePod(ns, name) { return this.request('DELETE', `/api/v1/namespaces/${ns}/pods/${name}`); }

  logs(ns, pod, tail = 100) {
    return this.request('GET', `/api/v1/namespaces/${ns}/pods/${pod}/log?tailLines=${tail}&timestamps=false`, { raw: true, accept: 'text/plain' })
      .then((r) => r.text);
  }
}

// apiVersion + kind -> REST path. Covers everything we use in the workshop.
const KINDS = {
  Namespace: ['namespaces', false],
  Pod: ['pods', true],
  Service: ['services', true],
  ConfigMap: ['configmaps', true],
  Secret: ['secrets', true],
  ServiceAccount: ['serviceaccounts', true],
  PersistentVolumeClaim: ['persistentvolumeclaims', true],
  Deployment: ['deployments', true],
  ReplicaSet: ['replicasets', true],
  StatefulSet: ['statefulsets', true],
  DaemonSet: ['daemonsets', true],
  Job: ['jobs', true],
  CronJob: ['cronjobs', true],
  HorizontalPodAutoscaler: ['horizontalpodautoscalers', true],
  NetworkPolicy: ['networkpolicies', true],
  Ingress: ['ingresses', true],
  Role: ['roles', true],
  RoleBinding: ['rolebindings', true],
  ResourceQuota: ['resourcequotas', true],
  LimitRange: ['limitranges', true],
  PodDisruptionBudget: ['poddisruptionbudgets', true],
};

function resourcePath(apiVersion, kind, ns, name) {
  const k = KINDS[kind];
  if (!k) throw new Error(`Kind "${kind}" is not supported by the playground (use kubectl for this one).`);
  const [plural, namespaced] = k;
  const base = apiVersion.includes('/') ? `/apis/${apiVersion}` : `/api/${apiVersion}`;
  const nsPart = namespaced ? `/namespaces/${ns || 'default'}` : '';
  return `${base}${nsPart}/${plural}${name ? '/' + name : ''}`;
}

module.exports = { Kube, resourcePath, KINDS };
