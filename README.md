# ⎈ Kubernetes Workshop

A hands-on Kubernetes lab for beginners. It runs on your laptop (macOS, Windows or Linux): a small cluster in
Docker, and a web page that shows what your YAML does to it.

## 1. Install (before the workshop)

| | macOS | Windows 10/11 | Linux |
|---|---|---|---|
| **Docker** | [Docker Desktop](https://docs.docker.com/desktop/setup/install/mac-install/) or `brew install colima docker` | [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/) | [Docker Engine](https://docs.docker.com/engine/install/) |
| **kind** | `brew install kind` | `winget install Kubernetes.kind` | [download](https://kind.sigs.k8s.io/docs/user/quick-start/#installing-from-release-binaries) |
| **kubectl** | `brew install kubectl` | `winget install Kubernetes.kubectl` | [download](https://kubernetes.io/docs/tasks/tools/install-kubectl-linux/) |

Give Docker **4 CPUs and 6 GB of memory** (Docker Desktop → Settings → Resources, or
`colima start --cpu 4 --memory 6`).

Then download this folder and check that everything is ready:

```bash
./scripts/check.sh                                              # macOS / Linux
```
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\check.ps1    # Windows
```

## 2. Start

```bash
./scripts/setup.sh                                              # macOS / Linux
```
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1    # Windows
```

Open **http://localhost:30000** and follow the steps at the top of the page.
[docs/LAB.md](docs/LAB.md) lists the same steps.

## 3. Stop

```bash
./scripts/teardown.sh                                           # macOS / Linux
```
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\teardown.ps1 # Windows
```

On Colima, run `colima stop` afterwards to free the memory.

## If something goes wrong

| Problem | Fix |
|---|---|
| The setup script fails | Is Docker running? Run the check script again. |
| `kubectl` talks to another cluster | `kubectl config use-context kind-workshop` |
| A step doesn't tick, or the page looks stuck | Reload the page. Your progress is kept. |
| CPU bars are empty | Wait a minute after setup: the metrics need time to start. |
| Port 30000 is already in use | Close whatever uses it, then run setup again. |
| No internet at the venue | Run setup at home first. |

Instructors: see [docs/INSTRUCTOR.md](docs/INSTRUCTOR.md).
