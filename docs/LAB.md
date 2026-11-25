# Lab — Kubernetes hands-on

Open the playground at **http://localhost:30000**. The steps run across the top of the page; each one has a
short explanation, tasks that tick themselves off when the cluster reaches the right state, and a YAML file
with numbered notes on the lines that matter. This handout has the same 16 steps, plus the `kubectl` commands
for each, so you can do everything in a terminal too.

A few habits that help:

* After every **Apply**, open the **Cluster’s copy** tab. It shows what Kubernetes stored: your spec, the fields
  the API server added, and the `status` the controllers report.
* The left margin of the editor marks lines you changed since your last Apply. Until you apply, the cluster
  doesn't know about them.
* Keep a terminal running `kubectl get pods -n workshop -o wide -w`. It shows the same changes as text.
* Stuck, or want to start over? **⟲ Reset lab** (top right, click twice) deletes the namespace and goes back to
  step 1.

---

## Set up

### 1 · Create a namespace
File: `00-namespace.yaml` — Apply it.
```bash
kubectl apply -f manifests/00-namespace.yaml
kubectl get namespaces
```
A namespace is a named area of the cluster: one per team, per environment, or per student. The cluster view
shows the 3 nodes; nothing runs on them yet.

### 2 · Add configuration
File: `01-configmap.yaml` — Apply it.
```bash
kubectl apply -f manifests/01-configmap.yaml
kubectl -n workshop get configmap echo-config -o yaml
```
A ConfigMap keeps configuration out of the image. Nothing visible happens: it is stored data until a pod uses it.

---

## Deploy

### 3 · Deploy the echo app
File: `02-deployment.yaml` — read the notes, then Apply. Watch three pods go
**Pending → ContainerCreating → Running → ready**.
```bash
kubectl apply -f manifests/02-deployment.yaml
kubectl -n workshop get deploy,rs,pods -o wide
```
❓ Which node did each pod land on, and who decided? *(the scheduler)*
❓ What links the Deployment to its pods? *(the label `app: echo` and the selector)*
❓ In Cluster’s copy, which fields did you not write? *(uid, resourceVersion, defaults such as
`progressDeadlineSeconds`, and all of `status`)*

### 4 · Expose it with a Service
File: `03-service.yaml` — Apply it. The Service is wired to every **ready** pod: those are its *endpoints*.
```bash
kubectl apply -f manifests/03-service.yaml
kubectl -n workshop get svc,endpointslices
```

---

## Network

### 5 · Call the Service
Traffic panel → service **echo** → **Send 1 request**, several times. The `pod` field changes: you call the
Service, and it picks a ready pod each time. From inside the cluster, the address is
`http://echo.workshop.svc.cluster.local`, or just `http://echo` from the same namespace (cluster DNS).
```bash
kubectl get --raw "/api/v1/namespaces/workshop/services/echo:80/proxy/"
```

### 6 · Reach it from your laptop
File: `04-service-nodeport.yaml` — Apply it, then in a terminal:
```bash
curl http://localhost:30080          # Windows PowerShell: curl.exe http://localhost:30080
```
A NodePort opens the same port on every node; kind forwards node port 30080 to your machine. Other ways in:
`kubectl -n workshop port-forward svc/echo 8080:80` (debugging), `LoadBalancer` Services (cloud), and
Ingress / Gateway API (HTTP routing by host and path).

---

## Operate

### 7 · Scale by editing the YAML
File: `02-deployment.yaml` — change `replicas: 3` to `replicas: 5`, then Apply. Two pods appear and the Service
connects to them once they are ready.
```bash
kubectl -n workshop scale deployment/echo --replicas=5    # the imperative equivalent
```
Editing the file keeps it the source of truth. `kubectl scale` changes the cluster, but the file in git no
longer matches it.

### 8 · Self-healing
Make reality disagree with what you declared:
* **Delete a pod** — click it, then **Delete pod**. The ReplicaSet creates a *new* pod, with a new name and IP.
* **Crash a container** — send path `/crash`. The kubelet restarts the container in place; its restart counter
  (↻) goes up.
* **Fail readiness** — send `/toggle-ready`. The pod keeps running, but its line turns dashed and it gets no
  traffic.
```bash
kubectl -n workshop delete pod <pod-name>
kubectl -n workshop describe pod <pod-name>     # probe failures show up under Events
```

### 9 · Load-balancing under load
Start a load test on path `/` and look at how requests spread over the pods. Then tick **reuse connections
(keep-alive)** and run it again. Why is it lumpy now? *(kube-proxy balances **connections**, not requests.
HTTP/2 and gRPC have the same problem, which is one reason service meshes exist.)*

---

## Release

### 10 · Change the configuration
File: `01-configmap.yaml` — change `MESSAGE`, Apply, then send a request. Still the old message?
Environment variables are read when a container **starts**. Press **restart** under Workloads, then try again.
```bash
kubectl -n workshop rollout restart deployment/echo
```
A restart is a rolling update with nothing changed but a timestamp: pods are replaced one at a time.

### 11 · Roll out version 2
File: `02-deployment.yaml` — set `VERSION` to `"v2"` and `COLOR` to `"#f59e0b"`. Start a load test first, then
Apply. A new ReplicaSet scales up one pod at a time while the old one scales down; the error count stays **0**
because of `maxSurge: 1` and `maxUnavailable: 0`. (**Show solution** loads `extras/echo-v2.yaml`.)
```bash
kubectl -n workshop rollout status deployment/echo
kubectl -n workshop rollout history deployment/echo
kubectl -n workshop rollout undo deployment/echo        # instant rollback
```

---

## Scale

### 12 · Define an SLO
File: `07-slo.yaml` — read it, then Apply. An **SLO** (service level objective) is a measurable promise:
*95% of requests to echo answered within 500 ms, at most 1% failing, judged over the last 30 seconds.*
It is a ConfigMap, so it's YAML like everything else; the playground reads it and the **SLO** panel appears.
From now on every load test against echo is judged against it.

Why p95 and not the average? Averages hide the slow requests that users actually notice.
Real SLOs use windows of days or weeks; 30 s keeps the lab fast.

### 13 · Break the SLO with fixed replicas
File: `02-deployment.yaml` — set `replicas: 1` and Apply. (If you created an HPA in an earlier run, delete it
first: open `05-hpa.yaml` and press **Delete**.)

Then in Traffic press **Use the SLO load test** and **Start load**: 8 requests/s to `/work?ms=100`. Each request
needs 100 ms of CPU and the pod is limited to half a CPU (`limits.cpu: 500m`), so one pod can serve about 5 per
second. Requests queue up, p95 climbs to several seconds, and the SLO turns **VIOLATED**. Press **Stop** once
it's red.
```bash
kubectl -n workshop top pods       # the pod sits at its 500m limit
```
❓ The pod is still *ready* and nothing is failing. Why is the SLO broken anyway? *(every request is answered
correctly, just far too late: latency is part of the promise)*

### 14 · Meet the SLO with an HPA
File: `05-hpa.yaml` — Apply it, then run the **SLO load test** again. Usually it starts like step 13: 1 pod,
latency climbing. Then CPU passes the 50% target, the HPA adds pods, the queue drains, and the SLO turns
**MET**. Compare both runs at the bottom of the SLO panel.
```bash
kubectl -n workshop get hpa -w
kubectl -n workshop describe hpa echo
```
The formula: `desired = ceil(current × currentCPU / targetCPU)`, with CPU as a percentage of the pod's
**request** (100m). That is why requests matter.

Real clusters lag: metrics-server scrapes about every 15 s and the HPA checks every 15 s, so expect 30–60 s
before pods are added. If the pod was still busy from step 13, the HPA may add pods before the load starts, and
the SLO stays green throughout. When the load stops, the HPA scales back down after the 30 s
`stabilizationWindowSeconds`.

---

## Bonus

### 15 · Debug a broken Service
File: `extras/broken-selector.yaml` — Apply it, pick **echo-broken** in the Traffic panel and send a request. It
fails. Look at its endpoints (it's drawn in red with 0 endpoints), compare its selector with the pod labels, fix
the typo in the editor and Apply again.

### 16 · Lock it down with a NetworkPolicy
File: `06-networkpolicy.yaml` — Apply it, together with the client pod `extras/curl-client.yaml`
(labelled `role: frontend`).
```bash
kubectl apply -f manifests/extras/curl-client.yaml
kubectl -n workshop exec curl -- curl -s -m 3 http://echo      # allowed
kubectl -n workshop label pod curl role-                         # remove the label
kubectl -n workshop exec curl -- curl -s -m 3 http://echo      # now blocked (times out)
```
Once a policy selects a pod, any traffic it doesn't allow is denied. The playground's own namespace is allowed,
so the UI keeps working.

---

## Clean up
**⟲ Reset lab** in the UI, or delete the namespace (everything inside goes with it), or the whole cluster:
```bash
kubectl delete namespace workshop
./scripts/teardown.sh
```

---

### kubectl cheat sheet
| | |
|---|---|
| `kubectl get pods -o wide` | list, with node + IP |
| `kubectl describe pod <name>` | details + **events** (start here when debugging) |
| `kubectl logs <pod> [-f]` | container logs |
| `kubectl exec -it <pod> -- sh` | shell inside a container |
| `kubectl apply -f file.yaml` | create/update to match the file |
| `kubectl delete -f file.yaml` | delete what the file describes |
| `kubectl get <kind> <name> -o yaml` | what the cluster stored (the UI's “Cluster’s copy”) |
| `kubectl top pods` | CPU and memory per pod (needs metrics-server) |
| `kubectl explain deployment.spec` | built-in API docs |
| `kubectl get events --sort-by=.lastTimestamp` | what happened recently |
