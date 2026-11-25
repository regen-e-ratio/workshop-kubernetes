# ⎈ Kubernetes Workshop — Playground

A hands-on Kubernetes workshop for grad students. Everything runs **locally** on macOS, Windows or Linux:
a 3-node cluster in Docker ([kind](https://kind.sigs.k8s.io/)), a tiny demo service, and the **K8s Playground** —
a step-by-step web lab that talks to the Kubernetes API so you can *see* what your YAML does to the cluster.

Students start with `kubectl` and watch the page notice. Then they edit and apply real manifests, one concept
per step: a Deployment, a Service, scaling, self-healing, a rolling update, a second service that echo calls with
credentials from a **ConfigMap** and a **Secret**, CPU and memory **requests and limits** (throttling, OOMKilled,
unschedulable pods), and finally an **SLO** that is broken with fixed replicas and met again with a
**HorizontalPodAutoscaler**.


```
k8s-workshop/
├── apps/echo/            the service you deploy (Node.js, zero deps); also plays "quotes"
├── manifests/            the YAML you apply, one concept per file (00 → 09)
│   └── extras/           v2 solution, debugging exercise, curl client
├── playground/           the web UI (Node.js server + vanilla JS front end)
│   └── k8s/              how the playground deploys itself into the cluster
├── cluster/              kind cluster config (1 control plane + 2 workers)
├── scripts/              setup / teardown / pre-flight check (bash + PowerShell)
└── docs/LAB.md           the step-by-step lab handout
```

## 1. Install (do this before the workshop)

You need three tools. ~10 minutes, ~3 GB of downloads.

| | macOS | Windows 10/11 | Linux |
|---|---|---|---|
| **Docker** | [Docker Desktop](https://docs.docker.com/desktop/setup/install/mac-install/), or free and without admin rights: `brew install colima docker` then `colima start --cpu 4 --memory 6` | [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/) with the WSL 2 backend | [Docker Engine](https://docs.docker.com/engine/install/) (+ add yourself to the `docker` group) |
| **kind** | `brew install kind` | `winget install Kubernetes.kind` | [binary](https://kind.sigs.k8s.io/docs/user/quick-start/#installing-from-release-binaries) or `go install sigs.k8s.io/kind@latest` |
| **kubectl** | `brew install kubectl` | `winget install Kubernetes.kubectl` | [binary](https://kubernetes.io/docs/tasks/tools/install-kubectl-linux/) or your package manager |

Give Docker at least **4 GB RAM / 2 CPUs** (Docker Desktop → Settings → Resources). 6 GB / 4 CPUs makes the
autoscaling step smoother: at its peak it runs 10 echo pods.

Then get this folder (git clone or unzip) and run the pre-flight check:

```bash
./scripts/check.sh            # macOS / Linux
```
```powershell
.\scripts\check.ps1           # Windows PowerShell
```

## 2. Start the cluster + playground

```bash
./scripts/setup.sh            # macOS / Linux / WSL
```
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1   # Windows
```

This creates the cluster, installs metrics-server, builds the two images, loads them into the nodes and
deploys the playground. Open **http://localhost:30000** and follow the steps across the top
([docs/LAB.md](docs/LAB.md) has the same steps as a handout, with the `kubectl` commands).

* **Start over:** the **⟲ Reset lab** button (top right, click twice) deletes the `workshop` namespace and everything
  in it, and takes you back to step 1. System namespaces such as `playground` and `kube-system` are never touched.
* **When you are done:** `./scripts/teardown.sh` (or `.\scripts\teardown.ps1`) deletes the whole cluster. On Colima,
  `colima stop` afterwards frees its memory.

## 3. Other ways to run the playground

**On your laptop instead of in the cluster** (needs Node.js 20+). Uses your current kubectl context, so it also works
with **minikube**, **Docker Desktop's Kubernetes**, **k3d**, **Rancher Desktop** …

```bash
cd playground && npm install && npm start      # → http://localhost:3000
```

In this mode, requests to Services go through the API server's service proxy
(`/api/v1/namespaces/…/services/…/proxy`) instead of straight through kube-proxy.

**Simulator — no Docker at all** (for rehearsing, or when the Wi-Fi dies): a built-in fake cluster with
3 nodes, Deployments/ReplicaSets, Services, readiness, rolling updates, the HPA and the SLO. Every lab step works in it.

```bash
cd playground && npm install && npm run mock   # → http://localhost:3000
```

### Using minikube instead of kind

```bash
minikube start --nodes 3 --cpus 2 --memory 4g
minikube addons enable metrics-server
minikube image build -t workshop/echo:1.0 apps/echo
cd playground && npm install && npm start      # run the playground on the laptop
```
For the NodePort step use `minikube service echo-public -n workshop --url` instead of `localhost:30080`.
NetworkPolicies need `minikube start --cni=calico`.

## The lab

| Chapter | Steps | What students do |
|---|---|---|
| Set up | 1–2 | Create the namespace **with kubectl** and label it, watching the page pick up both changes; then apply a ConfigMap from the page |
| Deploy | 3–4 | Apply the echo Deployment and a Service; watch pods get scheduled and wired up |
| Network | 5–6 | Call the Service and watch different pods answer; reach it from the laptop through a NodePort |
| Operate | 7–9 | Scale by editing `replicas`; delete pods, crash containers, fail readiness; load-test and compare keep-alive |
| Release | 10–11 | Change the ConfigMap and discover pods need a restart; roll out v2 under load with zero errors |
| Connect | 12–15 | Deploy service B (`quotes`) before its config exists (CreateContainerConfigError); add a ConfigMap and a Secret and decode the "secret"; connect echo to quotes; change the password and see why both sides must restart |
| Scale | 16–19 | Experiment with CPU and memory (throttling, OOMKilled, a pod no node can take); define an SLO in YAML, break it with `replicas: 1`, meet it again with an HPA |
| Bonus | 20–21 | Debug a Service with a broken selector; lock echo down with a NetworkPolicy |

Service A calls service B like this: you → Service `echo` → an echo pod → Service `quotes` (cluster DNS:
`http://quotes`) → a quotes pod. Both are the same image; `MODE=quotes` switches the role. echo sends the
username from the ConfigMap `quotes-config` and the password from the Secret `quotes-secret`, and quotes checks
them against the same two objects. The password is fake and lives in git only to keep the lab short.

## What the playground shows

The page has the lesson and the YAML on the left, and what the cluster did about it on the right.
Panels appear only when a step needs them, so the screen starts simple. Tick **show all panels** at the top to see
everything at once (handy for the instructor).

* **Stepper and step card** — the steps grouped by chapter. Each step explains one concept, lists tasks that tick
  themselves off by watching the cluster, and says what to look for. Steps that use the terminal list the
  `kubectl` commands, each with a copy button. Step 1 is terminal only: the page hides its Apply button.
* **YAML editor** — the centre of the lab: syntax highlighting, line numbers, numbered notes on the lines that matter
  in each step, and markers on lines changed since your last Apply ("the cluster doesn't know yet"). Apply and Delete
  use server-side apply, like `kubectl apply --server-side`. Your edits are kept per file; **Revert file** restores the
  original.
* **Cluster’s copy** — the objects as the API server stored them, every line tagged as *your spec*, *added by the API
  server* (uid, defaults…) or *status* (written by controllers). This is desired vs actual state, made visible.
* **Cluster view** — nodes, the pods on each (status, IP, version colour, CPU vs request/limit and, from step 16,
  memory vs limit), and every Service wired to the pods that are its endpoints (dashed = not ready). Requests animate
  along the wires to the pod that answered, and on to the quotes pod it called. Pods that no node can take wait in a
  "Pending" box above the nodes. Click a pod for details, the reason it is stuck (as `kubectl describe` says it),
  its last exit reason (e.g. OOMKilled), logs and, from step 8, a Delete button.
* **Traffic** — single requests, then a load generator (max in flight, optional fixed req/s, keep-alive) with per-pod
  distribution, p50/p95 latency and a req/s chart.
* **SLO** — the objective from `manifests/07-slo.yaml` (p95 ≤ 500 ms, ≤ 1% errors, 30 s window), a live MET / VIOLATED
  verdict for the running load test, a p95 chart against the threshold, and the past load tests side by side.
* **Autoscaling** — HPA current/desired replicas, CPU vs target, the scaling formula, and a live chart.
* **Activity** — every action prints the equivalent `kubectl` command, so nothing is magic. Changes made outside the
  page (kubectl, another tool) are logged too, marked 👀, with who made them: the page reads `metadata.managedFields`
  on every poll.
* **Events** — `kubectl get events`, live.

### How the SLO is measured
The SLO is a ConfigMap, so students define it in YAML like everything else. The playground reads it from the cluster
and judges the current load test over a rolling window. Requests still waiting for an answer count as slow, so a pod
too overloaded to answer anything shows up as a violation, not as missing data. Real SLO tools (Sloth, Pyrra,
OpenSLO) work the same way: YAML evaluated against Prometheus metrics.

The SLO load test sends 8 requests/s to `/work?ms=100`. Each request needs 100 ms of CPU, and a pod is limited to half
a CPU, so one pod can serve about 5 per second. With `replicas: 1` requests queue and p95 reaches several seconds;
with the HPA it settles around 200–300 ms on 10 pods.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `ErrImageNeverPull` / `ImagePullBackOff` for `workshop/echo` | The image isn't in the nodes: `kind load docker-image workshop/echo:1.0 --name workshop` |
| CPU bars empty, HPA shows `<unknown>` | metrics-server needs ~60 s after start. Check `kubectl -n kube-system get pods`. |
| The HPA already has several pods when the SLO test starts | The pod was still busy finishing the previous test's queue. Expected: the SLO simply stays green. Wait a minute between tests to see it go red first. |
| A step won't tick, or the page looks out of date | Reload the page. Progress and edits are kept in the browser; **⟲ Reset lab** clears them together with the namespace. |
| Step 1: `kubectl apply` talks to the wrong cluster | `kubectl config use-context kind-workshop` (setup sets it, but another tool may have changed it since). |
| quotes pods stuck in `CreateContainerConfigError` | Expected in step 12: the ConfigMap and Secret come in step 13. Later on, check their names match the YAML. |
| echo answers 502 | echo can't get a quote. The body says why: a 401 means echo and quotes disagree on the password (restart both after changing the Secret); "no such host" means the `quotes` Service is missing. |
| "namespace is being terminated" when applying step 1 | A reset is still deleting the old namespace. Wait until the cluster view says it doesn't exist, then apply again. |
| Port 30000 / 30080 already in use | Edit `cluster/kind-config.yaml` host ports, then teardown + setup. |
| Windows: script blocked | Use `powershell -ExecutionPolicy Bypass -File …` as shown above. |
| Corporate proxy / no internet at the venue | Run setup at home first; images are cached. Or use `npm run mock`. |
| Apple Silicon | Everything is multi-arch; nothing special needed. |
