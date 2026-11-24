/* K8s Playground — browser side. Vanilla JS, no build step. */
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const api = async (method, url, body) => {
  const r = await fetch(url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
};

const S = {
  ns: localStorageGet('ns') || 'workshop',
  info: null,
  state: null,
  templates: [],
  selectedSvc: null,
  hpaHistory: [],
  podEls: new Map(),
  drawerPod: null,
  stepIdx: Number(localStorageGet('step') || 0),
};
function localStorageGet(k) { try { return localStorage.getItem('kp.' + k); } catch { return null; } }
function localStorageSet(k, v) { try { localStorage.setItem('kp.' + k, v); } catch {} }

// ---------------- guided lab ----------------
const STEPS = [
  { t: 'Create a namespace', tpl: '00-namespace.yaml', d: 'Namespaces group and isolate resources. Apply it, then pick “workshop” in the namespace menu.', done: (s) => s.namespaces.includes('workshop') },
  { t: 'Add configuration', tpl: '01-configmap.yaml', d: 'A ConfigMap keeps config out of the image. Our pods will read MESSAGE from it.', done: (s) => s.configmaps.some((c) => c.name === 'echo-config') },
  { t: 'Deploy the echo app', tpl: '02-deployment.yaml', d: 'A Deployment creates a ReplicaSet, which creates 3 Pods. Watch them go Pending → ContainerCreating → Running → ready, spread over the worker nodes.', done: (s) => s.deployments.some((d) => d.name === 'echo' && d.ready > 0) },
  { t: 'Expose it with a Service', tpl: '03-service.yaml', d: 'The Service selects pods by label (app: echo). Lines appear from the Service to every ready pod: those are its endpoints.', done: (s) => s.services.some((x) => x.name === 'echo' && x.endpoints.length) },
  { t: 'Call the Service', d: 'In the Traffic panel, pick “echo” and press “Send 1 request” a few times. Different pods answer — the Service load-balances.', done: () => S.sentOnce },
  { t: 'Reach it from your laptop', tpl: '04-service-nodeport.yaml', d: 'A NodePort opens port 30080 on every node. kind maps it to your machine: run  curl http://localhost:30080  in a terminal.', done: (s) => s.services.some((x) => x.type === 'NodePort' && x.name === 'echo-public') },
  { t: 'Scale by hand', d: 'Use the + / − buttons under Workloads (kubectl scale). New pods get endpoints automatically once ready.', done: (s) => s.deployments.some((d) => d.name === 'echo' && d.replicas !== 3) },
  { t: 'Self-healing', d: 'Click a pod and delete it — or send /crash. The ReplicaSet notices fewer pods than desired and replaces it.', done: () => S.killedPod },
  { t: 'Load-balancing under load', d: 'Start load on “/” with 20 parallel requests. Watch the per-pod distribution. Then tick “reuse connections” and compare (in-cluster mode).', done: (s) => !!s.load },
  { t: 'Rolling update to v2', tpl: 'extras/echo-v2.yaml', d: 'Same Deployment, new version + colour. Start load first and watch zero-downtime replacement: a new ReplicaSet scales up while the old one scales down.', done: (s) => s.deployments.some((d) => d.version === 'v2' && d.updated === d.replicas) },
  { t: 'Autoscale with an HPA', tpl: '05-hpa.yaml', d: 'Apply the HPA (it first scales echo down to 1 idle pod). Then load /work?ms=100 at a rate of 8 req/s for 180 s: one pod cannot keep up, latency climbs, CPU passes 50 % of the request → more pods → latency falls. Stop the load and watch it scale back down.', done: (s) => s.hpas.some((h) => h.current > 3) },
  { t: 'Bonus: debug a broken Service', tpl: 'extras/broken-selector.yaml', d: 'This Service has no endpoints. Send it a request, read the error, find the typo, fix and re-apply.', done: (s) => s.services.some((x) => x.name === 'echo-broken' && x.endpoints.length) },
  { t: 'Bonus: NetworkPolicy', tpl: '06-networkpolicy.yaml', d: 'Only pods labelled role=frontend (and the playground) may reach echo. Test from the curl pod (extras/curl-client.yaml) with and without the label. Needs a CNI that enforces policies.', done: (s) => s.netpols.length > 0 },
];

function renderSteps() {
  const s = S.state;
  const ol = $('#steps');
  let doneCount = 0;
  ol.innerHTML = STEPS.map((st, i) => {
    const done = s && safe(() => st.done(s));
    if (done) doneCount++;
    return `<li data-i="${i}" class="${i === S.stepIdx ? 'active' : ''} ${done ? 'done' : ''}">
      <span class="num">${done ? '✓' : i + 1}</span>
      <div><div class="t">${esc(st.t)}</div><div class="d">${esc(st.d)}${st.tpl ? `<br><code>${esc(st.tpl)}</code> loaded in the editor ↓` : ''}</div></div></li>`;
  }).join('');
  $('#lab-progress').textContent = `${doneCount}/${STEPS.length}`;
}
function safe(f) { try { return f(); } catch { return false; } }
$('#steps').addEventListener('click', (e) => {
  const li = e.target.closest('li');
  if (!li) return;
  S.stepIdx = Number(li.dataset.i);
  localStorageSet('step', S.stepIdx);
  const st = STEPS[S.stepIdx];
  if (st.tpl) loadTemplate(st.tpl);
  renderSteps();
});

// ---------------- editor ----------------
async function loadTemplates() {
  S.templates = await api('GET', '/api/templates');
  $('#tpl-select').innerHTML = `<option value="">templates…</option>` + S.templates.map((t) => `<option>${esc(t.name)}</option>`).join('');
}
function loadTemplate(name) {
  const t = S.templates.find((x) => x.name === name);
  if (!t) return;
  $('#yaml').value = t.yaml;
  $('#yaml').scrollTop = 0;
  $('#tpl-select').value = name;
  $('#apply-hint').textContent = `kubectl apply -f manifests/${name}`;
  renderHighlight();
}

// ---- YAML syntax highlighting (tiny, line-based; good enough for Kubernetes manifests) ----
const isNum = (t) => /^[-+]?(\d[\d_]*(\.\d*)?([eE][-+]?\d+)?|0x[\da-fA-F]+|\.inf|\.nan)$/.test(t);
const isBool = (t) => /^(true|false|null|~|yes|no|on|off)$/i.test(t);
const span = (cls, t) => `<span class="${cls}">${esc(t)}</span>`;
function scalar(t, key) {
  const core = t.trim();
  if (!core) return esc(t);
  const lead = t.slice(0, t.indexOf(core)), trail = t.slice(t.indexOf(core) + core.length);
  let cls = 'y-str';
  if (key === 'kind' || key === 'apiVersion') cls = 'y-kind';
  else if (isNum(core)) cls = 'y-num';
  else if (isBool(core)) cls = 'y-bool';
  else if (/^[&*][\w-]+$/.test(core)) cls = 'y-anchor';
  return esc(lead) + span(cls, core) + esc(trail);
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
  let out;
  const t = body.trim();
  if (/^[|>][-+]?\d*$/.test(t)) out = esc(body.replace(t, '')) + span('y-punc', t);
  else if (/^["']/.test(t) && !/^[{\[]/.test(t)) out = esc(body.slice(0, body.indexOf(t))) + span('y-str', t) + esc(body.slice(body.indexOf(t) + t.length));
  else if (/^[{\[]/.test(t)) {
    out = body.replace(FLOW, (m, str, punc, k, colon, plain) =>
      str ? span('y-str', str) : punc ? span('y-punc', punc) : k ? span('y-key', k) + span('y-punc', colon) : scalar(plain));
  } else out = scalar(body, key);
  return out + (comment ? span('y-com', comment) : '');
}
function highlightYaml(text) {
  let block = -1; // indentation of an open | or > block scalar
  return text.split('\n').map((line) => {
    const indent = line.match(/^\s*/)[0].length;
    if (block >= 0) {
      if (line.trim() === '' || indent > block) return span('y-str', line);
      block = -1;
    }
    if (/^(---|\.\.\.)(\s|$)/.test(line)) return span('y-doc', line);
    const m = line.match(/^(\s*)((?:-(?:\s+|$))*)(.*)$/);
    const [, sp, dashes, rest] = m;
    let out = esc(sp) + (dashes ? span('y-punc', dashes) : '');
    if (rest.startsWith('#')) return out + span('y-com', rest);
    const kv = rest.match(/^("[^"]*"|'[^']*'|[^\s#'"{\[][^:#]*?)(\s*:)(\s+|$)(.*)$/);
    if (kv) {
      const [, k, colon, gap, v] = kv;
      if (/^[|>][-+]?\d*\s*(#.*)?$/.test(v.trim())) block = indent + dashes.length;
      return out + span('y-key', k) + span('y-punc', colon) + esc(gap) + value(v, k);
    }
    return out + value(rest);
  }).join('\n');
}
function renderHighlight() {
  const ta = $('#yaml');
  // trailing newline needs a character after it, or the last empty line has no height
  $('#yaml-hl code').innerHTML = highlightYaml(ta.value) + '\n ';
  syncHighlightScroll();
}
function syncHighlightScroll() {
  const ta = $('#yaml');
  $('#yaml-hl code').style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
}
$('#yaml').addEventListener('scroll', syncHighlightScroll);
new ResizeObserver(syncHighlightScroll).observe($('#yaml'));
$('#tpl-select').addEventListener('change', (e) => e.target.value && loadTemplate(e.target.value));
$('#yaml').addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const ta = e.target, s = ta.selectionStart;
    ta.setRangeText('  ', s, ta.selectionEnd, 'end');
    renderHighlight();
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') applyYaml();
});
$('#yaml').addEventListener('input', () => {
  $('#apply-hint').textContent = 'kubectl apply -f -';
  renderHighlight();
});

// ---------------- reset ----------------
// Two clicks (arm, then confirm) instead of a browser confirm() dialog.
let resetArmedAt = 0;
let resetTimer;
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
  const ns = S.ns;
  try {
    const r = await api('POST', '/api/reset', { ns });
    activity(`kubectl delete namespace ${ns}`, r.deleted ? `namespace "${ns}" deleted` : `namespace "${ns}" did not exist`);
    S.sentOnce = false;
    S.killedPod = false;
    S.stepIdx = 0;
    localStorageSet('step', 0);
    S.hpaHistory = [];
    S.drawerPod = null;
    $('#drawer').hidden = true;
    $('#response').textContent = '—';
    $('#single-status').textContent = '';
    loadTemplate('00-namespace.yaml');
    toast(r.deleted ? `Deleting namespace ${ns} and everything in it…` : `Nothing to delete in ${ns}; lab steps restarted`);
    refresh();
  } catch (e) {
    toast(e.message, true);
  }
});

async function applyYaml(del = false) {
  const yaml = $('#yaml').value;
  const file = $('#tpl-select').value;
  const cmd = `kubectl ${del ? 'delete' : 'apply'} -f ${file ? 'manifests/' + file : '- <<EOF … EOF'}`;
  try {
    const res = await api('POST', del ? '/api/delete' : '/api/apply', { yaml, ns: S.ns });
    const ok = res.every((r) => r.ok);
    activity(cmd, res.map((r) => `${r.ref.toLowerCase()} ${r.ok ? (del ? 'deleted' : 'configured') : '✗ ' + r.msg}`).join('\n'), ok);
    toast(ok ? `${del ? 'Deleted' : 'Applied'} ${res.length} object(s)` : res.find((r) => !r.ok).msg, !ok);
    refresh();
  } catch (e) {
    activity(cmd, e.message, false);
    toast(e.message, true);
  }
}
$('#btn-apply').addEventListener('click', () => applyYaml(false));
$('#btn-delete').addEventListener('click', () => applyYaml(true));

function activity(cmd, result, ok = true) {
  const el = document.createElement('div');
  el.className = `a ${ok ? 'ok' : 'err'}`;
  el.innerHTML = `<div class="cmd">${esc(cmd)}</div>${result ? `<div class="res">${esc(result)}</div>` : ''}`;
  $('#activity').prepend(el);
  while ($('#activity').children.length > 40) $('#activity').lastChild.remove();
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

// ---------------- polling ----------------
let inflight = false;
async function refresh() {
  if (inflight) return;
  inflight = true;
  try {
    const s = await api('GET', `/api/state?ns=${encodeURIComponent(S.ns)}`);
    S.state = s;
    render();
  } catch (e) {
    $('#chip-mode').textContent = 'disconnected';
    $('#chip-mode').className = 'chip warn';
  } finally {
    inflight = false;
  }
}

function render() {
  const s = S.state;
  renderHeader(s);
  renderTopology(s);
  renderWorkloads(s);
  renderTrafficTargets(s);
  renderLoad(s.load);
  renderHpa(s);
  renderEvents(s);
  renderSteps();
  if (S.drawerPod) renderDrawer();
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
  $('#traffic-route').textContent = c.inCluster ? 'direct via kube-proxy' : c.mock ? 'simulated' : 'via API-server proxy';
}
$('#ns-select').addEventListener('change', (e) => {
  S.ns = e.target.value;
  localStorageSet('ns', S.ns);
  S.podEls.clear();
  $('#nodes').innerHTML = '';
  S.hpaHistory = [];
  refresh();
});

// ---------------- topology ----------------
function podClass(p) {
  if (p.status === 'Terminating') return 'st-gone';
  if (/Err|Crash|BackOff|Unschedulable|Fail|OOM/.test(p.status)) return 'st-bad';
  if (p.status === 'Running') return p.ready ? 'st-ok' : 'st-warn';
  return 'st-info';
}
function short(name, dep) {
  return dep && name.startsWith(dep + '-') ? name.slice(dep.length + 1) : name;
}

function renderTopology(s) {
  const hits = s.hits || {};
  // services
  const svcRow = $('#svc-row');
  svcRow.innerHTML = s.services.map((svc) => {
    const ready = svc.endpoints.filter((e) => e.ready).length;
    const ports = svc.ports.map((p) => `${p.port}→${p.targetPort}${p.nodePort ? ` · node:${p.nodePort}` : ''}`).join(', ');
    return `<div class="svc ${ready ? '' : 'empty'} ${S.selectedSvc === svc.name ? 'selected' : ''}" data-svc="${esc(svc.name)}">
      <div class="kind">Service · ${esc(svc.type)}</div>
      <div class="name">${esc(svc.name)}</div>
      <div class="meta">${esc(svc.clusterIP)} · ${esc(ports)}</div>
      <div class="meta">selector: ${esc(Object.entries(svc.selector).map(([k, v]) => `${k}=${v}`).join(',') || '—')}</div>
      <div class="ep ${ready ? '' : 'muted'}">${ready}/${svc.endpoints.length} endpoints ready</div>
    </div>`;
  }).join('');

  // nodes (stable DOM so pods can animate in/out)
  const nodesEl = $('#nodes');
  const workerFirst = [...s.nodes].sort((a, b) => (a.roles.includes('control-plane') ? 1 : 0) - (b.roles.includes('control-plane') ? 1 : 0) || a.name.localeCompare(b.name));
  for (const n of workerFirst) {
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
    const parent = nodesEl.querySelector(`[data-node="${CSS.escape(p.node || '')}"] .pods`) || nodesEl.querySelector('.node .pods');
    if (!parent) continue;
    if (!el) {
      el = document.createElement('div');
      el.className = 'pod';
      el.dataset.pod = p.name;
      el.innerHTML = `<div class="pn"><i class="dot"></i><span class="nm"></span></div><div class="pm"><span class="st"></span><span class="ip"></span></div><div class="cpu"><i></i><b></b></div><span class="hits"></span>`;
      S.podEls.set(p.name, el);
    }
    if (el.parentElement !== parent) parent.appendChild(el);
    el.className = `pod ${podClass(p)} ${hits[p.name] ? 'hot' : ''}`;
    el.style.setProperty('--c', p.color || '#4f7cff');
    el.querySelector('.nm').textContent = short(p.name, p.deployment);
    el.title = `${p.name}\n${p.image || ''}\nversion ${p.version || '?'}`;
    el.querySelector('.st').textContent = `${p.status}${p.restarts ? ` ↻${p.restarts}` : ''}${p.version ? ` · ${p.version}` : ''}`;
    el.querySelector('.ip').textContent = p.ip || '';
    const lim = p.cpuLimM || p.cpuReqM * 2 || 1000;
    const cpu = p.usage?.cpuM ?? 0;
    const bar = el.querySelector('.cpu i');
    bar.style.width = `${Math.min(100, (cpu / lim) * 100)}%`;
    bar.style.background = p.cpuReqM && cpu > p.cpuReqM ? 'var(--warn)' : 'var(--ok)';
    el.querySelector('.cpu b').style.left = p.cpuReqM ? `${(p.cpuReqM / lim) * 100}%` : '-10px';
    el.querySelector('.cpu').title = p.usage ? `CPU ${Math.round(cpu)}m (request ${p.cpuReqM}m, limit ${p.cpuLimM}m) · mem ${Math.round(p.usage.memMi)}Mi` : 'no metrics';
    el.querySelector('.hits').textContent = hits[p.name] ? `${hits[p.name]} req` : '';
  }
  for (const [name, el] of S.podEls) if (!seen.has(name)) { el.remove(); S.podEls.delete(name); }
  nodesEl.querySelectorAll('.node').forEach((n) => (n.querySelector('.empty-node').style.display = n.querySelector('.pod') ? 'none' : ''));

  let empty = $('#topo .topo-empty');
  if (!s.pods.length && !s.services.length) {
    if (!empty) { empty = document.createElement('div'); empty.className = 'topo-empty'; $('#topo').appendChild(empty); }
    empty.innerHTML = s.namespaces.includes(S.ns) ? `Namespace <code>${esc(S.ns)}</code> is empty — follow the lab steps on the left.` : `Namespace <code>${esc(S.ns)}</code> does not exist yet. Apply <code>00-namespace.yaml</code>.`;
  } else if (empty) empty.remove();

  requestAnimationFrame(() => drawWires(s));
}

function drawWires(s) {
  const svg = $('#wires');
  const box = $('#topo').getBoundingClientRect();
  const hits = s.hits || {};
  let out = '';
  for (const svc of s.services) {
    const se = $(`#svc-row [data-svc="${CSS.escape(svc.name)}"]`);
    if (!se) continue;
    const sr = se.getBoundingClientRect();
    const x1 = sr.left + sr.width / 2 - box.left, y1 = sr.bottom - box.top;
    for (const ep of svc.endpoints) {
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
  svg.innerHTML = out;
}
window.addEventListener('resize', () => S.state && drawWires(S.state));

$('#svc-row').addEventListener('click', (e) => {
  const el = e.target.closest('[data-svc]');
  if (!el) return;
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

// ---------------- pod drawer ----------------
function renderDrawer() {
  const p = S.state?.pods.find((x) => x.name === S.drawerPod);
  $('#drawer-title').textContent = `Pod ${S.drawerPod}`;
  if (!p) {
    $('#drawer-body').innerHTML = `<p class="muted">This pod is gone. Kubernetes doesn't resurrect pods — the ReplicaSet makes <i>new</i> ones with new names and IPs.</p>`;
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
      <dt>cpu</dt><dd>${p.usage ? `${Math.round(p.usage.cpuM)}m used / ${p.cpuReqM}m requested / ${p.cpuLimM}m limit` : 'no metrics'}</dd>
      <dt>memory</dt><dd>${p.usage ? `${Math.round(p.usage.memMi)} Mi` : '—'}</dd>
      <dt>labels</dt><dd class="tags">${labels}</dd>
    </dl>
    <div class="row gap">
      <button class="btn danger" id="d-del">Delete pod</button>
      <button class="btn ghost" id="d-logs">Refresh logs</button>
    </div>
    <div class="sub-h">logs — kubectl logs ${esc(p.name)}</div>
    <pre class="logs">${esc(S.drawerLogs ?? 'loading…')}</pre>`;
  $('#d-del').onclick = async () => {
    try {
      await api('POST', '/api/pod/delete', { ns: S.ns, name: p.name });
      activity(`kubectl -n ${S.ns} delete pod ${p.name}`, `pod "${p.name}" deleted`);
      S.killedPod = true;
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

// ---------------- workloads ----------------
function renderWorkloads(s) {
  const parts = s.deployments.map((d) => {
    const rss = s.replicasets.filter((r) => r.deployment === d.name && (r.replicas > 0 || r.ready > 0)).sort((a, b) => b.revision - a.revision);
    const hpa = s.hpas.find((h) => h.targetName === d.name);
    return `<div class="wl">
      <div class="wl-h">
        <span class="kind">Deployment</span><span class="name">${esc(d.name)}</span>
        <span class="swatch" style="background:${esc(d.color || '#4f7cff')}"></span><span class="muted small">${esc(d.version || '')} · ${esc(d.image)}</span>
        <span class="grow"></span>
        <span class="replicas" title="ready / desired">${d.ready}/${d.replicas} ready</span>
        <span class="scale" title="${hpa ? 'An HPA manages replicas now — it may override you' : 'kubectl scale'}">
          <button data-scale="${esc(d.name)}" data-by="-1">−</button><span>${d.replicas}</span><button data-scale="${esc(d.name)}" data-by="1">+</button>
        </span>
        <button class="btn small ghost" data-restart="${esc(d.name)}" title="kubectl rollout restart">restart</button>
      </div>
      <div class="rs-list">${rss.map((r, i) => `<div class="${i === 0 ? 'cur' : ''}"><span class="swatch" style="background:${esc(r.color || '#4f7cff')}"></span> ReplicaSet ${esc(r.name)} · rev ${esc(r.revision)} · ${r.ready}/${r.replicas} ready${i === 0 ? '' : ' (old)'}</div>`).join('')}</div>
      ${hpa ? `<div class="muted small">⚡ autoscaled by HPA/${esc(hpa.name)} (${hpa.min}–${hpa.max} replicas)</div>` : ''}
    </div>`;
  });
  const extras = [];
  if (s.configmaps.length) extras.push(`<div class="tags"><span class="muted small">ConfigMaps:</span>${s.configmaps.map((c) => `<span class="tag" title="${esc(JSON.stringify(c.data, null, 1))}">${esc(c.name)}</span>`).join('')}</div>`);
  if (s.netpols.length) extras.push(`<div class="tags"><span class="muted small">NetworkPolicies:</span>${s.netpols.map((n) => `<span class="tag">${esc(n.name)} → ${esc(Object.entries(n.podSelector).map(([k, v]) => `${k}=${v}`).join(','))}</span>`).join('')}</div>`);
  const bare = s.pods.filter((p) => !p.replicaset);
  if (bare.length) extras.push(`<div class="tags"><span class="muted small">Bare pods (no controller — nobody recreates them):</span>${bare.map((p) => `<span class="tag">${esc(p.name)}</span>`).join('')}</div>`);
  if (s.namespacePhase === 'Terminating') extras.push(`<div class="banner info">Namespace <code>${esc(S.ns)}</code> is being deleted. Kubernetes removes everything inside it first; this takes a few seconds. Wait until it is gone before applying <code>00-namespace.yaml</code> again.</div>`);
  if (s.errors?.length) extras.push(`<div class="banner">${s.errors.map(esc).join('<br>')}</div>`);
  if (!s.metricsAvailable) extras.push(`<div class="banner">metrics-server is not installed, so CPU bars and the HPA have no data. Re-run the setup script, or see README.</div>`);
  $('#workloads').innerHTML = parts.join('') + extras.join('') || '<span class="muted small">No Deployments in this namespace yet.</span>';
}
$('#workloads').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-scale]');
  const r = e.target.closest('[data-restart]');
  try {
    if (b) {
      const d = S.state.deployments.find((x) => x.name === b.dataset.scale);
      const n = Math.max(0, d.replicas + Number(b.dataset.by));
      await api('POST', '/api/scale', { ns: S.ns, name: d.name, replicas: n });
      activity(`kubectl -n ${S.ns} scale deployment/${d.name} --replicas=${n}`, `deployment.apps/${d.name} scaled`);
      refresh();
    }
    if (r) {
      await api('POST', '/api/restart', { ns: S.ns, name: r.dataset.restart });
      activity(`kubectl -n ${S.ns} rollout restart deployment/${r.dataset.restart}`, `deployment.apps/${r.dataset.restart} restarted`);
      refresh();
    }
  } catch (err) { toast(err.message, true); }
});

// ---------------- traffic ----------------
function renderTrafficTargets(s) {
  const sel = $('#svc-select');
  const names = s.services.map((x) => x.name);
  if (sel.dataset.list !== names.join()) {
    if (!S.selectedSvc || !names.includes(S.selectedSvc)) S.selectedSvc = names.includes('echo') ? 'echo' : names[0];
    sel.innerHTML = names.length ? names.map((n) => `<option ${n === S.selectedSvc ? 'selected' : ''}>${esc(n)}</option>`).join('') : '<option value="">(no services)</option>';
    sel.dataset.list = names.join();
    renderPorts();
  }
}
function renderPorts() {
  const svc = S.state?.services.find((x) => x.name === S.selectedSvc);
  $('#port-select').innerHTML = (svc?.ports || []).map((p) => `<option value="${p.port}">${p.port}</option>`).join('');
}
$('#svc-select').addEventListener('change', (e) => { S.selectedSvc = e.target.value; renderPorts(); render(); });
$('#presets').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) $('#path').value = b.dataset.p; });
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
    S.sentOnce = r.ok || S.sentOnce;
    $('#single-status').textContent = `${r.status || 'ERR'} · ${Math.round(r.ms)} ms${r.pod ? ' · answered by ' + short(r.pod, 'echo') : ''}`;
    $('#response').textContent = r.ok ? JSON.stringify(r.body, null, 2) : r.error || (typeof r.body === 'string' ? r.body : JSON.stringify(r.body, null, 2));
    activity(curlFor(t), r.ok ? `200 OK from ${r.pod}` : `${r.status} ${r.error || ''}`, r.ok);
    if (t.path === '/crash') S.killedPod = true;
    refresh();
  } catch (e) {
    $('#single-status').textContent = e.message;
  }
});

$('#btn-load').addEventListener('click', async () => {
  const t = target();
  if (!t.service) return toast('Create a Service first', true);
  const opts = { ...t, concurrency: Number($('#conc').value), durationSec: Number($('#duration').value) || 60, rps: Number($('#rps').value), keepAlive: $('#keepalive').checked };
  await api('POST', '/api/load', opts);
  activity(`hey -c ${opts.concurrency} -z ${opts.durationSec}s ${opts.rps ? `-q ${opts.rps / opts.concurrency} ` : ''}${opts.keepAlive ? '' : '-disable-keepalive '}${curlFor(t).replace(/^curl |^kubectl get --raw /, '')}`, 'load started');
  refresh();
});
$('#btn-stop').addEventListener('click', async () => { await api('POST', '/api/load/stop'); refresh(); });

function renderLoad(l) {
  $('#btn-stop').disabled = !l?.running;
  $('#btn-load').textContent = l?.running ? 'Restart load' : 'Start load';
  if (!l) { $('#load-stats').innerHTML = ''; $('#dist').innerHTML = ''; drawLoadChart(null); return; }
  $('#load-stats').innerHTML = [
    [l.rps, 'req/s'], [l.p50 ?? '—', 'p50 ms'], [l.p95 ?? '—', 'p95 ms'], [l.errors, 'errors'],
  ].map(([v, k]) => `<div class="stat"><b>${v}</b><span>${k}</span></div>`).join('') +
    `<div class="muted small" style="grid-column:1/-1">${l.running ? '● running' : '■ finished'} · ${l.done} requests in ${l.elapsed.toFixed(0)} s · ${esc(l.opts.path)} ×${l.opts.concurrency}${l.opts.rps ? ` @ ${l.opts.rps} req/s` : ''}${l.lastError ? ` · last error: ${esc(l.lastError)}` : ''}</div>`;
  const entries = Object.entries(l.perPod).sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...entries.map((e) => e[1]));
  const podColor = (name) => S.state.pods.find((p) => p.name === name)?.color || '#64748b';
  $('#dist').innerHTML = entries.slice(0, 14).map(([pod, n]) =>
    `<div class="bar"><span class="lbl" title="${esc(pod)}">${esc(short(pod, 'echo'))}</span><span class="trk"><i style="width:${(n / max) * 100}%;background:${esc(podColor(pod))}"></i></span><span class="n">${n}</span></div>`).join('');
  drawLoadChart(l);
}

// ---------------- charts (tiny canvas helper) ----------------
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
  g.strokeStyle = color;
  g.lineWidth = 1.8;
  g.stroke();
  if (fill) {
    g.lineTo(x(pts.length - 1), y(0));
    g.lineTo(x(0), y(0));
    g.fillStyle = fill;
    g.fill();
  }
}
function drawLoadChart(l) {
  const { g, w, h } = setupCanvas($('#chart-load'));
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
  const lat = tl.map((b) => b.avgMs ?? 0);
  series(g, lat, (i) => pad.l + i * bw + bw / 2, (v) => h - pad.b - ((h - pad.t - pad.b) * v) / maxL, '#f59e0b');
  g.fillStyle = '#7d95e0'; g.fillText(`${maxR} req/s`, 2, pad.t);
  g.fillStyle = '#f59e0b'; g.fillText(`${maxL}ms`, w - pad.r + 2, pad.t);
  g.fillStyle = '#8b97b3'; g.fillText('bars: req/s   line: avg latency', pad.l, h - 2);
}

// ---------------- HPA ----------------
function renderHpa(s) {
  const hpa = s.hpas[0];
  const now = Date.now();
  if (hpa) {
    S.hpaHistory.push({ t: now, replicas: hpa.current, desired: hpa.desired, cpu: hpa.cpuNow ?? null });
    S.hpaHistory = S.hpaHistory.filter((p) => p.t > now - 6 * 60 * 1000);
  }
  if (!hpa) {
    $('#hpa-name').textContent = '';
    $('#hpa-body').innerHTML = `No HorizontalPodAutoscaler in <code>${esc(S.ns)}</code> yet. Apply <code>05-hpa.yaml</code>.`;
    $('#chart-hpa').style.display = 'none';
    return;
  }
  $('#chart-hpa').style.display = '';
  $('#hpa-name').textContent = `HPA/${hpa.name} → ${hpa.target}`;
  const cpu = hpa.cpuNow;
  const pct = cpu == null ? 0 : Math.min(100, cpu / 2);
  const reason = (hpa.conditions || []).find((c) => c.type === 'ScalingActive' && c.status === 'False');
  $('#hpa-body').innerHTML = `
    <div class="hpa-grid">
      <div class="stat"><b>${hpa.current}</b><span>current pods</span></div>
      <div class="stat"><b>${hpa.desired ?? '—'}</b><span>desired</span></div>
      <div class="stat"><b>${hpa.min}–${hpa.max}</b><span>min–max</span></div>
    </div>
    <div class="small muted" style="margin-top:8px">avg CPU: <b style="color:var(--text)">${cpu == null ? '…waiting for metrics' : cpu + '%'}</b> of request · target ${hpa.cpuTarget}%</div>
    <div class="gauge"><i style="width:${pct}%;background:${cpu > hpa.cpuTarget ? 'var(--warn)' : 'var(--ok)'}"></i><b style="left:${hpa.cpuTarget / 2}%"></b></div>
    <div class="small muted">desired = ceil(current × cpu / target) = ceil(${hpa.current} × ${cpu ?? '?'} / ${hpa.cpuTarget}) ${cpu != null ? '= ' + Math.ceil((hpa.current * cpu) / hpa.cpuTarget) : ''}</div>
    ${reason ? `<div class="banner">${esc(reason.reason)}: ${esc(reason.message)}</div>` : ''}`;
  drawHpaChart(hpa);
}
function drawHpaChart(hpa) {
  const { g, w, h } = setupCanvas($('#chart-hpa'));
  const hist = S.hpaHistory;
  const pad = { l: 26, r: 34, t: 14, b: 14 };
  if (hist.length < 2) return;
  const t0 = hist[0].t, t1 = Math.max(hist[hist.length - 1].t, t0 + 60000);
  const x = (i) => pad.l + ((hist[i].t - t0) / (t1 - t0)) * (w - pad.l - pad.r);
  const maxP = Math.max(hpa.max, 1), maxC = Math.max(100, ...hist.map((p) => p.cpu || 0));
  const yP = (v) => h - pad.b - ((h - pad.t - pad.b) * v) / maxP;
  const yC = (v) => h - pad.b - ((h - pad.t - pad.b) * v) / maxC;
  // target line
  g.strokeStyle = '#ffffff33'; g.setLineDash([4, 4]); g.beginPath(); g.moveTo(pad.l, yC(hpa.cpuTarget)); g.lineTo(w - pad.r, yC(hpa.cpuTarget)); g.stroke(); g.setLineDash([]);
  series(g, hist.map((p) => p.cpu ?? 0), x, yC, '#f59e0b', '#f59e0b22');
  series(g, hist.map((p) => p.replicas), x, yP, '#22c55e');
  g.fillStyle = '#22c55e'; g.fillText(`${maxP} pods`, 2, pad.t);
  g.fillStyle = '#f59e0b'; g.fillText(`${maxC}%`, w - pad.r + 2, pad.t);
  g.fillStyle = '#8b97b3'; g.fillText('green: pods   orange: avg CPU %   dashed: target', pad.l, h - 2);
}

// ---------------- events ----------------
function ago(t) {
  const s = Math.max(0, Math.round((Date.now() - new Date(t)) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`;
}
function renderEvents(s) {
  $('#events').innerHTML = s.events.slice(0, 40).map((e) =>
    `<div class="ev ${e.type === 'Warning' ? 'warning' : ''}"><span class="when">${ago(e.time)}</span><div><span class="r">${esc(e.reason)}</span> <span class="o">${esc(e.object)}</span>${e.count > 1 ? ` <span class="muted">×${e.count}</span>` : ''}<div class="m">${esc(e.message)}</div></div></div>`).join('') || '<span class="muted small">No events.</span>';
}

// ---------------- boot ----------------
(async function boot() {
  try {
    S.info = await api('GET', '/api/info');
    await loadTemplates();
    const st = STEPS[S.stepIdx];
    loadTemplate(st?.tpl || '00-namespace.yaml');
  } catch (e) {
    toast(`Cannot reach the playground server: ${e.message}`, true);
  }
  await refresh();
  setInterval(refresh, 1000);
})();
