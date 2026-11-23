# ⎈ Kubernetes Workshop — Playground

A hands-on Kubernetes workshop for grad students. Everything runs **locally** on macOS, Windows or Linux:
a 3-node cluster in Docker ([kind](https://kind.sigs.k8s.io/)), a tiny demo service, and the **K8s Playground** —
a web UI that talks to the Kubernetes API so you can *see* what your YAML does.


```
k8s-workshop/
├── apps/echo/            the service you deploy (Node.js, zero deps)
├── manifests/            the YAML you apply, one concept per file
│   └── extras/           rolling update, debugging exercise, curl client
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
| **Docker** | [Docker Desktop](https://docs.docker.com/desktop/setup/install/mac-install/) (or OrbStack / Colima) | [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/) with the WSL 2 backend | [Docker Engine](https://docs.docker.com/engine/install/) (+ add yourself to the `docker` group) |
| **kind** | `brew install kind` | `winget install Kubernetes.kind` | [binary](https://kind.sigs.k8s.io/docs/user/quick-start/#installing-from-release-binaries) or `go install sigs.k8s.io/kind@latest` |
| **kubectl** | `brew install kubectl` | `winget install Kubernetes.kubectl` | [binary](https://kubernetes.io/docs/tasks/tools/install-kubectl-linux/) or your package manager |

Give Docker at least **4 GB RAM / 2 CPUs** (Docker Desktop → Settings → Resources).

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
deploys the playground. Open **http://localhost:30000** and follow the *Lab steps* panel
(or [docs/LAB.md](docs/LAB.md)).

When you are done: `./scripts/teardown.sh` (or `.\scripts\teardown.ps1`) removes everything.

## 3. Other ways to run the playground

**On your laptop instead of in the cluster** (needs Node.js 20+). Uses your current kubectl context, so it also works
with **minikube**, **Docker Desktop's Kubernetes**, **k3d**, **Rancher Desktop** …

```bash
cd playground && npm install && npm start      # → http://localhost:3000
```

In this mode, requests to Services go through the API server's service proxy
(`/api/v1/namespaces/…/services/…/proxy`) instead of straight through kube-proxy.

**Simulator — no Docker at all** (for rehearsing, or when the Wi-Fi dies): a built-in fake cluster with
3 nodes, Deployments/ReplicaSets, Services, readiness, rolling updates and an HPA.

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

## What the playground shows

* **Cluster view** — nodes, the pods scheduled on each, their status, IP, version colour and CPU vs request/limit.
* **Network view** — every Service with its ClusterIP/ports/selector, wired to the pods that are its *endpoints*
  (dashed = not ready). Requests animate along the wires to the pod that served them.
* **Manifest editor** — apply/delete any YAML (server-side apply, like `kubectl apply --server-side`), with
  templates for every lab step.
* **Traffic** — single requests, or a load generator (max in-flight, optional fixed req/s, keep-alive toggle) with
  per-pod distribution, p50/p95 latency and a req/s chart.
* **Autoscaling** — HPA current/desired replicas, CPU vs target, the scaling formula, and a live chart.
* **Activity** — every UI action prints the equivalent `kubectl` command, so nothing is magic.
* **Events** — `kubectl get events`, live.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `ErrImageNeverPull` / `ImagePullBackOff` for `workshop/echo` | The image isn't in the nodes: `kind load docker-image workshop/echo:1.0 --name workshop` |
| CPU bars empty, HPA shows `<unknown>` | metrics-server needs ~60 s after start. Check `kubectl -n kube-system get pods`. |
| Port 30000 / 30080 already in use | Edit `cluster/kind-config.yaml` host ports, then teardown + setup. |
| Windows: script blocked | Use `powershell -ExecutionPolicy Bypass -File …` as shown above. |
| Corporate proxy / no internet at the venue | Run setup at home first; images are cached. Or use `npm run mock`. |
| Apple Silicon | Everything is multi-arch; nothing special needed. |
