# ⎈ Kubernetes Workshop — Playground

A hands-on Kubernetes workshop for beginners. Everything runs **locally** on macOS, Windows or Linux: a 3-node
cluster in Docker ([kind](https://kind.sigs.k8s.io/)), a tiny demo service, and the **K8s Playground**, a
step-by-step web lab that shows what your YAML does to the cluster.

```
k8s-workshop/
├── apps/echo/            the service you deploy
├── manifests/            the YAML you apply, one concept per file
├── playground/           the web UI
├── cluster/              kind cluster config (1 control plane + 2 workers)
├── scripts/              setup / teardown / pre-flight check (bash + PowerShell)
└── docs/                 LAB.md: the steps as a handout · INSTRUCTOR.md: notes for the instructor
```

## 1. Install (before the workshop)

You need three tools. About 10 minutes and 3 GB of downloads.

| | macOS | Windows 10/11 | Linux |
|---|---|---|---|
| **Docker** | [Docker Desktop](https://docs.docker.com/desktop/setup/install/mac-install/), or free and without admin rights: `brew install colima docker` then `colima start --cpu 4 --memory 6` | [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/) with the WSL 2 backend | [Docker Engine](https://docs.docker.com/engine/install/) (+ add yourself to the `docker` group) |
| **kind** | `brew install kind` | `winget install Kubernetes.kind` | [binary](https://kind.sigs.k8s.io/docs/user/quick-start/#installing-from-release-binaries) |
| **kubectl** | `brew install kubectl` | `winget install Kubernetes.kubectl` | [binary](https://kubernetes.io/docs/tasks/tools/install-kubectl-linux/) or your package manager |

Give Docker **4 CPUs and 6 GB of memory** (Docker Desktop → Settings → Resources).

Then get this folder (git clone or unzip) and run the pre-flight check:

```bash
./scripts/check.sh            # macOS / Linux
```
```powershell
.\scripts\check.ps1           # Windows PowerShell
```

## 2. Start

```bash
./scripts/setup.sh            # macOS / Linux / WSL
```
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1   # Windows
```

Open **http://localhost:30000** and follow the steps across the top.

* **Start over:** **⟲ Reset lab** (top right, click twice) deletes the `workshop` namespace and takes you back to step 1.
* **When you are done:** `./scripts/teardown.sh` (or `.\scripts\teardown.ps1`) deletes the cluster. On Colima,
  `colima stop` afterwards frees its memory.
* **No Docker?** `cd playground && npm install && npm run mock` runs the playground against a simulated cluster
  (needs Node.js 20+) at http://localhost:3000.

## The lab

| Chapter | Steps | What you do |
|---|---|---|
| Set up | 1–2 | Create a namespace with `kubectl`, then a ConfigMap |
| Deploy | 3–4 | Deploy the echo app and put a Service in front of it |
| Network | 5–6 | Call the Service; reach it from your laptop |
| Operate | 7–9 | Scale by editing YAML; delete and crash pods; spread load over pods |
| Release | 10–11 | Change configuration; roll out a new version with zero downtime |
| Connect | 12–15 | A second service, called with a username from a ConfigMap and a password from a Secret |
| Scale | 16–19 | CPU and memory limits; an SLO; autoscaling |
| Bonus | 20 | Debug a broken Service |
| Challenge | 21 | Meet the SLO for the lowest cloud bill in the room |

## Troubleshooting

| Symptom | Fix |
|---|---|
| `ErrImageNeverPull` for `workshop/echo` | The image isn't in the nodes: `kind load docker-image workshop/echo:1.0 --name workshop` |
| CPU bars empty, HPA shows `<unknown>` | metrics-server needs about a minute after start. |
| `kubectl` talks to the wrong cluster | `kubectl config use-context kind-workshop` |
| A step won't tick, or the page looks stuck | Reload the page. Your progress is kept. |
| "namespace is being terminated" | A reset is still deleting the old namespace. Wait a few seconds and try again. |
| echo answers 502 | echo can't get a quote. The answer says why: a 401 means echo and quotes disagree on the password (restart both). |
| Port 30000 or 30080 already in use | Change the host ports in `cluster/kind-config.yaml`, then teardown + setup. |
| Windows: script blocked | Use `powershell -ExecutionPolicy Bypass -File …` as shown above. |
| No internet at the venue | Run setup at home first: the images stay cached. |
