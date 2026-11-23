# Lab — Kubernetes hands-on

Open the playground at **http://localhost:30000**. Every step can be done in the UI *or* with `kubectl` —
try both. The **Activity** panel shows the `kubectl` command for every button you press.

> Tip: keep a terminal open with `kubectl get pods -n workshop -o wide -w` running. It shows the same
> changes the UI shows, as text.

---

## 1 · Namespace
Apply `00-namespace.yaml`, then pick **workshop** in the namespace menu (top right).
```bash
kubectl apply -f manifests/00-namespace.yaml
kubectl get namespaces
```
**Why:** namespaces split one cluster into named areas: one per team, per environment or per student.

## 2 · Configuration
Apply `01-configmap.yaml`. Our pods read `MESSAGE` from it as an environment variable.

## 3 · Deployment
Apply `02-deployment.yaml`. Watch three pods appear and go **Pending → ContainerCreating → Running → ready**.
```bash
kubectl -n workshop get deploy,rs,pods -o wide
```
❓ Which node did each pod land on? Who decided? *(the scheduler)*
❓ Open the YAML: what links the Deployment to its pods? *(the label `app: echo`)*

## 4 · Service
Apply `03-service.yaml`. The Service box gets wired to every **ready** pod: those are its *endpoints*.
```bash
kubectl -n workshop get svc,endpointslices
```

## 5 · Call it
Traffic panel → service **echo** → **Send 1 request** a few times. The `pod` field changes: the Service
load-balances. From inside the cluster, the address is `http://echo.workshop.svc.cluster.local` (or just
`http://echo` from the same namespace). That's cluster DNS.

## 6 · From your laptop (NodePort)
Apply `04-service-nodeport.yaml`, then in a terminal:
```bash
curl http://localhost:30080          # Windows PowerShell: curl.exe http://localhost:30080
```
**Other ways in:** `kubectl -n workshop port-forward svc/echo 8080:80` (handy for debugging),
`LoadBalancer` services (cloud), and Ingress / Gateway API (HTTP routing by host/path).

## 7 · Scale
Click **+** under Workloads, or:
```bash
kubectl -n workshop scale deployment/echo --replicas=6
```
New pods get endpoints once ready. Nobody had to update a load-balancer config.

## 8 · Self-healing
Click a pod → **Delete pod**, or send `/crash` as the request path.
- Deleted pod → the ReplicaSet creates a **new** pod (new name, new IP).
- Crashed container → the kubelet **restarts** it in place (restart counter ↻ goes up).

Send `/toggle-ready` and watch that pod's wire turn dashed: it stays *running* but gets no traffic.

## 9 · Load-balancing under load
Path `/`, max in flight 20, **Start load**. Look at the per-pod distribution bars.
In-cluster mode: tick **reuse connections (keep-alive)** and restart. Why does the distribution get
lumpy? *(kube-proxy balances **connections**, not requests. HTTP/2 and gRPC have the same issue, which is
one reason service meshes exist.)*

## 10 · Rolling update
Start some load first, then apply `extras/echo-v2.yaml` (same Deployment, `VERSION=v2`, new colour).
Watch a new ReplicaSet scale up one pod at a time while the old one scales down. Error count should stay **0**.
```bash
kubectl -n workshop rollout status deployment/echo
kubectl -n workshop rollout history deployment/echo
kubectl -n workshop rollout undo deployment/echo        # instant rollback
```

## 11 · Autoscaling (HPA)
1. Apply `05-hpa.yaml`. It scales echo down to **1** idle pod (min replicas).
2. Path `/work?ms=100`, rate limit **8 req/s**, max in flight 50, 180 seconds → **Start load**.
3. Watch it in order: latency climbs (one pod can't keep up) → CPU goes past the 50 % target → the HPA
   adds pods → latency drops back to ~150–200 ms (it takes about a minute).
4. **Stop** the load. After the 30 s stabilisation window, it scales back down.

```bash
kubectl -n workshop get hpa -w
kubectl top pods -n workshop
```
The formula: `desired = ceil(current × currentCPU / targetCPU)`. CPU % is relative to the pod's
**request** (100m), which is why requests matter.
*Real clusters lag: metrics-server scrapes every ~15 s and the HPA checks every 15 s, so expect 30–60 s.*

## Bonus A · Debug a broken Service
Apply `extras/broken-selector.yaml` and send a request to **echo-broken**. It fails. Why?
Look at its endpoints, compare its selector with the pod labels, fix the typo and re-apply.

## Bonus B · NetworkPolicy
Apply `extras/curl-client.yaml` (a pod labelled `role=frontend`) and `06-networkpolicy.yaml`.
```bash
kubectl -n workshop exec -it curl -- curl -s http://echo        # allowed
kubectl -n workshop label pod curl role-                          # remove the label
kubectl -n workshop exec -it curl -- curl -s -m 3 http://echo   # now blocked
```

## Clean up
Delete the namespace (everything inside goes with it), or delete the whole cluster:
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
| `kubectl explain deployment.spec` | built-in API docs |
| `kubectl get events --sort-by=.lastTimestamp` | what happened recently |
