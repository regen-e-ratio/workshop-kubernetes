/* K8s Playground — a step-by-step, YAML-first lab. Vanilla JS, no build step. */
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const api = async (method, url, body) => {
  const r = await fetch(url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
};
const store = {
  get(k, d) { try { const v = localStorage.getItem('kp2.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('kp2.' + k, JSON.stringify(v)); } catch {} },
};

const NS = 'workshop';
const S = {
  ns: store.get('ns', NS),
  state: null,
  templates: {},          // file -> original text
  buf: store.get('buf', {}),        // file -> the student's current text
  applied: store.get('applied', {}), // file -> text at the last successful Apply
  file: store.get('file', '00-namespace.yaml'),
  step: store.get('step', 0),
  maxStep: store.get('maxStep', 0),
  flags: store.get('flags', {}),
  showAll: store.get('showAll', false),
  tab: 'yours',
  selectedSvc: null,
  hpaHistory: [],
  podEls: new Map(),
  watchPrev: null,      // ref -> last outside change, to notice kubectl & co.
  myDeletes: new Map(), // ref -> when this page deleted it
  drawerPod: null,
};
const saveFlags = () => store.set('flags', S.flags);
const flag = (k, v = true) => { if (S.flags[k] !== v) { S.flags[k] = v; saveFlags(); } };

// ======================================================================
// The lab. Each step: what to read, the file to edit, tasks checked live
// against the cluster, notes on the YAML lines that matter, and which
// panels it unlocks.
// ======================================================================
const dep = (s, name = 'echo') => s.deployments.find((d) => d.name === name);
const svc = (s, name) => s.services.find((x) => x.name === name);
const readyEps = (x) => (x ? x.endpoints.filter((e) => e.ready).length : 0);
const bufHas = (file, re) => re.test(S.buf[file] ?? S.templates[file] ?? '');
const appliedHas = (file, re) => re.test(S.applied[file] ?? '');
// an experiment that happened once stays done, even after the cluster moves on
const seen = (k, cond) => !!S.flags[k] || (!!cond && (flag(k), true));
// "Show solution" for the Connect step: uncomment the QUOTES_ block (or add it if it's gone)
const QUOTES_BLOCK = `            - name: QUOTES_URL
              valueFrom: { configMapKeyRef: { name: quotes-config, key: url } }
            - name: QUOTES_USERNAME
              valueFrom: { configMapKeyRef: { name: quotes-config, key: username } }
            - name: QUOTES_PASSWORD
              valueFrom: { secretKeyRef: { name: quotes-secret, key: password } }
`;
function uncommentQuotes(t) {
  t = t.replace(/^(\s*)# ((- name: QUOTES_|  valueFrom: \{ (configMap|secret)KeyRef: \{ name: quotes-).*)$/gm, '$1$2');
  if (!/^\s+- name: QUOTES_PASSWORD/m.test(t)) t = t.replace(/^( +resources:)/m, QUOTES_BLOCK + '$1');
  return t;
}
const ORIGINAL_PW = 'pwFp0';

const STEPS = [
  {
    chapter: 'Set up', title: 'Create a namespace with kubectl', file: '00-namespace.yaml', unlock: ['nodes'], terminalOnly: true,
    intro: `<p>A namespace is a named area inside the cluster. Everything you create today goes in <code>workshop</code>. The file below is about the smallest Kubernetes object there is: an <code>apiVersion</code>, a <code>kind</code> and a <code>name</code>.</p>
      <p>Day to day you change a cluster with <b>kubectl</b>, the command-line client. This page is only a playground on top of the same Kubernetes API: it reads the cluster every second and shows what it finds. So create this first object from a terminal, in the repo folder, and watch the page notice.</p>
      <p>Then add a label from the terminal too (put your name after <code>owner=</code>), and look for it in <b>Cluster’s copy</b>.</p>`,
    cmds: ['kubectl apply -f manifests/00-namespace.yaml', 'kubectl get namespaces', 'kubectl label namespace workshop owner=your-name', 'kubectl get namespace workshop --show-labels'],
    tasks: [
      { t: 'kubectl apply: the page sees the new namespace', ok: (s) => s.namespaces.includes(NS) },
      { t: 'kubectl label: the label shows up here', ok: (s) => 'owner' in (s.namespaceLabels || {}) },
    ],
    notes: [
      { re: /^apiVersion:/, t: '<b>apiVersion + kind</b> tell the API server which type of object this is and which schema to check it against.' },
      { re: /^kind:/, t: '<b>kind: Namespace</b>. Every Kubernetes object has a kind: Pod, Deployment, Service…' },
      { re: /^\s+name:/, t: '<b>metadata.name</b> is how you, kubectl and other objects refer to it.' },
    ],
    watch: 'On the right: your cluster’s 3 nodes. Nothing runs on them yet. The Activity panel logs every change this page sees that it didn’t make itself.',
  },
  {
    chapter: 'Set up', title: 'Add configuration', file: '01-configmap.yaml', unlock: ['configmaps'],
    intro: `<p>A <b>ConfigMap</b> keeps configuration outside the container image, so one image can run with different settings in dev, staging and production.</p>
      <p>From here on you can use either tool. The <b>Apply</b> button makes the same API call as <code>kubectl apply</code>, and the Activity panel shows the kubectl command for everything you do on this page. Anything you do with kubectl shows up here too.</p>`,
    tasks: [{ t: 'Apply the ConfigMap', ok: (s) => s.configmaps.some((c) => c.name === 'echo-config') }],
    notes: [
      { re: /^\s+namespace:/, t: '<b>metadata.namespace</b> puts the object in your namespace.' },
      { re: /^data:/, t: '<b>data</b> is a plain map of strings. Our app will read <code>MESSAGE</code> from here in the next step.' },
    ],
    watch: 'Nothing visible happens in the cluster: a ConfigMap is just stored data until something uses it.',
  },
  {
    chapter: 'Deploy', title: 'Deploy the echo app', file: '02-deployment.yaml', unlock: ['pods', 'workloads', 'events'],
    intro: `<p>A <b>Deployment</b> says “I want 3 copies of this container running”. Kubernetes turns it into a <b>ReplicaSet</b>, which creates 3 <b>Pods</b>. The scheduler picks a node for each one, and the kubelet on that node starts it.</p>
      <p>This file is longer. Use the numbered notes below the editor to walk through it.</p>`,
    tasks: [
      { t: 'Apply the Deployment', ok: (s) => !!dep(s) },
      { t: 'All 3 pods are ready (green)', ok: (s) => (dep(s)?.ready || 0) >= 3 },
    ],
    notes: [
      { re: /^\s+replicas:/, t: '<b>replicas</b>: how many pods should exist. It’s a number, not an action. Kubernetes keeps making it true.' },
      { re: /^\s+matchLabels:/, t: '<b>selector</b>: which pods this Deployment owns: all pods labelled <code>app: echo</code>.' },
      { re: /^\s+labels:/, nth: 1, t: '<b>template labels</b>: every pod gets these. They must match the selector above.' },
      { re: /^\s+image:/, t: '<b>image</b>: the container to run. <code>imagePullPolicy: IfNotPresent</code> uses the copy already loaded on the nodes.' },
      { re: /configMapKeyRef:/, t: '<b>configMapKeyRef</b>: <code>MESSAGE</code> comes from the ConfigMap you just created.' },
      { re: /fieldRef:/, t: '<b>fieldRef</b> (Downward API): the pod learns its own name, node and IP. That is how a response tells you which pod answered.' },
      { re: /^\s+requests:/, t: '<b>resources.requests</b>: CPU and memory the scheduler reserves on a node. Autoscaling percentages are measured against it.' },
      { re: /readinessProbe:/, t: '<b>readinessProbe</b>: until <code>/readyz</code> answers, the pod gets no traffic.' },
      { re: /livenessProbe:/, t: '<b>livenessProbe</b>: if <code>/healthz</code> stops answering, the container is restarted.' },
    ],
    watch: 'Pods appear on the worker nodes: Pending → ContainerCreating → Running, then green once the readiness probe passes. The Events panel narrates it.',
  },
  {
    chapter: 'Deploy', title: 'Expose it with a Service', file: '03-service.yaml', unlock: ['services'],
    intro: `<p>Pods come and go, and each new pod gets a new IP. A <b>Service</b> gives them one stable name and virtual IP, and spreads traffic over every <b>ready</b> pod whose labels match its <code>selector</code>.</p>`,
    tasks: [
      { t: 'Apply the Service', ok: (s) => !!svc(s, 'echo') },
      { t: 'The Service has 3 ready endpoints', ok: (s) => readyEps(svc(s, 'echo')) >= 3 },
    ],
    notes: [
      { re: /^\s+selector:/, t: '<b>selector</b>: “send traffic to pods labelled <code>app: echo</code>”. No list of pods anywhere, just a query.' },
      { re: /^\s+port:/, t: '<b>port</b>: the port clients call on the Service (80).' },
      { re: /targetPort:/, t: '<b>targetPort</b>: where traffic goes inside the pod: the container port named <code>http</code> (8080).' },
    ],
    watch: 'A Service box appears with a line to each pod. Those lines are its endpoints.',
  },
  {
    chapter: 'Network', title: 'Call the Service', unlock: ['request'],
    intro: `<p>In the <b>Traffic</b> panel, press <b>Send 1 request</b> a few times. You call the Service, not a pod. Each answer says which pod handled it.</p>
      <p>Inside the cluster this Service is reachable at <code>http://echo.workshop.svc.cluster.local</code>: cluster DNS gives every Service a name.</p>`,
    tasks: [
      { t: 'Send a request', ok: () => (S.flags.answeredBy || []).length > 0 },
      { t: 'Get answers from at least 2 different pods', ok: () => (S.flags.answeredBy || []).length >= 2 },
    ],
    watch: 'A dot travels along the wire to the pod that answered.',
  },
  {
    chapter: 'Network', title: 'Reach it from your laptop', file: '04-service-nodeport.yaml', unlock: ['nodeport'],
    intro: `<p>The <code>echo</code> Service has a <b>ClusterIP</b>: only reachable from inside the cluster. A <b>NodePort</b> Service also opens a port on every node. The kind cluster forwards node port 30080 to your laptop.</p>
      <p>Apply it, then in a terminal run <code>curl http://localhost:30080</code> (on Windows: <code>curl.exe</code>).</p>`,
    tasks: [
      { t: 'Apply the NodePort Service', ok: (s) => svc(s, 'echo-public')?.type === 'NodePort' },
      { t: 'I ran curl http://localhost:30080 and got an answer', manual: 'nodeportCurl' },
    ],
    notes: [
      { re: /^\s+type:/, t: '<b>type: NodePort</b>. Other types: ClusterIP (the default) and LoadBalancer (asks a cloud for an external IP).' },
      { re: /nodePort:/, t: '<b>nodePort</b>: the port opened on every node, in the range 30000–32767.' },
    ],
    watch: 'Both Services point at the same pods: their selectors are the same.',
  },
  {
    chapter: 'Operate', title: 'Scale by editing the YAML', file: '02-deployment.yaml',
    intro: `<p>To change the cluster, change the YAML and apply it again. Kubernetes compares what you want with what exists and closes the gap.</p>
      <p>In the editor, change <code>replicas: 3</code> to <code>replicas: 5</code>. The left margin marks lines you changed since your last Apply. Then press <b>Apply</b>.</p>`,
    tasks: [
      { t: 'Change replicas to 5 in the editor', ok: () => bufHas('02-deployment.yaml', /^\s+replicas:\s*5\s*$/m) },
      { t: 'Apply it: 5 pods ready', ok: (s) => dep(s)?.replicas === 5 && dep(s)?.ready >= 5 },
    ],
    notes: [{ re: /^\s+replicas:/, t: '<b>replicas</b>: the only line to change. Same as <code>kubectl scale deployment/echo --replicas=5</code>, except now the file stays the source of truth.' }],
    watch: 'Two new pods; once ready, the Service connects to them by itself.',
  },
  {
    chapter: 'Operate', title: 'Self-healing', file: '02-deployment.yaml', unlock: ['poddelete', 'chaos'],
    intro: `<p>You declared 5 pods. Now make reality disagree:</p>
      <ul><li><b>Delete a pod</b>: click it in the cluster view, then <b>Delete pod</b>.</li>
      <li><b>Crash a container</b>: send a request with path <code>/crash</code>.</li>
      <li><b>Fail readiness</b>: send <code>/toggle-ready</code>. The pod keeps running but stops getting traffic.</li></ul>`,
    tasks: [
      { t: 'Delete a pod: the ReplicaSet makes a new one', ok: () => !!S.flags.killedPod },
      { t: 'Crash a container: the kubelet restarts it (↻)', ok: (s) => s.pods.some((p) => p.restarts > 0) },
      { t: 'Make a pod not ready: its line turns dashed', ok: (s) => s.services.some((x) => x.endpoints.some((e) => !e.ready)) },
    ],
    notes: [
      { re: /readinessProbe:/, t: '<b>readinessProbe</b> failing → removed from the Service endpoints, not restarted.' },
      { re: /livenessProbe:/, t: '<b>livenessProbe</b> failing (or the process exiting) → container restarted in place.' },
    ],
    watch: 'A deleted pod comes back with a new name and IP. A crashed one keeps its name and its restart counter goes up.',
  },
  {
    chapter: 'Operate', title: 'Load-balancing under load', unlock: ['load'],
    intro: `<p>Start a load test on path <code>/</code> and look at how the requests spread over the pods.</p>
      <p>Then tick <b>reuse connections</b> and run it again. Why does it get lumpy? kube-proxy balances <i>connections</i>, not requests.</p>`,
    tasks: [
      { t: 'Run a load test', ok: (s) => (s.load?.done || 0) > 100 || !!S.flags.loadRan },
      { t: 'Run it again with keep-alive', ok: (s) => (s.load?.opts?.keepAlive && s.load.done > 100) || !!S.flags.keepAliveRan },
    ],
    watch: 'The bars show requests answered per pod.',
  },
  {
    chapter: 'Release', title: 'Change the configuration', file: '01-configmap.yaml', unlock: ['restart'],
    intro: `<p>Edit <code>MESSAGE</code> in the ConfigMap and apply it. Then send a request. Still the old message?</p>
      <p>Environment variables are read when a container <i>starts</i>, so running pods keep the old value. Press <b>restart</b> under Workloads (that is <code>kubectl rollout restart</code>) and try again.</p>`,
    tasks: [
      { t: 'Change MESSAGE and apply', ok: (s) => { const m = s.configmaps.find((c) => c.name === 'echo-config')?.data?.MESSAGE; return m != null && m !== 'Hello from Kubernetes!'; } },
      { t: 'Restart the Deployment', ok: () => !!S.flags.restarted },
      { t: 'A response shows your new message', ok: (s) => { const m = s.configmaps.find((c) => c.name === 'echo-config')?.data?.MESSAGE; return !!m && S.flags.lastMessage === m && m !== 'Hello from Kubernetes!'; } },
    ],
    notes: [{ re: /MESSAGE:/, t: '<b>MESSAGE</b>: change the text between the quotes.' }],
    watch: 'Restarting replaces every pod one by one: a rolling update with no change in the image.',
  },
  {
    chapter: 'Release', title: 'Roll out version 2', file: '02-deployment.yaml', solution: 'extras/echo-v2.yaml',
    intro: `<p>Ship a new version. In the Deployment, set <code>VERSION</code> to <code>"v2"</code> and <code>COLOR</code> to <code>"#f59e0b"</code>.</p>
      <p>Start a load test first (Traffic panel), then <b>Apply</b>. A new ReplicaSet scales up one pod at a time while the old one scales down, with no failed requests.</p>`,
    tasks: [
      { t: 'Set VERSION to "v2" in the editor', ok: () => bufHas('02-deployment.yaml', /name:\s*VERSION\s*\n\s*value:\s*["']?v2/) },
      { t: 'Apply it: every pod runs v2', ok: (s) => { const d = dep(s); return d?.version === 'v2' && d.updated === d.replicas && d.ready >= d.replicas && s.pods.filter((p) => p.deployment === 'echo' && p.status !== 'Terminating').every((p) => p.version === 'v2'); } },
    ],
    notes: [
      { re: /maxSurge:/, t: '<b>maxSurge: 1</b>: at most one extra pod during the rollout.' },
      { re: /maxUnavailable:/, t: '<b>maxUnavailable: 0</b>: never fewer ready pods than <code>replicas</code>. That is what makes it zero-downtime.' },
      { re: /name:\s*VERSION/, t: '<b>VERSION</b>: changing anything under <code>template</code> creates a new ReplicaSet: a new revision.' },
      { re: /name:\s*COLOR/, t: '<b>COLOR</b>: the pods’ colour in the cluster view, so you can watch v1 turn into v2.' },
    ],
    watch: 'Under Workloads: the new ReplicaSet (rev 2+) grows while the old one shrinks. Undo with kubectl rollout undo deployment/echo -n workshop.',
  },
  {
    chapter: 'Connect', title: 'Deploy a second service', file: '08-quotes.yaml', unlock: ['secrets'],
    intro: `<p>Real applications are many services calling each other. Meet <b>quotes</b>, service B. Soon <b>echo</b> (service A, the one you call) will ask quotes for a quote and put it in its answer.</p>
      <p>quotes only answers a caller that sends the right username and password. It reads which ones to accept from a <b>ConfigMap</b> and a <b>Secret</b>, which don’t exist yet. Apply it anyway and see what Kubernetes does.</p>`,
    tasks: [
      { t: 'Apply quotes: a Deployment and a Service', ok: (s) => !!dep(s, 'quotes') && !!svc(s, 'quotes') },
      { t: 'Its pods can’t start: CreateContainerConfigError', ok: (s) => seen('cfgErr', s.pods.some((p) => p.deployment === 'quotes' && p.status === 'CreateContainerConfigError')) },
    ],
    notes: [
      { re: /^\s+image:/, t: '<b>image</b>: the same image as echo. <code>MODE: quotes</code> makes it play service B.' },
      { re: /configMapKeyRef:/, t: '<b>configMapKeyRef</b>: the value of key <code>username</code> in ConfigMap <code>quotes-config</code>.' },
      { re: /secretKeyRef:/, t: '<b>secretKeyRef</b>: the same, from a Secret. Inside the container it is just an environment variable.' },
      { re: /^kind: Service/, t: '<b>Service quotes</b>: gives the quotes pods the DNS name <code>quotes</code>. That is the name echo will call.' },
    ],
    cmds: ['kubectl -n workshop get pods -l app=quotes', 'kubectl -n workshop describe pods -l app=quotes'],
    watch: 'Two quotes pods appear but never start. Click one: the pod panel says why, in the cluster’s own words. The kubelet keeps retrying.',
  },
  {
    chapter: 'Connect', title: 'Add a ConfigMap and a Secret', file: '09-quotes-config.yaml',
    intro: `<p>Settings go in a <b>ConfigMap</b>. Sensitive values such as passwords go in a <b>Secret</b>: access to Secrets can be restricted separately (RBAC), their values are hidden from <code>kubectl describe</code>, and the cluster can encrypt them on disk.</p>
      <p>Apply the file. You don’t need to touch quotes: the kubelet retries, finds the values and starts the pods. Then open <b>Cluster’s copy</b>: your <code>stringData</code> became <code>data</code>, base64-encoded. Decode it in a terminal. Base64 is an encoding, not encryption: anyone allowed to read the Secret can read the password.</p>
      <p><i>This password is fake and sits in git only to keep the lab short. Real secrets stay out of git.</i></p>`,
    tasks: [
      { t: 'Apply the ConfigMap and the Secret', ok: (s) => s.configmaps.some((c) => c.name === 'quotes-config') && (s.secrets || []).some((x) => x.name === 'quotes-secret') },
      { t: 'The quotes pods start by themselves: 2 ready', ok: (s) => (dep(s, 'quotes')?.ready || 0) >= 2 },
      { t: 'Call quotes yourself (Traffic → quotes): 401, it doesn’t know you', ok: () => !!S.flags.quotes401 },
    ],
    notes: [
      { re: /^kind: ConfigMap/, t: '<b>ConfigMap</b>: values that are fine to read and to commit.' },
      { re: /^\s+url:/, t: '<b>url</b>: <code>http://quotes</code>. Inside the namespace, cluster DNS resolves a Service by its name.' },
      { re: /^kind: Secret/, t: '<b>Secret</b>: same idea as a ConfigMap, for sensitive values.' },
      { re: /^stringData:/, t: '<b>stringData</b>: write the plain value. The API server stores it base64-encoded under <code>data</code>. Compare in Cluster’s copy.' },
    ],
    cmds: ["kubectl -n workshop get secret quotes-secret -o yaml", "kubectl -n workshop get secret quotes-secret -o jsonpath='{.data.password}' | base64 -d"],
    watch: 'The quotes pods go from CreateContainerConfigError to Running without you touching them: the kubelet retried.',
  },
  {
    chapter: 'Connect', title: 'Connect echo to quotes', file: '02-deployment.yaml', fix: uncommentQuotes,
    intro: `<p>Give echo the three values it needs. In the Deployment, find the commented block under <code>env</code> and uncomment its 6 lines (delete the <code># </code> at the start of each). Then <b>Apply</b>.</p>
      <p>The new echo pods start with <code>QUOTES_URL</code>, <code>QUOTES_USERNAME</code> and <code>QUOTES_PASSWORD</code> in their environment. A request now goes: you → Service echo → an echo pod → Service quotes → a quotes pod.</p>`,
    tasks: [
      { t: 'Uncomment the QUOTES_ lines in the editor', ok: () => bufHas('02-deployment.yaml', /^\s+- name: QUOTES_PASSWORD/m) },
      { t: 'Apply it: the rollout finishes', ok: (s) => { const d = dep(s); return !!d?.envNames?.includes('QUOTES_PASSWORD') && d.updated === d.replicas && d.ready >= d.replicas; } },
      { t: 'Send a request to echo: the answer includes a quote', ok: () => !!S.flags.gotQuote },
    ],
    notes: [
      { re: /QUOTES_URL/, t: '<b>QUOTES_URL</b>, from the ConfigMap: where quotes lives.' },
      { re: /QUOTES_USERNAME/, t: '<b>QUOTES_USERNAME</b>, from the ConfigMap: who echo says it is.' },
      { re: /QUOTES_PASSWORD/, t: '<b>QUOTES_PASSWORD</b>, from the Secret. echo and quotes read the same Secret, so they agree… as long as both read it at the same time.' },
    ],
    watch: 'Each request lights up an echo pod and the quotes pod it called. The answer says which quotes pod sent the quote.',
  },
  {
    chapter: 'Connect', title: 'Change the password', file: '09-quotes-config.yaml',
    intro: `<p>Passwords get changed (“rotated”). Change <code>password</code> in the Secret, apply, and send a request to echo. Still working?</p>
      <p>Yes: both services read the password when their container <i>started</i>. Now restart <b>echo</b> only (Workloads → restart). echo now sends the new password, quotes still expects the old one, and echo answers <b>502</b>. Restart <b>quotes</b> as well, and it works again.</p>
      <p>Secrets mounted as files instead of environment variables do get updated in running pods, after a minute or so, but the app still has to re-read them. Real rotations accept both passwords for a while.</p>`,
    tasks: [
      { t: 'Change the password and apply', ok: (s) => { const fp = (s.secrets || []).find((x) => x.name === 'quotes-secret')?.fp?.password; return !!fp && !!S.flags[ORIGINAL_PW] && fp !== S.flags[ORIGINAL_PW]; } },
      { t: 'Restart echo only: echo answers 502 (quotes said 401)', ok: () => !!S.flags.rotate502 },
      { t: 'Restart quotes too: the quotes are back', ok: () => !!S.flags.rotateFixed },
    ],
    notes: [{ re: /^\s+password:/, t: '<b>password</b>: change the text between the quotes.' }],
    cmds: ['kubectl -n workshop rollout restart deployment/echo', 'kubectl -n workshop rollout restart deployment/quotes'],
    watch: 'While echo restarts, some answers have quotes and some are 502: old echo pods still send the old password.',
  },
  {
    chapter: 'Scale', title: 'Experiment with CPU and memory', file: '02-deployment.yaml', unlock: ['resources'],
    intro: `<p>Each container states the CPU and memory it needs, under <code>resources</code>:</p>
      <ul><li><b>requests</b>: what the scheduler reserves. A pod only goes on a node where its requests fit.</li>
      <li><b>limits</b>: the most it may use, enforced by the kernel. Over the <b>CPU</b> limit, a container is slowed down (throttled). Over the <b>memory</b> limit, it is killed (OOMKilled): memory can’t be taken back.</li></ul>
      <p>Try all three. Each experiment is an edit to the <code>resources</code> block plus Apply, or a request from the Traffic panel:</p>
      <ol><li><b>CPU</b>: send <code>/work?ms=100</code> (100 ms of CPU) and note <code>tookMs</code>. Set <code>limits.cpu: 100m</code>, apply, and send it again.</li>
      <li><b>Memory</b>: send <code>/alloc?mb=30</code>, which fits. Then <code>/alloc?mb=200</code>, far past the 128Mi limit. The kernel kills the container, sometimes just after the answer got out.</li>
      <li><b>Scheduling</b>: set both <code>requests.memory</code> and <code>limits.memory</code> to <code>64Gi</code>, more than any node has, and apply.</li></ol>
      <p>Finally put the original values back (CPU 100m / 500m, memory 32Mi / 128Mi) and apply, ready for the autoscaling steps.</p>`,
    tasks: [
      { t: 'At limits.cpu 100m, /work?ms=100 takes over 500 ms', ok: () => !!S.flags.cpuThrottled },
      { t: 'A container is OOMKilled, and restarted', ok: (s) => seen('oom', s.pods.some((p) => p.lastReason === 'OOMKilled' || p.status === 'OOMKilled')) },
      { t: 'A pod can’t be scheduled: it stays Pending', ok: (s) => seen('unsched', s.pods.some((p) => p.status === 'Unschedulable')) },
      { t: 'Back to the original values: all pods ready', ok: (s) => { const d = dep(s); const r = d?.res; return !!r && r.cpuReqM === 100 && r.cpuLimM === 500 && Math.round(r.memReqMi) === 32 && Math.round(r.memLimMi) === 128 && d.updated === d.replicas && d.ready >= d.replicas; } },
    ],
    notes: [
      { re: /^\s+requests:/, t: '<b>requests</b>: reserved for the pod on its node. Too big, and no node can take it.' },
      { re: /^\s+limits:/, t: '<b>limits</b>: the ceiling. <code>cpu: 500m</code> is half a CPU, so a 100 ms job takes at least 200 ms. At <code>100m</code> it takes a full second.' },
      { re: /^\s+memory: 128Mi/, t: '<b>limits.memory</b>: go over it and the kernel kills the container. echo uses 50–90 MB on its own.' },
    ],
    cmds: ['kubectl -n workshop top pods', 'kubectl -n workshop describe pod <pod-name>    # Last State: Terminated, Reason: OOMKilled', 'kubectl -n workshop get events --field-selector reason=FailedScheduling'],
    watch: 'Each pod shows two bars against its limits: CPU on top, memory below. An OOMKilled pod keeps its name and its restart counter goes up. A pod that fits no node waits above the nodes, and the old pods keep serving meanwhile (maxUnavailable: 0).',
  },
  {
    chapter: 'Scale', title: 'Define an SLO', file: '07-slo.yaml', unlock: ['slo'],
    intro: `<p>An <b>SLO</b> (service level objective) is a measurable promise about a service. Ours: <i>95% of requests to echo are answered within 500 ms, and at most 1% fail, judged over the last 30 seconds.</i></p>
      <p>It’s configuration, so it’s YAML. Apply it: the <b>SLO</b> panel appears and judges every load test against it from now on.</p>`,
    tasks: [{ t: 'Apply the SLO', ok: (s) => !!s.slo }],
    notes: [
      { re: /^\s+service:/, t: '<b>service</b>: which Service the promise is about.' },
      { re: /latencyPercentile:/, t: '<b>latencyPercentile: 95</b>: look at the 95th percentile (p95), not the average. Averages hide the slow requests users notice.' },
      { re: /latencyThresholdMs:/, t: '<b>latencyThresholdMs: 500</b>: p95 must stay at or under 500 ms.' },
      { re: /maxErrorRatePercent:/, t: '<b>maxErrorRatePercent: 1</b>: at most 1% of requests may fail.' },
      { re: /windowSeconds:/, t: '<b>windowSeconds: 30</b>: judged over a rolling 30-second window. Real SLOs use days or weeks; 30 s keeps the lab fast.' },
    ],
    watch: 'Nothing changes in the cluster: like any ConfigMap it is just stored data. The playground reads it and does the judging.',
  },
  {
    chapter: 'Scale', title: 'Break the SLO with fixed replicas', file: '02-deployment.yaml',
    intro: `<p>First, no autoscaling. Pretend you sized echo for a quiet day: set <code>replicas: 1</code> and apply. (If you created an HPA earlier, delete it first: open <code>05-hpa.yaml</code> and press Delete.)</p>
      <p>Then in Traffic press <b>Use the SLO load test</b> and <b>Start load</b>: 8 requests/s, each needing 100 ms of CPU. The pod is capped at half a CPU, so it can serve about 5 per second. Requests queue up, p95 climbs past 500 ms and the SLO turns red. Once it’s red, press <b>Stop</b>.</p>`,
    tasks: [
      { t: 'Set replicas to 1 and apply, with no HPA', ok: (s) => dep(s)?.replicas === 1 && s.hpas.length === 0 },
      { t: 'Run the SLO load test', ok: () => !!S.flags.sloLoad },
      { t: 'The SLO is violated', ok: () => !!S.flags.sloBroken },
    ],
    notes: [
      { re: /^\s+replicas:/, t: '<b>replicas: 1</b>: a fixed capacity. However busy it gets, Kubernetes keeps exactly one pod.' },
      { re: /^\s+limits:/, t: '<b>limits.cpu: 500m</b>: each pod may use at most half a CPU. That caps one pod at about 5 of these requests per second.' },
    ],
    watch: 'In the SLO panel the p95 line climbs over the dashed 500 ms line, and “still waiting” requests pile up. The pod’s CPU bar is pinned at its limit.',
  },
  {
    chapter: 'Scale', title: 'Meet the SLO with an HPA', file: '05-hpa.yaml', unlock: ['hpa'],
    intro: `<p>Same load, but now a <b>HorizontalPodAutoscaler</b> chooses <code>replicas</code>, based on CPU measured as a percentage of <code>resources.requests.cpu</code>.</p>
      <p>Apply the HPA, then start the <b>SLO load test</b> again. Usually it starts the same way, with 1 pod and latency climbing. Then CPU passes the 50% target, the HPA adds pods, the queue drains and the SLO turns green. (If the pod was still busy from the last test, the HPA may add pods before the load even starts, and the SLO stays green throughout.) Compare both runs at the bottom of the SLO panel.</p>`,
    tasks: [
      { t: 'Apply the HPA', ok: (s) => s.hpas.length > 0 },
      { t: 'Run the SLO load test with the HPA', ok: () => !!S.flags.sloLoadHpa },
      { t: 'The HPA scaled echo past 3 pods', ok: (s) => s.hpas.some((h) => h.current > 3) },
      { t: 'The SLO is met again', ok: () => !!S.flags.sloFixed },
    ],
    notes: [
      { re: /scaleTargetRef:/, t: '<b>scaleTargetRef</b>: the Deployment whose <code>replicas</code> the HPA will change.' },
      { re: /minReplicas:/, t: '<b>minReplicas / maxReplicas</b>: the range it may choose from. Ten pods can serve about 50 of these requests per second.' },
      { re: /averageUtilization:/, t: '<b>averageUtilization: 50</b>: aim for 50% of the 100m CPU request per pod, leaving headroom before latency suffers.' },
      { re: /stabilizationWindowSeconds:/, t: '<b>stabilizationWindowSeconds</b>: wait this long before scaling <i>down</i>, to avoid flapping (default 300 s).' },
    ],
    watch: 'Autoscaling chart: CPU (orange) rises above the dashed target, then pods (green) step up. Metrics lag 15–60 s on a real cluster, which is why the SLO is broken for a while first.',
  },
  {
    chapter: 'Bonus', title: 'Debug a broken Service', file: 'extras/broken-selector.yaml', unlock: ['all'],
    intro: `<p>Apply this Service and send it a request (pick <code>echo-broken</code> in the Traffic panel). It fails. Find out why in the YAML, fix it and apply again.</p>`,
    tasks: [
      { t: 'Apply the broken Service', ok: (s) => !!svc(s, 'echo-broken') },
      { t: 'Fix it: it has ready endpoints', ok: (s) => readyEps(svc(s, 'echo-broken')) > 0 },
    ],
    notes: [{ re: /^\s+app:/, t: 'Compare this <b>selector</b> with the pod labels. One character is wrong.' }],
    watch: 'A Service with zero endpoints is drawn in red.',
  },
  {
    chapter: 'Bonus', title: 'Lock it down with a NetworkPolicy', file: '06-networkpolicy.yaml', unlock: ['all'],
    intro: `<p>Only pods labelled <code>role: frontend</code> (and the playground) may reach echo. Test from a client pod:</p>
      <p><code>kubectl apply -f manifests/extras/curl-client.yaml</code><br><code>kubectl -n workshop exec curl -- curl -s -m 3 http://echo</code><br>then remove the label with <code>kubectl -n workshop label pod curl role-</code> and try again.</p>`,
    tasks: [{ t: 'Apply the NetworkPolicy', ok: (s) => s.netpols.length > 0 }],
    notes: [
      { re: /podSelector:/, t: '<b>podSelector</b>: which pods this policy protects.' },
      { re: /ingress:/, t: '<b>ingress.from</b>: who may connect. Once a policy selects a pod, everything not listed is denied.' },
    ],
    watch: 'Needs a network plugin that enforces policies (kind does).',
  },
  {
    chapter: 'Challenge', title: 'The cheapest setup that meets the SLO', file: '02-deployment.yaml', unlock: ['challenge', 'resources', 'hpa', 'slo'],
    intro: `<p>Final challenge. Everyone in the room gets the same 4-minute load: requests to <code>/work?ms=50</code>, quiet at first, ramping up to a peak of 30 per second, then quiet again. Your job: <b>meet the SLO for the least money</b>.</p>
      <ul><li><b>Pass</b>: over the whole run, p95 latency ≤ 500 ms and at most 1% errors: the same promise as your SLO from step 17.</li>
      <li><b>Cost</b>: you pay for what you <i>reserve</i>, not what you use. Every pod behind Service echo is billed for each second it sits on a node, at max(request, limit): $0.04 per vCPU-hour, $0.005 per GiB-hour. A container without a limit is billed like a whole node.</li>
      <li><b>Cap</b>: at most 2 vCPU reserved at any moment, and no changes during the run (the HPA may scale, you may not).</li></ul>
      <p>Your knobs: <code>replicas</code> and the <code>resources</code> block here, and the HPA in <code>05-hpa.yaml</code> (min, max, target, scaling behaviour), or no HPA at all. Apply, wait until the pods are ready, press <b>Run the challenge</b>. Then try to beat yourself. The cheapest passing run in the room wins.</p>`,
    tasks: [
      { t: 'Finish a challenge run', ok: () => !!S.flags.chRan },
      { t: 'Pass the SLO', ok: () => !!S.flags.chPass },
      { t: 'Pass for under $50/month: fixed replicas can’t, a well-tuned HPA can', ok: () => !!S.flags.chCheap },
    ],
    notes: [
      { re: /^\s+replicas:/, t: '<b>replicas</b>: fixed capacity, billed all 4 minutes. Ignored while an HPA manages echo.' },
      { re: /^\s+requests:/, t: '<b>requests</b>: the HPA’s percentages are of <code>requests.cpu</code>. A smaller request makes the same load look busier.' },
      { re: /^\s+limits:/, t: '<b>limits.cpu</b>: how fast one pod works. Each request is 50 ms of CPU; one pod handles one request at a time, so more than 1 CPU is wasted. You pay for the larger of request and limit.' },
      { re: /^\s+memory: 128Mi/, t: '<b>limits.memory</b>: cheap, but too low and the pod is OOMKilled, and errors fail the SLO.' },
    ],
    watch: 'The Challenge panel bills you live: reserved vCPU against the cap, the cost so far, and the latency so far. Each finished run is added to your attempts, with the setup you used.',
  },
];

// Panels unlocked by every step up to the furthest one reached.
function features() {
  if (S.showAll) return new Set(['all']);
  const f = new Set();
  STEPS.slice(0, S.maxStep + 1).forEach((st) => (st.unlock || []).forEach((u) => f.add(u)));
  return f;
}
const has = (feat) => { const f = features(); return f.has('all') || f.has(feat); };

// ======================================================================
// Stepper + step card
// ======================================================================
function stepDone(st, s) {
  if (!s) return false;
  return st.tasks.every((t) => taskOk(t, s));
}
function taskOk(t, s) {
  if (t.manual) return !!S.flags['manual.' + t.manual];
  try { return !!t.ok(s); } catch { return false; }
}

function renderStepper() {
  const s = S.state;
  const chapters = [];
  STEPS.forEach((st, i) => {
    let c = chapters.find((x) => x.name === st.chapter);
    if (!c) chapters.push((c = { name: st.chapter, steps: [] }));
    c.steps.push(i);
  });
  $('#stepper').innerHTML = chapters.map((c) => `
    <div class="chapter ${c.steps.includes(S.step) ? 'current' : ''}">
      <span class="chapter-name">${esc(c.name)}</span>
      <div class="pills">${c.steps.map((i) => {
        const st = STEPS[i];
        // once earned, a step stays ticked: later steps (the HPA!) legitimately change replicas
        if (s?.namespacePhase === 'Active' && Date.now() > (S.ignoreTicksUntil || 0) && stepDone(st, s)) flag('done.' + i);
        const done = !!S.flags['done.' + i];
        return `<button class="pill ${i === S.step ? 'active' : ''} ${done ? 'done' : ''} ${i > S.maxStep ? 'ahead' : ''}" data-step="${i}" title="${i + 1}. ${esc(st.title)}">${done ? '✓' : i + 1}</button>`;
      }).join('')}</div>
    </div>`).join('');
}
$('#stepper').addEventListener('click', (e) => {
  const b = e.target.closest('[data-step]');
  if (b) goStep(Number(b.dataset.step));
});

function goStep(i) {
  i = Math.max(0, Math.min(STEPS.length - 1, i));
  S.step = i;
  S.maxStep = Math.max(S.maxStep, i);
  store.set('step', S.step);
  store.set('maxStep', S.maxStep);
  const st = STEPS[i];
  if (st.file) openFile(st.file);
  setTab('yours');
  renderStepCard(true);
  renderStepper();
  applyGates();
  renderEditorDecor();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderStepCard(full = false) {
  const st = STEPS[S.step];
  const s = S.state;
  if (full) {
    $('#step-eyebrow').textContent = `${st.chapter} · step ${S.step + 1} of ${STEPS.length}`;
    $('#step-title').textContent = st.title;
    $('#step-intro').innerHTML = st.intro;
    $('#step-watch').innerHTML = st.watch ? `<b>Watch:</b> ${esc(st.watch)}` : '';
    $('#btn-prev').disabled = S.step === 0;
    $('#btn-next').hidden = S.step === STEPS.length - 1;
    $('#btn-solution').hidden = !st.solution && !st.fix;
    $('#step-cmds').innerHTML = st.cmds
      ? `<div class="cmds-h">In your terminal, from the repo folder</div>${st.cmds.map((c) => `<div class="cmd-line"><code>${esc(c)}</code><button class="copy" data-copy="${esc(c)}" title="Copy to clipboard">copy</button></div>`).join('')}`
      : '';
  }
  renderApplyBar();
  $('#step-tasks').innerHTML = st.tasks.map((t, i) => {
    const ok = s && taskOk(t, s);
    const box = t.manual
      ? `<input type="checkbox" data-manual="${esc(t.manual)}" ${ok ? 'checked' : ''} aria-label="${esc(t.t)}" />`
      : `<span class="tick" aria-hidden="true">${ok ? '✓' : ''}</span>`;
    return `<li class="${ok ? 'ok' : ''}">${box}<span>${esc(t.t)}</span></li>`;
  }).join('');
  const done = stepDone(st, s);
  $('#btn-next').classList.toggle('primary', done);
  $('#btn-next').classList.toggle('pulse', done);
  $('#step-card').classList.toggle('complete', done);
}
$('#step-tasks').addEventListener('change', (e) => {
  const m = e.target.dataset.manual;
  if (m) { flag('manual.' + m, e.target.checked); renderStepCard(); renderStepper(); }
});
$('#step-cmds').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = 'copied'; }
  catch { b.textContent = 'select it'; }
  setTimeout(() => (b.textContent = 'copy'), 1500);
});
$('#btn-prev').addEventListener('click', () => goStep(S.step - 1));
$('#btn-next').addEventListener('click', () => goStep(S.step + 1));

// Show or hide panels for the current unlocks; flash panels that just appeared.
const seenFeatures = new Set(store.get('seenFeatures', []));
function applyGates() {
  for (const el of $$('.gated')) {
    const f = el.dataset.feature;
    const show = has(f);
    if (show && el.hidden && !seenFeatures.has(f)) {
      el.classList.add('just-unlocked');
      setTimeout(() => el.classList.remove('just-unlocked'), 2400);
      seenFeatures.add(f);
      store.set('seenFeatures', [...seenFeatures]);
    }
    el.hidden = !show;
  }
  $('#ns-wrap').hidden = !S.showAll;
  $('#legend').hidden = !has('pods');
  renderPresets();
}
$('#show-all').checked = S.showAll;
$('#show-all').addEventListener('change', (e) => {
  S.showAll = e.target.checked;
  store.set('showAll', S.showAll);
  applyGates();
  if (S.state) render();
});

// ======================================================================
// YAML editor: highlighting, line numbers, change markers and step notes
// ======================================================================
function openFile(file) {
  if (S.file && S.file !== file) S.buf[S.file] = $('#yaml').value;
  S.file = file;
  store.set('file', file);
  $('#yaml').value = S.buf[file] ?? S.templates[file] ?? '';
  $('#yaml').scrollTop = 0;
  $('#file-select').value = file;
  renderApplyBar();
  renderEditorDecor();
}
// Step 1 is done from a terminal, so the page hides its own Apply button there.
// The simulator has no real API for kubectl to talk to, so it keeps the button.
function renderApplyBar() {
  const st = STEPS[S.step];
  const termOnly = !!st.terminalOnly && S.file === st.file;
  const mock = !!S.state?.cluster?.mock;
  $('#btn-apply').hidden = $('#btn-delete').hidden = termOnly && !mock;
  $('#apply-hint').innerHTML = !termOnly ? esc(`kubectl apply -f manifests/${S.file}`)
    : mock ? 'Simulator: there is no real cluster for kubectl here, so press Apply instead. For the label, add <code>labels: { owner: you }</code> under <code>metadata</code>.'
    : 'Run this one from your terminal (see the commands above). The Apply button is back from step 2.';
}
function onEdit() {
  S.buf[S.file] = $('#yaml').value;
  store.set('buf', S.buf);
  renderEditorDecor();
  renderStepCard();
}
$('#file-select').addEventListener('change', (e) => { openFile(e.target.value); if (S.tab === 'live') loadLive(); });
$('#yaml').addEventListener('input', onEdit);
$('#yaml').addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const ta = e.target, s = ta.selectionStart;
    ta.setRangeText('  ', s, ta.selectionEnd, 'end');
    onEdit();
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') applyYaml(false);
});
$('#yaml').addEventListener('scroll', syncScroll);
new ResizeObserver(syncScroll).observe($('#yaml'));
function syncScroll() {
  const ta = $('#yaml');
  $('#yaml-hl code').style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
  $('#gutter').style.transform = `translateY(${-ta.scrollTop}px)`;
}

// --- highlighting (line-based; good enough for Kubernetes manifests) ---
const isNum = (t) => /^[-+]?(\d[\d_]*(\.\d*)?([eE][-+]?\d+)?|0x[\da-fA-F]+|\.inf|\.nan)$/.test(t);
const isBool = (t) => /^(true|false|null|~|yes|no|on|off)$/i.test(t);
const span = (cls, t) => `<span class="${cls}">${esc(t)}</span>`;
function scalar(t, key) {
  const core = t.trim();
  if (!core) return esc(t);
  const at = t.indexOf(core);
  let cls = 'y-str';
  if (key === 'kind' || key === 'apiVersion') cls = 'y-kind';
  else if (isNum(core)) cls = 'y-num';
  else if (isBool(core)) cls = 'y-bool';
  return esc(t.slice(0, at)) + span(cls, core) + esc(t.slice(at + core.length));
}
function splitComment(v) {
  let q = null;
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === '#' && (i === 0 || /\s/.test(v[i - 1]))) return [v.slice(0, i), v.slice(i)];
  }
  return [v, ''];
}
const FLOW = /("(?:[^"\\]|\\.)*"?|'[^']*'?)|([{}\[\],])|([^\s{}\[\],:"'][^{}\[\],:]*?)(\s*:)(?=\s|[{}\[\],]|$)|([^{}\[\],"']+)/g;
function value(v, key) {
  const [body, comment] = splitComment(v);
  const t = body.trim();
  let out;
  if (/^[|>][-+]?\d*$/.test(t)) out = esc(body.replace(t, '')) + span('y-punc', t);
  else if (/^["']/.test(t)) { const at = body.indexOf(t); out = esc(body.slice(0, at)) + span('y-str', t) + esc(body.slice(at + t.length)); }
  else if (/^[{\[]/.test(t)) out = body.replace(FLOW, (m, str, punc, k, colon, plain) => (str ? span('y-str', str) : punc ? span('y-punc', punc) : k ? span('y-key', k) + span('y-punc', colon) : scalar(plain)));
  else out = scalar(body, key);
  return out + (comment ? span('y-com', comment) : '');
}
function highlightLines(text) {
  let block = -1;
  return text.split('\n').map((line) => {
    const indent = line.match(/^\s*/)[0].length;
    if (block >= 0) {
      if (line.trim() === '' || indent > block) return span('y-str', line);
      block = -1;
    }
    if (/^(---|\.\.\.)(\s|$)/.test(line)) return span('y-doc', line);
    const [, sp, dashes, rest] = line.match(/^(\s*)((?:-(?:\s+|$))*)(.*)$/);
    const out = esc(sp) + (dashes ? span('y-punc', dashes) : '');
    if (rest.startsWith('#')) return out + span('y-com', rest);
    const kv = rest.match(/^("[^"]*"|'[^']*'|[^\s#'"{\[][^:#]*?)(\s*:)(\s+|$)(.*)$/);
    if (kv) {
      const [, k, colon, gap, v] = kv;
      if (/^[|>][-+]?\d*\s*(#.*)?$/.test(v.trim())) block = indent + dashes.length;
      return out + span('y-key', k) + span('y-punc', colon) + esc(gap) + value(v, k);
    }
    return out + value(rest);
  });
}

// --- which lines changed since the last Apply (LCS over lines) ---
function changedLines(now, base) {
  const a = now.split('\n'), b = base.split('\n');
  const n = a.length, m = b.length;
  if (n * m > 400000) return new Set();
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const changed = new Set();
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) changed.add(i++);
    else j++;
  }
  while (i < n) changed.add(i++);
  return changed;
}

// --- notes: find the line each note of the current step points at ---
function noteLines(text) {
  const st = STEPS[S.step];
  if (!st.notes || (st.file && st.file !== S.file)) return [];
  const lines = text.split('\n');
  return st.notes.map((note, k) => {
    let seen = 0, line = -1;
    for (let i = 0; i < lines.length; i++) if (note.re.test(lines[i]) && seen++ === (note.nth || 0)) { line = i; break; }
    return { ...note, line, n: k + 1 };
  });
}

function renderEditorDecor() {
  const text = $('#yaml').value;
  const base = S.applied[S.file];
  const changed = base != null ? changedLines(text, base) : new Set();
  const notes = noteLines(text);
  const noteAt = new Map(notes.filter((n) => n.line >= 0).map((n) => [n.line, n]));
  const lines = highlightLines(text);
  $('#yaml-hl code').innerHTML = lines.map((h, i) => `<div class="ln${changed.has(i) ? ' chg' : ''}${noteAt.has(i) ? ' noted' : ''}${i === S.flashLine ? ' flash' : ''}">${h || ' '}</div>`).join('') + '<div class="ln"> </div>';
  $('#gutter').innerHTML = lines.map((_, i) => {
    const n = noteAt.get(i);
    return `<div class="g${changed.has(i) ? ' chg' : ''}">${n ? `<button class="badge" data-note="${n.n}" title="Note ${n.n}">${n.n}</button>` : `<span>${i + 1}</span>`}</div>`;
  }).join('') + '<div class="g"></div>';

  // sync status
  const edited = text !== (S.templates[S.file] ?? text);
  let status;
  if (base == null) status = `<span class="dot info"></span> Not applied yet${edited ? ' · edited' : ''}`;
  else if (text === base) status = `<span class="dot ok"></span> The cluster has this version (you applied it)`;
  else status = `<span class="dot warn"></span> <b>${changed.size} changed line${changed.size === 1 ? '' : 's'}</b> since your last Apply. The cluster doesn’t know yet: press Apply.`;
  $('#sync-status').innerHTML = status;
  $('#btn-revert').disabled = !edited;

  // notes list
  $('#notes').innerHTML = notes.length
    ? `<li class="notes-h">What to look at in this file</li>` + notes.map((n) => `<li data-note="${n.n}" class="${n.line < 0 ? 'missing' : ''}"><span class="badge">${n.n}</span><span>${n.t}${n.line < 0 ? ' <i>(line not found: did you edit it away?)</i>' : ''}</span></li>`).join('')
    : '';
  syncScroll();
}
function jumpToNote(k) {
  const n = noteLines($('#yaml').value).find((x) => x.n === k);
  if (!n || n.line < 0) return;
  const ta = $('#yaml');
  const lh = parseFloat(getComputedStyle(ta).lineHeight);
  ta.scrollTop = Math.max(0, n.line * lh - ta.clientHeight / 3);
  S.flashLine = n.line;
  renderEditorDecor();
  $$('#notes li').forEach((li) => li.classList.toggle('active', Number(li.dataset.note) === k));
  clearTimeout(S.flashTimer);
  S.flashTimer = setTimeout(() => { S.flashLine = null; renderEditorDecor(); }, 1600);
}
$('#notes').addEventListener('click', (e) => { const li = e.target.closest('[data-note]'); if (li) jumpToNote(Number(li.dataset.note)); });
$('#gutter').addEventListener('click', (e) => { const b = e.target.closest('[data-note]'); if (b) jumpToNote(Number(b.dataset.note)); });

$('#btn-revert').addEventListener('click', () => {
  $('#yaml').value = S.templates[S.file] ?? '';
  onEdit();
  toast(`Reverted ${S.file} to the original`);
});
$('#btn-solution').addEventListener('click', () => {
  const st = STEPS[S.step];
  if (st.fix) {
    if (S.file !== st.file) openFile(st.file);
    $('#yaml').value = st.fix($('#yaml').value);
    onEdit();
    return toast('Done. The changed lines are marked in the margin. Press Apply.');
  }
  const sol = st.solution;
  if (!sol || !S.templates[sol]) return;
  $('#yaml').value = S.templates[sol];
  onEdit();
  toast('Loaded the solution. Lines that differ from what you applied are marked.');
});

async function applyYaml(del) {
  const yaml = $('#yaml').value;
  const cmd = `kubectl ${del ? 'delete' : 'apply'} -f manifests/${S.file}`;
  try {
    const res = await api('POST', del ? '/api/delete' : '/api/apply', { yaml, ns: S.ns });
    const ok = res.every((r) => r.ok);
    if (ok && !del) S.applied[S.file] = yaml;
    if (ok && del) delete S.applied[S.file];
    if (del) res.forEach((r) => S.myDeletes.set(r.ref, Date.now()));
    store.set('applied', S.applied);
    activity(cmd, res.map((r) => `${r.ref.toLowerCase()} ${r.ok ? (del ? 'deleted' : 'configured') : '✗ ' + r.msg}`).join('\n'), ok);
    toast(ok ? `${del ? 'Deleted' : 'Applied'} ${res.map((r) => r.ref).join(', ')}` : res.find((r) => !r.ok).msg, !ok);
    renderEditorDecor();
    refresh();
    if (S.tab === 'live') setTimeout(loadLive, 600);
  } catch (e) {
    activity(cmd, e.message, false);
    toast(e.message, true);
  }
}
$('#btn-apply').addEventListener('click', () => applyYaml(false));
$('#btn-delete').addEventListener('click', () => applyYaml(true));

// --- "Cluster's copy": what the API server stored ---
function setTab(tab) {
  S.tab = tab;
  $$('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $('#pane-yours').hidden = tab !== 'yours';
  $('#pane-live').hidden = tab !== 'live';
  if (tab === 'live') loadLive();
}
$$('.tab').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
async function loadLive() {
  try {
    const res = await api('POST', '/api/live', { yaml: $('#yaml').value, ns: S.ns });
    const rows = [];
    res.forEach((r, i) => {
      if (i) rows.push({ t: '---', tag: 'sep' });
      rows.push({ t: `# ${r.ref}${r.found ? ': as stored in the cluster' : ': not in the cluster. Apply it first.'}`, tag: 'sep' });
      if (r.found) rows.push(...r.lines);
    });
    const hl = highlightLines(rows.map((r) => r.t).join('\n'));
    const keep = $('#live-view').scrollTop;
    $('#live-view code').innerHTML = hl.map((h, i) => `<div class="ln tag-${rows[i].tag}">${h || ' '}</div>`).join('');
    $('#live-gutter').innerHTML = rows.map((r, i) => `<div class="g tag-${r.tag}"><span>${i + 1}</span></div>`).join('');
    $('#live-view').scrollTop = keep;
    syncLiveScroll();
  } catch (e) {
    $('#live-view code').textContent = e.message;
  }
}
function syncLiveScroll() { $('#live-gutter').style.transform = `translateY(${-$('#live-view').scrollTop}px)`; }
$('#live-view').addEventListener('scroll', syncLiveScroll);

// ======================================================================
// Activity, toast, polling
// ======================================================================
function activity(cmd, result, ok = true, extra = '') {
  const box = $('#activity');
  if (box.querySelector('.muted')) box.innerHTML = '';
  const el = document.createElement('div');
  el.className = `a ${ok ? 'ok' : 'err'} ${extra}`;
  el.innerHTML = `<div class="cmd">${esc(cmd)}</div>${result ? `<div class="res">${esc(result)}</div>` : ''}`;
  box.prepend(el);
  while (box.children.length > 40) box.lastChild.remove();
}
let toastTimer;
function toast(msg, err) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast ${err ? 'err' : ''}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3500);
}

let inflight = false;
let liveTick = 0;
async function refresh() {
  if (inflight) return;
  inflight = true;
  try {
    S.state = await api('GET', `/api/state?ns=${encodeURIComponent(S.ns)}`);
    render();
    if (S.tab === 'live' && ++liveTick % 3 === 0) loadLive();
  } catch {
    $('#chip-mode').textContent = 'disconnected';
    $('#chip-mode').className = 'chip warn';
  } finally {
    inflight = false;
  }
}

function render() {
  const s = S.state;
  const l = s.load;
  if (l && l.done > 100) { flag('loadRan'); if (l.opts.keepAlive) flag('keepAliveRan'); }
  trackSlo(s);
  noticeChanges(s);
  const sec = (s.secrets || []).find((x) => x.name === 'quotes-secret');
  if (sec?.fp?.password && !S.flags[ORIGINAL_PW]) flag(ORIGINAL_PW, sec.fp.password);
  renderHeader(s);
  renderTopology(s);
  if (has('workloads')) renderWorkloads(s);
  if (has('request')) renderTrafficTargets(s);
  if (has('load')) renderLoad(l);
  if (has('slo')) renderSlo(s);
  if (has('hpa')) renderHpa(s);
  if (has('challenge')) renderChallenge(s);
  if (has('events')) renderEvents(s);
  renderStepCard();
  renderStepper();
  if (S.drawerPod) renderDrawer();
  renderApplyBar();
}

// The page polls the API every second. Anything that changed since the last poll and
// wasn't done by this page (managedFields tell us who) is logged as an outside change.
function noticeChanges(s) {
  const now = new Map((s.changes || []).map((c) => [c.ref, c]));
  const prev = S.watchPrev;
  S.watchPrev = now;
  if (!prev || Date.now() < (S.ignoreTicksUntil || 0)) return;
  const mine = (c) => c.manager === 'k8s-playground';
  for (const [ref, c] of now) {
    if (mine(c)) continue;
    const p = prev.get(ref);
    if (!p) external(`${ref} created by ${c.by}`);
    else if (p.at !== c.at || p.manager !== c.manager) external(`${ref} changed by ${c.by}`);
  }
  const nsRef = `Namespace/${S.ns}`;
  for (const ref of prev.keys()) {
    if (now.has(ref) || Date.now() - (S.myDeletes.get(ref) || 0) < 15000) continue;
    if (ref !== nsRef && s.namespacePhase !== 'Active') continue; // the namespace is going; its contents go with it
    external(`${ref} deleted`);
  }
}
function external(what) {
  activity(`👀 ${what}`, 'Seen through the Kubernetes API. This page didn’t do it.', true, 'ext');
  toast(`Cluster changed outside this page: ${what}`);
  const topo = $('.topo-card');
  topo.classList.remove('ext-flash');
  void topo.offsetWidth;
  topo.classList.add('ext-flash');
}

function renderHeader(s) {
  const c = s.cluster;
  $('#chip-context').textContent = `context: ${c.context}`;
  $('#chip-mode').textContent = c.mock ? 'simulator' : c.inCluster ? 'running in-cluster' : 'via kubeconfig';
  $('#chip-mode').className = `chip ${c.mock ? 'warn' : 'ok'}`;
  $('#chip-version').textContent = c.version || '';
  $('#chip-metrics').textContent = s.metricsAvailable ? 'metrics ✓' : 'metrics-server missing';
  $('#chip-metrics').className = `chip ${s.metricsAvailable ? 'ok' : 'warn'}`;
  const sel = $('#ns-select');
  const list = [...new Set([...s.namespaces, S.ns])];
  if (sel.dataset.list !== list.join()) {
    sel.innerHTML = list.map((n) => `<option ${n === S.ns ? 'selected' : ''}>${esc(n)}</option>`).join('');
    sel.dataset.list = list.join();
  }
  $('#traffic-route').textContent = c.inCluster ? 'straight through kube-proxy' : c.mock ? 'simulated' : 'via the API server’s proxy';
}
$('#ns-select').addEventListener('change', (e) => {
  S.ns = e.target.value;
  store.set('ns', S.ns);
  S.podEls.clear();
  $('#nodes').innerHTML = '';
  S.hpaHistory = [];
  refresh();
});

// ======================================================================
// Cluster view
// ======================================================================
function podClass(p) {
  if (p.status === 'Terminating') return 'st-gone';
  if (/Err|Crash|BackOff|Unschedulable|Fail|OOM/.test(p.status)) return 'st-bad';
  if (p.status === 'Running') return p.ready ? 'st-ok' : 'st-warn';
  return 'st-info';
}
const short = (name, d) => (d && name.startsWith(d + '-') ? name.slice(d.length + 1) : name);

function renderTopology(s) {
  const hits = s.hits || {};
  const showSvc = has('services') || has('request');
  $('#svc-row').innerHTML = (showSvc ? s.services : []).map((x) => {
    const ready = readyEps(x);
    const ports = x.ports.map((p) => `${p.port}→${p.targetPort}${p.nodePort ? ` · node:${p.nodePort}` : ''}`).join(', ');
    return `<div class="svc ${ready ? '' : 'empty'} ${S.selectedSvc === x.name ? 'selected' : ''}" data-svc="${esc(x.name)}">
      <div class="kind">Service · ${esc(x.type)}</div>
      <div class="name">${esc(x.name)}</div>
      <div class="meta">${esc(x.clusterIP)} · ${esc(ports)}</div>
      <div class="meta">selector: ${esc(Object.entries(x.selector).map(([k, v]) => `${k}=${v}`).join(',') || '—')}</div>
      <div class="ep ${ready ? '' : 'muted'}">${ready}/${x.endpoints.length} endpoints ready</div>
    </div>`;
  }).join('');

  const nodesEl = $('#nodes');
  const ordered = [...s.nodes].sort((a, b) => (a.roles.includes('control-plane') ? 1 : 0) - (b.roles.includes('control-plane') ? 1 : 0) || a.name.localeCompare(b.name));
  for (const n of ordered) {
    let el = nodesEl.querySelector(`[data-node="${CSS.escape(n.name)}"]`);
    if (!el) {
      el = document.createElement('div');
      el.className = `node ${n.roles.includes('control-plane') ? 'cp' : ''}`;
      el.dataset.node = n.name;
      el.innerHTML = `<div class="node-h"><b></b><span class="muted"></span></div><div class="node-cpu"><i></i></div><div class="pods"></div><div class="empty-node">no pods here</div>`;
      nodesEl.appendChild(el);
    }
    el.querySelector('b').textContent = n.name;
    const cpuPct = n.usage ? Math.round((n.usage.cpuM / n.cpuM) * 100) : null;
    el.querySelector('.node-h .muted').textContent = `${n.roles.join(',') || 'worker'} · ${n.ip || ''}${cpuPct != null ? ` · cpu ${cpuPct}%` : ''}${n.ready ? '' : ' · NotReady'}`;
    el.querySelector('.node-cpu i').style.width = `${Math.min(100, cpuPct || 0)}%`;
  }
  [...nodesEl.children].forEach((el) => { if (!s.nodes.some((n) => n.name === el.dataset.node)) el.remove(); });

  const seen = new Set();
  for (const p of s.pods) {
    seen.add(p.name);
    let el = S.podEls.get(p.name);
    const parent = p.node ? nodesEl.querySelector(`[data-node="${CSS.escape(p.node)}"] .pods`) || nodesEl.querySelector('.node .pods') : $('#unsched .pods');
    if (!parent) continue;
    if (!el) {
      el = document.createElement('div');
      el.className = 'pod';
      el.dataset.pod = p.name;
      el.innerHTML = `<div class="pn"><i class="dot"></i><span class="nm"></span></div><div class="pm"><span class="st"></span><span class="ip"></span></div><div class="cpu"><i></i><b></b></div><div class="mem" hidden><i></i></div><span class="hits"></span>`;
      S.podEls.set(p.name, el);
    }
    if (el.parentElement !== parent) parent.appendChild(el);
    el.className = `pod ${podClass(p)} ${hits[p.name] ? 'hot' : ''}`;
    el.style.setProperty('--c', p.color || '#4f7cff');
    el.querySelector('.nm').textContent = short(p.name, p.deployment);
    el.title = `${p.name}\n${p.image || ''}\nversion ${p.version || '?'}\nclick for details`;
    el.querySelector('.st').textContent = `${p.status}${p.restarts ? ` ↻${p.restarts}` : ''}${p.lastReason === 'OOMKilled' && p.status !== 'OOMKilled' ? ' (OOM)' : ''}${p.version ? ` · ${p.version}` : ''}`;
    el.querySelector('.ip').textContent = p.ip || '';
    const lim = p.cpuLimM || p.cpuReqM * 2 || 1000;
    const cpu = p.usage?.cpuM ?? 0;
    const bar = el.querySelector('.cpu i');
    bar.style.width = `${Math.min(100, (cpu / lim) * 100)}%`;
    bar.style.background = p.cpuReqM && cpu > p.cpuReqM ? 'var(--warn)' : 'var(--ok)';
    el.querySelector('.cpu b').style.left = p.cpuReqM ? `${(p.cpuReqM / lim) * 100}%` : '-10px';
    el.querySelector('.cpu').title = p.usage ? `CPU ${Math.round(cpu)}m (request ${p.cpuReqM}m, limit ${p.cpuLimM}m) · mem ${Math.round(p.usage.memMi)}Mi` : 'no metrics';
    const memEl = el.querySelector('.mem');
    memEl.hidden = !has('resources');
    if (!memEl.hidden) {
      const mem = p.usage?.memMi ?? 0, mlim = p.memLimMi || 512;
      const frac = Math.min(1, mem / mlim);
      memEl.querySelector('i').style.width = `${frac * 100}%`;
      memEl.querySelector('i').style.background = frac > 0.8 ? 'var(--bad)' : frac > 0.6 ? 'var(--warn)' : 'var(--info)';
      memEl.title = p.usage ? `memory ${Math.round(mem)}Mi of a ${p.memLimMi ? Math.round(p.memLimMi) + 'Mi limit' : 'no limit'} (request ${Math.round(p.memReqMi || 0)}Mi)` : 'no metrics';
    }
    el.querySelector('.hits').textContent = hits[p.name] ? `${hits[p.name]} req` : '';
  }
  for (const [name, el] of S.podEls) if (!seen.has(name)) { el.remove(); S.podEls.delete(name); }
  nodesEl.querySelectorAll('.node').forEach((n) => (n.querySelector('.empty-node').style.display = n.querySelector('.pod') ? 'none' : ''));
  $('#unsched').hidden = !$('#unsched .pod');

  let empty = $('#topo .topo-empty');
  let msg = '';
  if (s.namespacePhase === 'Terminating') msg = `Namespace <code>${esc(S.ns)}</code> is being deleted. Wait until this message disappears before applying it again.`;
  else if (!s.namespaces.includes(S.ns)) msg = `These are your cluster’s nodes. Namespace <code>${esc(S.ns)}</code> doesn’t exist yet.`;
  else if (!s.pods.length && !s.services.length) {
    const by = (s.changes || []).find((c) => c.ref === `Namespace/${S.ns}`);
    msg = `Namespace <code>${esc(S.ns)}</code> exists and is empty.${by && by.manager !== 'k8s-playground' ? ` Last changed by <b>${esc(by.by)}</b>, not by this page: it only watches the API.` : ''}`;
  }
  if (msg) {
    if (!empty) { empty = document.createElement('div'); empty.className = 'topo-empty'; $('#topo').appendChild(empty); }
    empty.innerHTML = msg;
  } else if (empty) empty.remove();

  requestAnimationFrame(() => drawWires(s));
}

function drawWires(s) {
  const box = $('#topo').getBoundingClientRect();
  const hits = s.hits || {};
  let out = '';
  for (const x of s.services) {
    const se = $(`#svc-row [data-svc="${CSS.escape(x.name)}"]`);
    if (!se) continue;
    const sr = se.getBoundingClientRect();
    const x1 = sr.left + sr.width / 2 - box.left, y1 = sr.bottom - box.top;
    for (const ep of x.endpoints) {
      const pe = S.podEls.get(ep.pod);
      if (!pe || !pe.isConnected) continue;
      const pr = pe.getBoundingClientRect();
      const x2 = pr.left + pr.width / 2 - box.left, y2 = pr.top - box.top;
      const my = (y1 + y2) / 2;
      const d = `M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`;
      const hot = ep.ready && hits[ep.pod];
      out += `<path class="wire ${ep.ready ? '' : 'notready'} ${hot ? 'hot' : ''}" d="${d}"/>`;
      if (hot) {
        const n = Math.min(4, Math.ceil(hits[ep.pod] / 5));
        for (let i = 0; i < n; i++) out += `<circle r="3" class="packet"><animateMotion dur="0.7s" begin="-${(i * 0.18).toFixed(2)}s" repeatCount="indefinite" path="${d}"/></circle>`;
      }
    }
  }
  $('#wires').innerHTML = out;
}
window.addEventListener('resize', () => S.state && drawWires(S.state));

$('#svc-row').addEventListener('click', (e) => {
  const el = e.target.closest('[data-svc]');
  if (!el || !has('request')) return;
  S.selectedSvc = el.dataset.svc;
  $('#svc-select').value = S.selectedSvc;
  renderPorts();
  render();
});
$('#nodes').addEventListener('click', (e) => {
  const el = e.target.closest('[data-pod]');
  if (!el) return;
  S.drawerPod = el.dataset.pod;
  S.drawerLogs = null;
  $('#drawer').hidden = false;
  renderDrawer();
  loadLogs();
});

// ---- pod drawer ----
function renderDrawer() {
  const p = S.state?.pods.find((x) => x.name === S.drawerPod);
  $('#drawer-title').textContent = `Pod ${S.drawerPod}`;
  if (!p) {
    $('#drawer-body').innerHTML = `<p class="muted">This pod is gone. Kubernetes doesn’t bring pods back: the ReplicaSet makes <i>new</i> ones, with new names and IPs.</p>`;
    return;
  }
  const labels = Object.entries(p.labels).map(([k, v]) => `<span class="tag">${esc(k)}=${esc(v)}</span>`).join('');
  $('#drawer-body').innerHTML = `
    <dl class="kv">
      <dt>status</dt><dd>${esc(p.status)} ${p.ready ? '(ready)' : '(not ready)'}</dd>
      <dt>node</dt><dd>${esc(p.node || '—')}</dd>
      <dt>pod IP</dt><dd>${esc(p.ip || '—')}</dd>
      <dt>image</dt><dd>${esc(p.image || '—')}</dd>
      <dt>version</dt><dd>${esc(p.version || '—')}</dd>
      <dt>owner</dt><dd>${esc(p.replicaset ? `ReplicaSet/${p.replicaset}` : '— (bare pod)')}</dd>
      <dt>restarts</dt><dd>${p.restarts}</dd>
      ${p.message ? `<dt>why</dt><dd class="why">${esc(p.message)}</dd>` : ''}
      ${p.lastReason ? `<dt>last exit</dt><dd>${esc(p.lastReason)}${p.lastExitCode != null ? ` (exit code ${p.lastExitCode})` : ''}${p.lastReason === 'OOMKilled' ? ': it used more memory than its limit' : ''}</dd>` : ''}
      <dt>cpu</dt><dd>${p.usage ? `${Math.round(p.usage.cpuM)}m used / ` : ''}${p.cpuReqM}m requested / ${p.cpuLimM || '—'}m limit</dd>
      <dt>memory</dt><dd>${p.usage ? `${Math.round(p.usage.memMi)}Mi used / ` : ''}${Math.round(p.memReqMi || 0)}Mi requested / ${p.memLimMi ? Math.round(p.memLimMi) + 'Mi' : 'no'} limit</dd>
      <dt>labels</dt><dd class="tags">${labels}</dd>
    </dl>
    ${has('poddelete') ? `<div class="row gap"><button class="btn danger" id="d-del">Delete pod</button><button class="btn ghost" id="d-logs">Refresh logs</button></div>` : `<div class="row gap"><button class="btn ghost" id="d-logs">Refresh logs</button></div>`}
    <div class="sub-h">logs · kubectl logs ${esc(p.name)} -n ${esc(S.ns)}</div>
    <pre class="logs">${esc(S.drawerLogs ?? 'loading…')}</pre>`;
  const del = $('#d-del');
  if (del) del.onclick = async () => {
    try {
      await api('POST', '/api/pod/delete', { ns: S.ns, name: p.name });
      activity(`kubectl -n ${S.ns} delete pod ${p.name}`, `pod "${p.name}" deleted`);
      flag('killedPod');
      refresh();
    } catch (e) { toast(e.message, true); }
  };
  $('#d-logs').onclick = loadLogs;
}
async function loadLogs() {
  try { S.drawerLogs = (await api('GET', `/api/logs?ns=${S.ns}&pod=${S.drawerPod}`)).text || '(empty)'; }
  catch (e) { S.drawerLogs = e.message; }
  renderDrawer();
}
$('#drawer-close').addEventListener('click', () => { $('#drawer').hidden = true; S.drawerPod = null; });

// ======================================================================
// Workloads
// ======================================================================
function renderWorkloads(s) {
  const parts = s.deployments.map((d) => {
    const rss = s.replicasets.filter((r) => r.deployment === d.name && (r.replicas > 0 || r.ready > 0)).sort((a, b) => b.revision - a.revision);
    const hpa = s.hpas.find((h) => h.targetName === d.name);
    return `<div class="wl">
      <div class="wl-h">
        <span class="kind">Deployment</span><span class="name">${esc(d.name)}</span>
        <span class="swatch" style="background:${esc(d.color || '#4f7cff')}"></span><span class="muted small">${esc(d.version || '')} · ${esc(d.image)}</span>
        <span class="grow"></span>
        <span class="replicas" title="ready / desired (spec.replicas)">${d.ready}/${d.replicas} ready</span>
        ${has('restart') ? `<button class="btn small ghost" data-restart="${esc(d.name)}" title="kubectl rollout restart">restart</button>` : ''}
      </div>
      <div class="rs-list">${rss.map((r, i) => `<div class="${i === 0 ? 'cur' : ''}"><span class="swatch" style="background:${esc(r.color || '#4f7cff')}"></span> ReplicaSet ${esc(r.name)} · rev ${esc(r.revision)} · ${r.ready}/${r.replicas} ready${i === 0 ? '' : ' (old)'}</div>`).join('')}</div>
      ${has('resources') && d.res ? `<div class="muted small mono">resources · cpu ${d.res.cpuReqM}m request / ${d.res.cpuLimM || '—'}m limit · memory ${Math.round(d.res.memReqMi)}Mi request / ${d.res.memLimMi ? Math.round(d.res.memLimMi) + 'Mi' : '—'} limit</div>` : ''}
      ${hpa ? `<div class="muted small">⚡ the HPA <b>${esc(hpa.name)}</b> now sets replicas (${hpa.min}–${hpa.max})</div>` : ''}
    </div>`;
  });
  const extras = [];
  if (s.configmaps.length) extras.push(`<div class="tags"><span class="muted small">ConfigMaps:</span>${s.configmaps.map((c) => `<span class="tag" title="${esc(JSON.stringify(c.data, null, 1))}">${esc(c.name)}</span>`).join('')}</div>`);
  if (s.secrets?.length) extras.push(`<div class="tags"><span class="muted small">Secrets:</span>${s.secrets.map((x) => `<span class="tag" title="keys: ${esc(x.keys.join(', '))} (values not shown)">🔒 ${esc(x.name)}</span>`).join('')}</div>`);
  if (s.netpols.length) extras.push(`<div class="tags"><span class="muted small">NetworkPolicies:</span>${s.netpols.map((n) => `<span class="tag">${esc(n.name)}</span>`).join('')}</div>`);
  const bare = s.pods.filter((p) => !p.replicaset);
  if (bare.length) extras.push(`<div class="tags"><span class="muted small">Bare pods (nobody recreates these):</span>${bare.map((p) => `<span class="tag">${esc(p.name)}</span>`).join('')}</div>`);
  if (s.errors?.length) extras.push(`<div class="banner">${s.errors.map(esc).join('<br>')}</div>`);
  if (!s.metricsAvailable) extras.push(`<div class="banner">metrics-server is not installed, so CPU bars and the HPA have no data.</div>`);
  $('#workloads').innerHTML = parts.join('') + extras.join('') || '<span class="muted small">No Deployments yet.</span>';
}
$('#workloads').addEventListener('click', async (e) => {
  const r = e.target.closest('[data-restart]');
  if (!r) return;
  try {
    await api('POST', '/api/restart', { ns: S.ns, name: r.dataset.restart });
    activity(`kubectl -n ${S.ns} rollout restart deployment/${r.dataset.restart}`, `deployment.apps/${r.dataset.restart} restarted`);
    flag('restarted');
    refresh();
  } catch (err) { toast(err.message, true); }
});

// ======================================================================
// Traffic + load
// ======================================================================
function renderPresets() {
  const ps = ['/'];
  if (has('load')) ps.push('/work?ms=100');
  if (has('chaos')) ps.push('/toggle-ready', '/crash');
  if (has('resources')) ps.push('/alloc?mb=30', '/alloc?mb=200');
  const titles = { '/toggle-ready': 'Flip readiness on whichever pod answers', '/crash': 'Crash whichever pod answers', '/work?ms=100': 'Burn 100 ms of CPU, then answer', '/alloc?mb=30': 'Hold 30 MB of memory for 15 s', '/alloc?mb=200': 'Hold 200 MB of memory for 15 s: past the 128Mi limit' };
  $('#presets').innerHTML = ps.map((p) => `<button data-p="${p}" title="${titles[p] || ''}">${p}</button>`).join('');
}
$('#presets').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) $('#path').value = b.dataset.p; });

function renderTrafficTargets(s) {
  const sel = $('#svc-select');
  const names = s.services.map((x) => x.name);
  if (sel.dataset.list !== names.join()) {
    if (!S.selectedSvc || !names.includes(S.selectedSvc)) S.selectedSvc = names.includes('echo') ? 'echo' : names[0];
    sel.innerHTML = names.length ? names.map((n) => `<option ${n === S.selectedSvc ? 'selected' : ''}>${esc(n)}</option>`).join('') : '<option value="">(no services yet)</option>';
    sel.dataset.list = names.join();
    renderPorts();
  }
}
function renderPorts() {
  const x = S.state?.services.find((v) => v.name === S.selectedSvc);
  $('#port-select').innerHTML = (x?.ports || []).map((p) => `<option value="${p.port}">${p.port}</option>`).join('');
}
$('#svc-select').addEventListener('change', (e) => { S.selectedSvc = e.target.value; renderPorts(); render(); });
$('#conc').addEventListener('input', (e) => ($('#conc-val').textContent = e.target.value));
$('#rps').addEventListener('input', (e) => ($('#rps-val').textContent = Number(e.target.value) ? `${e.target.value} req/s` : 'off — as fast as possible'));

function target() {
  let path = $('#path').value.trim() || '/';
  if (!path.startsWith('/')) path = '/' + path;
  return { ns: S.ns, service: S.selectedSvc, port: Number($('#port-select').value) || 80, path };
}
function curlFor(t) {
  const c = S.state?.cluster;
  if (c?.inCluster || c?.mock) return `curl http://${t.service}.${t.ns}.svc.cluster.local${t.port === 80 ? '' : ':' + t.port}${t.path}`;
  return `kubectl get --raw "/api/v1/namespaces/${t.ns}/services/${t.service}:${t.port}/proxy${t.path}"`;
}
$('#btn-send').addEventListener('click', async () => {
  const t = target();
  if (!t.service) return toast('Create a Service first', true);
  $('#single-status').textContent = 'sending…';
  try {
    const r = await api('POST', '/api/request', t);
    if (r.ok && r.pod) {
      const seen = new Set(S.flags.answeredBy || []);
      seen.add(r.pod);
      flag('answeredBy', [...seen].slice(-20));
      if (r.body?.message != null && t.path === '/') flag('lastMessage', r.body.message);
    }
    trackResponse(t, r);
    $('#single-status').textContent = `${r.status || 'ERR'} · ${Math.round(r.ms)} ms${r.pod ? ' · answered by ' + r.pod : ''}${r.upstream ? ' → ' + r.upstream : ''}`;
    $('#response').textContent = r.ok ? JSON.stringify(r.body, null, 2) : r.error || (typeof r.body === 'string' ? r.body : JSON.stringify(r.body, null, 2));
    activity(curlFor(t), r.ok ? `200 OK from ${r.pod}${r.upstream ? ` (quote from ${r.upstream})` : ''}` : `${r.status} ${r.error || (typeof r.body === 'object' && r.body?.error) || ''}`, r.ok);
    refresh();
  } catch (e) {
    $('#single-status').textContent = e.message;
  }
});

function trackResponse(t, r) {
  const b = r.body && typeof r.body === 'object' ? r.body : {};
  if (t.service === 'quotes' && r.status === 401) flag('quotes401');
  if (r.ok && b.quote) { flag('gotQuote'); if (S.flags.rotate502) flag('rotateFixed'); }
  if (r.status === 502 && /401/.test(b.error || '')) {
    const fp = (S.state?.secrets || []).find((x) => x.name === 'quotes-secret')?.fp?.password;
    if (S.flags[ORIGINAL_PW] && fp && fp !== S.flags[ORIGINAL_PW]) flag('rotate502');
  }
  const lim = dep(S.state || { deployments: [] })?.res?.cpuLimM || 1000;
  if (r.ok && t.path.startsWith('/work') && (b.tookMs ?? r.ms) > 500 && lim <= 200) flag('cpuThrottled');
}

$('#btn-slo-preset').addEventListener('click', () => {
  $('#svc-select').value = S.selectedSvc = S.state?.slo?.cfg?.service || 'echo';
  renderPorts();
  $('#path').value = '/work?ms=100';
  $('#conc').value = 50; $('#conc-val').textContent = '50';
  $('#rps').value = 8; $('#rps-val').textContent = '8 req/s';
  $('#duration').value = 180;
  $('#keepalive').checked = false;
  toast('SLO load test set: /work?ms=100 at 8 req/s for 180 s. Press Start load.');
});
$('#btn-load').addEventListener('click', async () => {
  const t = target();
  if (!t.service) return toast('Create a Service first', true);
  const opts = { ...t, concurrency: Number($('#conc').value), durationSec: Number($('#duration').value) || 30, rps: Number($('#rps').value), keepAlive: $('#keepalive').checked };
  await api('POST', '/api/load', opts);
  activity(`hey -c ${opts.concurrency} -z ${opts.durationSec}s ${opts.rps ? `-q ${opts.rps / opts.concurrency} ` : ''}${opts.keepAlive ? '' : '-disable-keepalive '}${curlFor(t).replace(/^curl |^kubectl get --raw /, '')}`, 'load started');
  refresh();
});
$('#btn-stop').addEventListener('click', async () => { await api('POST', '/api/load/stop'); refresh(); });

function renderLoad(l) {
  $('#btn-stop').disabled = !l?.running;
  $('#btn-load').textContent = l?.running ? 'Restart load' : 'Start load';
  if (!l) { $('#load-stats').innerHTML = ''; $('#dist').innerHTML = ''; drawLoadChart(null); return; }
  $('#load-stats').innerHTML = [[l.rps, 'req/s'], [l.p50 ?? '—', 'p50 ms'], [l.p95 ?? '—', 'p95 ms'], [l.errors, 'errors']]
    .map(([v, k]) => `<div class="stat"><b>${v}</b><span>${k}</span></div>`).join('') +
    `<div class="muted small" style="grid-column:1/-1">${l.running ? '● running' : '■ finished'} · ${l.done} requests in ${l.elapsed.toFixed(0)} s · ${esc(l.opts.path)} ×${l.opts.concurrency}${l.opts.rps ? ` @ ${l.opts.rps} req/s` : ''}${l.opts.keepAlive ? ' · keep-alive' : ''}${l.lastError ? ` · last error: ${esc(l.lastError)}` : ''}</div>`;
  const entries = Object.entries(l.perPod).sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...entries.map((e) => e[1]));
  const color = (name) => S.state.pods.find((p) => p.name === name)?.color || '#64748b';
  $('#dist').innerHTML = entries.slice(0, 12).map(([pod, n]) =>
    `<div class="bar"><span class="lbl" title="${esc(pod)}">${esc(short(pod, 'echo'))}</span><span class="trk"><i style="width:${(n / max) * 100}%;background:${esc(color(pod))}"></i></span><span class="n">${n}</span></div>`).join('');
  drawLoadChart(l);
}

// ---- tiny canvas charts ----
function setupCanvas(c) {
  const dpr = window.devicePixelRatio || 1;
  const w = c.clientWidth, h = c.clientHeight || Number(c.getAttribute('height'));
  if (c.width !== w * dpr) { c.width = w * dpr; c.height = h * dpr; }
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  g.font = '10px ui-monospace, Menlo, monospace';
  return { g, w, h };
}
function series(g, pts, x, y, color, fill) {
  if (!pts.length) return;
  g.beginPath();
  pts.forEach((p, i) => (i ? g.lineTo(x(i), y(p)) : g.moveTo(x(i), y(p))));
  g.strokeStyle = color; g.lineWidth = 1.8; g.stroke();
  if (fill) { g.lineTo(x(pts.length - 1), y(0)); g.lineTo(x(0), y(0)); g.fillStyle = fill; g.fill(); }
}
function drawLoadChart(l) {
  const c = $('#chart-load');
  if (!c.clientWidth) return;
  const { g, w, h } = setupCanvas(c);
  const pad = { l: 30, r: 34, t: 14, b: 14 };
  const tl = l?.timeline || [];
  if (!tl.length) { g.fillStyle = '#8b97b3'; g.fillText('req/s and latency appear here during a load test', 10, h / 2); return; }
  const n = Math.max(tl.length, 20);
  const maxR = Math.max(10, ...tl.map((b) => b.ok + b.err));
  const maxL = Math.max(20, ...tl.map((b) => b.avgMs || 0));
  const bw = (w - pad.l - pad.r) / n;
  tl.forEach((b, i) => {
    const x = pad.l + i * bw;
    const hOk = ((h - pad.t - pad.b) * b.ok) / maxR, hErr = ((h - pad.t - pad.b) * b.err) / maxR;
    g.fillStyle = '#2b4a9e'; g.fillRect(x, h - pad.b - hOk, Math.max(1, bw - 1), hOk);
    g.fillStyle = '#ef4444'; g.fillRect(x, h - pad.b - hOk - hErr, Math.max(1, bw - 1), hErr);
  });
  series(g, tl.map((b) => b.avgMs ?? 0), (i) => pad.l + i * bw + bw / 2, (v) => h - pad.b - ((h - pad.t - pad.b) * v) / maxL, '#f59e0b');
  g.fillStyle = '#7d95e0'; g.fillText(`${maxR} req/s`, 2, pad.t);
  g.fillStyle = '#f59e0b'; g.fillText(`${maxL}ms`, w - pad.r + 2, pad.t);
  g.fillStyle = '#8b97b3'; g.fillText('bars: req/s   line: avg latency', pad.l, h - 2);
}

// ======================================================================
// SLO: judged by the server against the echo-slo ConfigMap
// ======================================================================
const SLO_LOAD = (l) => l && /\/work/.test(l.opts.path) && l.opts.rps > 0;
S.runs = store.get('runs', []);
function trackSlo(s) {
  const slo = s.slo, l = s.load;
  if (!slo || !l || l.opts.service !== slo.cfg.service) return;
  const hpa = s.hpas.length > 0;
  if (SLO_LOAD(l) && l.done > 20) flag(hpa ? 'sloLoadHpa' : 'sloLoad');
  if (slo.running && slo.status === 'violated' && !hpa && slo.elapsed >= slo.cfg.windowSec / 2) flag('sloBroken');
  if (slo.running && slo.status === 'met' && hpa && (s.hpas[0].current || 0) > 1 && S.flags.sloLoadHpa) flag('sloFixed');
  // remember each load test's outcome, to compare runs side by side
  if (slo.status === 'collecting' && !slo.history.length) return;
  if (!l.running) return; // a run's record freezes when its load stops (changes after that aren't part of it)
  const pods = s.pods.filter((p) => p.deployment === slo.cfg.service && p.ready).length;
  let run = S.runs.find((r) => r.id === l.id);
  if (!run) { run = { id: l.id, path: l.opts.path, rps: l.opts.rps, hpa, minPods: pods, maxPods: pods }; S.runs.unshift(run); S.runs = S.runs.slice(0, 6); }
  run.hpa = run.hpa || hpa;
  run.maxPods = Math.max(run.maxPods, pods);
  run.minPods = Math.min(run.minPods, pods || run.minPods);
  run.metPct = slo.metPct;
  run.end = slo.status;
  run.worstP = Math.max(run.worstP || 0, slo.current?.p || 0);
  run.secs = slo.elapsed;
  store.set('runs', S.runs);
}

function renderSlo(s) {
  const slo = s.slo;
  if (!slo) {
    $('#slo-name').textContent = '';
    $('#slo-def').innerHTML = `No SLO yet. Apply <code>07-slo.yaml</code>.`;
    $('#slo-status').innerHTML = '';
    $('#slo-runs').innerHTML = '';
    $('#chart-slo').style.display = 'none';
    return;
  }
  const c = slo.cfg;
  $('#slo-name').textContent = `ConfigMap/${c.name}`;
  $('#slo-def').innerHTML = `Service <code>${esc(c.service)}</code>: <b>p${c.percentile} ≤ ${c.thresholdMs} ms</b> and <b>errors ≤ ${c.maxErrorPct}%</b>, over the last <b>${c.windowSec} s</b>.`;
  const label = { met: 'SLO MET', violated: 'SLO VIOLATED', collecting: 'MEASURING…', idle: 'NO LOAD', 'other-service': 'NOT MEASURED' }[slo.status];
  const cur = slo.current;
  let nums;
  if (slo.status === 'idle') nums = 'Start a load test against this Service to measure it.';
  else if (slo.status === 'other-service') nums = `The current load test isn’t hitting <code>${esc(c.service)}</code>.`;
  else if (!cur) nums = 'Collecting the first requests…';
  else nums = `p${c.percentile} now: <b class="${cur.p > c.thresholdMs ? 'bad' : ''}">${cur.p ?? '—'} ms</b> (target ≤ ${c.thresholdMs})<br>errors: <b class="${cur.errPct > c.maxErrorPct ? 'bad' : ''}">${cur.errPct}%</b> (target ≤ ${c.maxErrorPct}%)${cur.waiting ? ` · <b class="bad">${cur.waiting}</b> requests still waiting` : ''}<br>${slo.running ? '● load running' : '■ load finished'} · met ${slo.metPct ?? 0}% of the time so far`;
  $('#slo-status').innerHTML = `<div class="slo-badge ${slo.status}">${label}</div><div class="slo-nums">${nums}</div>`;
  $('#chart-slo').style.display = slo.history.length ? '' : 'none';
  drawSloChart(slo);
  $('#slo-runs').innerHTML = S.runs.length ? `<div class="h">Load tests compared</div>` + S.runs.map((r) => `
    <div class="slo-run"><span class="dot ${r.end === 'met' ? 'ok' : r.end === 'violated' ? 'bad' : 'info'}"></span>
      <span>${r.hpa ? `<b>with HPA</b> · ${r.minPods}→${r.maxPods} pods` : `<b>fixed replicas</b> · ${r.maxPods} pod${r.maxPods === 1 ? '' : 's'}`} · ${r.secs ?? 0} s · worst p${c.percentile} ${r.worstP ? (r.worstP / 1000).toFixed(1) + ' s' : '—'}</span>
      <span class="verdict ${r.end}">${r.end === 'met' ? 'ends MET' : r.end === 'violated' ? 'ends VIOLATED' : '…'} · ${r.metPct ?? 0}% met</span></div>`).join('') : '';
}

function drawSloChart(slo) {
  const cv = $('#chart-slo');
  if (!cv.clientWidth || !slo.history.length) return;
  const { g, w, h } = setupCanvas(cv);
  const pad = { l: 44, r: 10, t: 12, b: 24 };
  const hist = slo.history;
  const thr = slo.cfg.thresholdMs;
  // log scale, so 100 ms and 30 s both fit
  const maxV = Math.max(thr * 4, ...hist.map((p) => p.p || 0));
  const lo = Math.log10(20), hi = Math.log10(maxV * 1.2);
  const y = (v) => h - pad.b - ((Math.log10(Math.max(20, v)) - lo) / (hi - lo)) * (h - pad.t - pad.b);
  const t0 = hist[0].t, t1 = Math.max(hist[hist.length - 1].t, t0 + 30);
  const x = (t) => pad.l + ((t - t0) / (t1 - t0)) * (w - pad.l - pad.r);
  // gridlines
  g.strokeStyle = '#ffffff10'; g.fillStyle = '#6b7894';
  for (const v of [100, 1000, 10000, 100000]) {
    if (v > maxV * 1.2) break;
    g.beginPath(); g.moveTo(pad.l, y(v)); g.lineTo(w - pad.r, y(v)); g.stroke();
    g.fillText(v >= 1000 ? `${v / 1000}s` : `${v}ms`, 4, y(v) + 3);
  }
  // red/green verdict strip
  hist.forEach((p, i) => {
    const xa = x(p.t), xb = i + 1 < hist.length ? x(hist[i + 1].t) : w - pad.r;
    g.fillStyle = p.met ? '#22c55e' : '#ef4444';
    g.fillRect(xa, h - pad.b + 6, Math.max(1, xb - xa), 5);
  });
  // threshold
  g.strokeStyle = '#ffffffaa'; g.setLineDash([5, 4]); g.beginPath(); g.moveTo(pad.l, y(thr)); g.lineTo(w - pad.r, y(thr)); g.stroke(); g.setLineDash([]);
  g.fillStyle = '#e6ebf5'; g.fillText(`SLO ${thr}ms`, w - pad.r - 64, y(thr) - 4);
  // p95 line, coloured by verdict
  for (let i = 1; i < hist.length; i++) {
    g.strokeStyle = hist[i].met ? '#22c55e' : '#ef4444';
    g.lineWidth = 2;
    g.beginPath(); g.moveTo(x(hist[i - 1].t), y(hist[i - 1].p || 20)); g.lineTo(x(hist[i].t), y(hist[i].p || 20)); g.stroke();
  }
  g.fillStyle = '#8b97b3';
  g.fillText(`p${slo.cfg.percentile} latency over a rolling ${slo.cfg.windowSec}s window · seconds since the load started (${t1}s)`, pad.l, h - 2);
}

// ======================================================================
// Autoscaling
// ======================================================================
function renderHpa(s) {
  const hpa = s.hpas[0];
  const now = Date.now();
  if (hpa) {
    S.hpaHistory.push({ t: now, replicas: hpa.current, cpu: hpa.cpuNow ?? null });
    S.hpaHistory = S.hpaHistory.filter((p) => p.t > now - 6 * 60 * 1000);
  }
  if (!hpa) {
    $('#hpa-name').textContent = '';
    $('#hpa-body').innerHTML = `No HorizontalPodAutoscaler yet. Apply <code>05-hpa.yaml</code>.`;
    $('#chart-hpa').style.display = 'none';
    return;
  }
  $('#chart-hpa').style.display = '';
  $('#hpa-name').textContent = `HPA/${hpa.name} → ${hpa.target}`;
  const cpu = hpa.cpuNow;
  const reason = (hpa.conditions || []).find((c) => c.type === 'ScalingActive' && c.status === 'False');
  $('#hpa-body').innerHTML = `
    <div class="hpa-grid">
      <div class="stat"><b>${hpa.current}</b><span>current pods</span></div>
      <div class="stat"><b>${hpa.desired ?? '—'}</b><span>desired</span></div>
      <div class="stat"><b>${hpa.min}–${hpa.max}</b><span>min–max</span></div>
    </div>
    <div class="small muted" style="margin-top:8px">avg CPU: <b style="color:var(--text)">${cpu == null ? '…waiting for metrics' : cpu + '%'}</b> of request · target ${hpa.cpuTarget}%</div>
    <div class="gauge"><i style="width:${cpu == null ? 0 : Math.min(100, cpu / 2)}%;background:${cpu > hpa.cpuTarget ? 'var(--warn)' : 'var(--ok)'}"></i><b style="left:${hpa.cpuTarget / 2}%"></b></div>
    <div class="small muted">desired = ceil(current × cpu / target) = ceil(${hpa.current} × ${cpu ?? '?'} / ${hpa.cpuTarget})${cpu != null ? ' = ' + Math.ceil((hpa.current * cpu) / hpa.cpuTarget) : ''}</div>
    ${reason ? `<div class="banner">${esc(reason.reason)}: ${esc(reason.message)}</div>` : ''}`;
  drawHpaChart(hpa);
}
function drawHpaChart(hpa) {
  const c = $('#chart-hpa');
  if (!c.clientWidth) return;
  const { g, w, h } = setupCanvas(c);
  const hist = S.hpaHistory;
  const pad = { l: 26, r: 34, t: 14, b: 14 };
  if (hist.length < 2) return;
  const t0 = hist[0].t, t1 = Math.max(hist[hist.length - 1].t, t0 + 60000);
  const x = (i) => pad.l + ((hist[i].t - t0) / (t1 - t0)) * (w - pad.l - pad.r);
  const maxP = Math.max(hpa.max, 1), maxC = Math.max(100, ...hist.map((p) => p.cpu || 0));
  const yP = (v) => h - pad.b - ((h - pad.t - pad.b) * v) / maxP;
  const yC = (v) => h - pad.b - ((h - pad.t - pad.b) * v) / maxC;
  g.strokeStyle = '#ffffff33'; g.setLineDash([4, 4]); g.beginPath(); g.moveTo(pad.l, yC(hpa.cpuTarget)); g.lineTo(w - pad.r, yC(hpa.cpuTarget)); g.stroke(); g.setLineDash([]);
  series(g, hist.map((p) => p.cpu ?? 0), x, yC, '#f59e0b', '#f59e0b22');
  series(g, hist.map((p) => p.replicas), x, yP, '#22c55e');
  g.fillStyle = '#22c55e'; g.fillText(`${maxP} pods`, 2, pad.t);
  g.fillStyle = '#f59e0b'; g.fillText(`${maxC}%`, w - pad.r + 2, pad.t);
  g.fillStyle = '#8b97b3'; g.fillText('green: pods   orange: avg CPU %   dashed: target', pad.l, h - 2);
}

// ======================================================================
// Challenge
// ======================================================================
const money = (x, d = 2) => `$${Number(x || 0).toFixed(d)}`;
const vcpu = (m) => `${+(m / 1000).toFixed(2)} vCPU`;
function cfgText(c) {
  if (!c) return '';
  const r = c.res || {};
  const scale = c.hpa ? `HPA ${c.hpa.min}–${c.hpa.max} @ ${c.hpa.cpuTarget ?? '?'}%` : `${c.replicas} replica${c.replicas === 1 ? '' : 's'}`;
  return `${scale} · cpu ${r.cpuReqM ?? '?'}m/${r.cpuLimM || '∞'}m · mem ${Math.round(r.memReqMi || 0)}Mi/${r.memLimMi ? Math.round(r.memLimMi) + 'Mi' : '∞'}`;
}
// what your pods would cost right now, before you run anything
function challengeEstimate(s, spec) {
  const sv = s.services.find((x) => x.name === spec.service);
  if (!sv) return null;
  const pods = s.pods.filter((p) => p.node && Object.entries(sv.selector).every(([k, v]) => p.labels[k] === v) && Object.keys(sv.selector).length);
  const cpuM = pods.reduce((a, p) => a + Math.max(p.cpuReqM || 0, p.cpuLimM || spec.noLimit.cpuM), 0);
  const memMi = pods.reduce((a, p) => a + Math.max(p.memReqMi || 0, p.memLimMi || spec.noLimit.memMi), 0);
  const hour = (cpuM / 1000) * spec.price.vcpuHour + (memMi / 1024) * spec.price.gibHour;
  return { pods: pods.length, cpuM, monthly: hour * spec.hoursPerMonth };
}
function renderChallenge(s) {
  const c = s.challenge;
  if (!c) return;
  const sp = c.spec, run = c.run;
  // remember results in the browser too, so a page reload or server restart keeps them
  const mine = store.get('chResults', []);
  for (const r of c.results) {
    if (r.ns !== S.ns || mine.some((m) => m.id === r.id)) continue;
    mine.unshift(r);
    flag('chRan');
    if (r.verdict === 'pass') flag('chPass');
    if (r.verdict === 'pass' && r.monthly < 50) flag('chCheap');
  }
  store.set('chResults', mine.slice(0, 30));

  const est = challengeEstimate(s, sp);
  $('#ch-sub').textContent = s.cluster.mock ? 'simulator: results not comparable with a real cluster' : '';
  $('#ch-rules').innerHTML = `
    <span class="chip">load: ${esc(sp.path)} · 4 → 30 → 4 req/s · ${sp.durationSec / 60} min</span>
    <span class="chip">SLO: p${sp.slo.percentile} ≤ ${sp.slo.thresholdMs} ms · errors ≤ ${sp.slo.maxErrorPct}%</span>
    <span class="chip">price: ${money(sp.price.vcpuHour)}/vCPU·h · ${money(sp.price.gibHour, 3)}/GiB·h · max(request, limit)</span>
    <span class="chip">cap: ${vcpu(sp.capCpuM)} reserved</span>
    ${est && !run?.running ? `<div class="ch-est">Right now: <b>${est.pods}</b> pod${est.pods === 1 ? '' : 's'}, <b>${vcpu(est.cpuM)}</b> reserved → <b>${money(est.monthly)}/month</b> if it stayed like this.${est.cpuM > sp.capCpuM ? ' <span class="bad-t">Over the cap!</span>' : ''}</div>` : ''}`;

  const running = !!run?.running;
  $('#btn-ch-start').hidden = running;
  $('#btn-ch-stop').hidden = !running;
  $('#btn-ch-start').disabled = !est;
  if (run) {
    const pOk = run.p95 != null && run.p95 <= sp.slo.thresholdMs;
    const eOk = run.done ? (run.errors / run.done) * 100 <= sp.slo.maxErrorPct : true;
    $('#ch-live').innerHTML = `
      <div class="ch-progress"><i style="width:${(run.elapsed / sp.durationSec) * 100}%"></i></div>
      <div class="ch-nums">
        <div><span>time</span><b>${run.elapsed}s / ${sp.durationSec}s</b></div>
        <div><span>load now</span><b>${running ? run.targetRps + ' req/s' : 'done'}</b></div>
        <div><span>p${sp.slo.percentile} so far</span><b class="${run.p95 == null ? '' : pOk ? 'ok-t' : 'bad-t'}">${run.p95 ?? '—'} ms</b></div>
        <div><span>errors</span><b class="${eOk ? '' : 'bad-t'}">${run.errors} / ${run.done}</b></div>
        <div><span>pods · reserved</span><b class="${run.capExceeded ? 'bad-t' : ''}">${run.pods} · ${vcpu(run.cpuM)}</b></div>
        <div><span>cost so far</span><b>${money(run.cost, 4)}</b></div>
        <div><span>per month, average</span><b>${money(run.monthlyAvg)}</b></div>
        <div><span>per month, right now</span><b>${money(run.monthlyNow)}</b></div>
      </div>
      ${run.edited ? '<div class="banner">The setup changed during the run: this run will not count.</div>' : ''}`;
  } else $('#ch-live').innerHTML = '';

  const r = run?.result;
  $('#ch-result').innerHTML = r ? `
    <div class="ch-verdict ${r.verdict}">
      <div class="v">${{ pass: 'PASS', fail: 'FAIL', invalid: "DOESN'T COUNT" }[r.verdict]}</div>
      <div class="d"><b>${money(r.monthly)}/month</b> · p${sp.slo.percentile} ${r.p95 ?? '—'} ms · ${r.errorPct}% errors · ${r.avgPods} pods on average, peak ${vcpu(r.peakCpuM)}
        <div class="muted small">${esc(cfgText(r.config))}${r.reasons.length ? ' · ' + esc(r.reasons.join('; ')) : ''}</div></div>
    </div>` : '';

  const rows = mine;
  $('#btn-ch-copy').hidden = !rows.some((x) => x.verdict === 'pass');
  const best = rows.filter((x) => x.verdict === 'pass').sort((a, b) => a.monthly - b.monthly)[0];
  $('#ch-table').innerHTML = rows.length ? `<thead><tr><th>run</th><th>result</th><th>$/month</th><th>p${sp.slo.percentile}</th><th>errors</th><th>setup</th></tr></thead><tbody>${rows.map((x, i) => `
    <tr class="${x === best ? 'best' : ''}"><td>${rows.length - i}</td><td class="v-${x.verdict}">${x.verdict}${x === best ? ' ★' : ''}</td><td>${money(x.monthly)}</td><td>${x.p95 ?? '—'} ms</td><td>${x.errorPct}%</td><td>${esc(cfgText(x.config))}</td></tr>`).join('')}</tbody>` : '';
  drawChallengeChart(sp, run);
}
function drawChallengeChart(sp, run) {
  const c = $('#chart-ch');
  if (!c.clientWidth) return;
  const { g, w, h } = setupCanvas(c);
  const pad = { l: 34, r: 40, t: 12, b: 16 };
  const X = (t) => pad.l + ((w - pad.l - pad.r) * t) / sp.durationSec;
  const maxC = 2500, maxR = 35;
  const YC = (m) => h - pad.b - ((h - pad.t - pad.b) * m) / maxC;
  const YR = (r) => h - pad.b - ((h - pad.t - pad.b) * r) / maxR;
  // the load shape, always visible
  g.beginPath();
  for (let t = 0; t <= sp.durationSec; t += 2) {
    const st = sp.stages.find((x) => t >= x.from && t < x.to) || sp.stages[sp.stages.length - 1];
    const r = st.rps0 + (st.rps1 - st.rps0) * Math.min(1, (t - st.from) / (st.to - st.from));
    t ? g.lineTo(X(t), YR(r)) : g.moveTo(X(t), YR(r));
  }
  g.setLineDash([4, 4]); g.strokeStyle = '#8b97b3'; g.lineWidth = 1.4; g.stroke();
  // the cap
  g.beginPath(); g.moveTo(X(0), YC(sp.capCpuM)); g.lineTo(X(sp.durationSec), YC(sp.capCpuM));
  g.strokeStyle = '#ef4444'; g.stroke(); g.setLineDash([]);
  // reserved vCPU (what you pay for)
  const pts = run?.samples || [];
  if (pts.length) {
    g.beginPath();
    pts.forEach((p, i) => (i ? g.lineTo(X(p.t), YC(p.cpuM)) : g.moveTo(X(p.t), YC(p.cpuM))));
    g.strokeStyle = '#22c55e'; g.lineWidth = 2; g.stroke();
    g.lineTo(X(pts[pts.length - 1].t), YC(0)); g.lineTo(X(pts[0].t), YC(0));
    g.fillStyle = '#22c55e22'; g.fill();
  }
  g.fillStyle = '#22c55e'; g.fillText('2.5 vCPU', 2, pad.t);
  g.fillStyle = '#ef4444'; g.fillText('cap', 2, YC(sp.capCpuM) + 3);
  g.fillStyle = '#8b97b3'; g.fillText(`${maxR} req/s`, w - pad.r + 3, pad.t);
  g.fillText('green: reserved vCPU (billed)   dashed: load (req/s)', pad.l, h - 3);
}
$('#btn-ch-start').addEventListener('click', async () => {
  try {
    await api('POST', '/api/challenge/start', { ns: S.ns });
    activity('▶ challenge run started', '4 minutes. Don’t change the setup until it ends.');
    refresh();
  } catch (e) { toast(e.message, true); }
});
$('#btn-ch-stop').addEventListener('click', async () => { await api('POST', '/api/challenge/stop'); refresh(); });
$('#btn-ch-copy').addEventListener('click', async () => {
  const best = store.get('chResults', []).filter((x) => x.verdict === 'pass').sort((a, b) => a.monthly - b.monthly)[0];
  if (!best) return;
  const text = `K8s challenge: PASS at ${money(best.monthly)}/month · p95 ${best.p95} ms · ${best.errorPct}% errors · ${cfgText(best.config)}${best.mock ? ' · (simulator)' : ''}`;
  try { await navigator.clipboard.writeText(text); toast('Copied. Paste it wherever the room is collecting results.'); }
  catch { toast(text); }
});

// ======================================================================
// Events
// ======================================================================
function ago(t) {
  const s = Math.max(0, Math.round((Date.now() - new Date(t)) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`;
}
function renderEvents(s) {
  $('#events').innerHTML = s.events.slice(0, 40).map((e) =>
    `<div class="ev ${e.type === 'Warning' ? 'warning' : ''}"><span class="when">${ago(e.time)}</span><div><span class="r">${esc(e.reason)}</span> <span class="o">${esc(e.object)}</span>${e.count > 1 ? ` <span class="muted">×${e.count}</span>` : ''}<div class="m">${esc(e.message)}</div></div></div>`).join('') || '<span class="muted small">No events.</span>';
}

// ======================================================================
// Reset: delete the namespace and start the lab again
// ======================================================================
let resetArmedAt = 0, resetTimer;
const RESET_LABEL = '⟲ Reset lab';
$('#btn-reset').addEventListener('click', async () => {
  const btn = $('#btn-reset');
  if (Date.now() - resetArmedAt > 4000) {
    resetArmedAt = Date.now();
    btn.textContent = `Click again to delete “${S.ns}”`;
    clearTimeout(resetTimer);
    resetTimer = setTimeout(() => (btn.textContent = RESET_LABEL), 4000);
    return;
  }
  resetArmedAt = 0;
  clearTimeout(resetTimer);
  btn.textContent = RESET_LABEL;
  try {
    const r = await api('POST', '/api/reset', { ns: S.ns });
    $('#activity').innerHTML = '';
    activity(`kubectl delete namespace ${S.ns}`, r.deleted ? `namespace "${S.ns}" deleted` : `namespace "${S.ns}" did not exist`);
    // a status poll already in flight still describes the old namespace: don't let it re-tick steps
    Object.assign(S, { buf: {}, applied: {}, flags: {}, runs: [], maxStep: 0, hpaHistory: [], drawerPod: null, ignoreTicksUntil: Date.now() + 4000, watchPrev: null });
    store.set('chResults', []);
    ['buf', 'applied', 'flags', 'seenFeatures', 'runs'].forEach((k) => store.set(k, ['seenFeatures', 'runs'].includes(k) ? [] : {}));
    seenFeatures.clear();
    store.set('maxStep', 0);
    $('#drawer').hidden = true;
    $('#response').textContent = '—';
    $('#single-status').textContent = '';
    S.file = null;
    goStep(0);
    toast(r.deleted ? `Deleting namespace ${S.ns} and everything in it…` : 'Lab restarted');
    refresh();
  } catch (e) {
    toast(e.message, true);
  }
});

// ======================================================================
// Boot
// ======================================================================
(async function boot() {
  try {
    const list = await api('GET', '/api/templates');
    list.forEach((t) => (S.templates[t.name] = t.yaml));
    $('#file-select').innerHTML = list.map((t) => `<option>${esc(t.name)}</option>`).join('');
  } catch (e) {
    toast(`Cannot reach the playground server: ${e.message}`, true);
  }
  S.file = null;
  const st = STEPS[S.step] || STEPS[0];
  openFile(st.file || store.get('file', '00-namespace.yaml'));
  renderStepCard(true);
  renderStepper();
  applyGates();
  await refresh();
  setInterval(refresh, 1000);
})();
