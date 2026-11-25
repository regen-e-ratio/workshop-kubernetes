# Lab — Kubernetes hands-on

Open **http://localhost:30000** and follow the steps across the top of the page. This handout has the same steps,
with the `kubectl` commands for each, so you can follow along in a terminal (run them from the repo folder).

Two habits that help:
* After every **Apply**, open **Cluster’s copy**: it shows what Kubernetes actually stored.
* Keep a terminal running `kubectl -n workshop get pods -o wide -w`.

Stuck? **⟲ Reset lab** (top right, click twice) starts over.

---

## Set up

### 1 · Create a namespace with kubectl
This one happens in your terminal. Watch the page notice it.
```bash
kubectl apply -f manifests/00-namespace.yaml
kubectl get namespaces
kubectl label namespace workshop owner=your-name
```

### 2 · Add configuration
Apply `01-configmap.yaml` from the page (or the terminal). A ConfigMap is stored data until a pod uses it.
```bash
kubectl -n workshop get configmap echo-config -o yaml
```

## Deploy

### 3 · Deploy the echo app
Apply `02-deployment.yaml`. Watch three pods go **Pending → ContainerCreating → Running → ready**.
```bash
kubectl -n workshop get deploy,rs,pods -o wide
```
❓ What links the Deployment to its pods? *(the label `app: echo` and the selector)*

### 4 · Expose it with a Service
Apply `03-service.yaml`. The Service sends traffic to every **ready** pod: its *endpoints*.
```bash
kubectl -n workshop get svc,endpointslices
```

## Network

### 5 · Call the Service
Traffic → **Send 1 request**, a few times. The `pod` field changes: the Service picks a pod each time.

### 6 · Reach it from your laptop
Apply `04-service-nodeport.yaml`, then:
```bash
curl http://localhost:30080          # Windows: curl.exe http://localhost:30080
```

## Operate

### 7 · Scale by editing the YAML
In `02-deployment.yaml` change `replicas: 3` to `5` and Apply.
❓ `kubectl scale deployment/echo --replicas=5` does the same. Why edit the file instead? *(the file stays the
truth)*

### 8 · Self-healing
Click a pod → **Delete pod**; send `/crash`; send `/toggle-ready`.
```bash
kubectl -n workshop describe pod <pod-name>     # see Events at the bottom
```
❓ Which of these gives you a pod with a new name? *(delete: the ReplicaSet makes a new one)*

### 9 · Load-balancing under load
Traffic → **Start load** on `/`. The bars show requests per pod.

## Release

### 10 · Change the configuration
Change `MESSAGE` in `01-configmap.yaml`, Apply, send a request. Old message? Press **restart** under Workloads.
```bash
kubectl -n workshop rollout restart deployment/echo
```

### 11 · Roll out version 2
Start a load test. In `02-deployment.yaml` set `VERSION` to `"v2"` and `COLOR` to `"#f59e0b"`, then Apply.
Errors stay at **0**.
```bash
kubectl -n workshop rollout undo deployment/echo        # go back to v1
```

## Connect

### 12 · Deploy a second service
Apply `08-quotes.yaml`. Its pods can't start yet. Find out why:
```bash
kubectl -n workshop describe pods -l app=quotes
```

### 13 · Add a ConfigMap and a Secret
Apply `09-quotes-config.yaml`. The quotes pods start by themselves. Call quotes yourself: **401**. Then read the
"secret":
```bash
kubectl -n workshop get secret quotes-secret -o jsonpath='{.data.password}' | base64 -d
```
❓ Is a Secret encrypted? *(no: base64 is an encoding. Anyone allowed to read it can decode it)*

### 14 · Connect echo to quotes
In `02-deployment.yaml` uncomment the 6 `QUOTES_` lines and Apply. Each answer from echo now has a quote:
you → echo → quotes.

### 15 · Change the password
Change `password` in `09-quotes-config.yaml` and Apply. Restart echo only: **502**. Restart quotes too: fixed.
❓ Why did nothing break until the restart? *(containers read environment variables when they start)*

## Scale

### 16 · Experiment with CPU and memory
In the `resources` block of `02-deployment.yaml`:
1. Set `limits.cpu: 100m`, Apply, send `/work?ms=100`: slower, but nothing breaks.
2. Send `/alloc?mb=200`: more than the 128Mi limit. The container is **OOMKilled** and restarted.
3. Set `requests.memory` and `limits.memory` to `64Gi`, Apply: the new pod stays **Pending**.

Then put back CPU 100m / 500m and memory 32Mi / 128Mi, and Apply.
```bash
kubectl -n workshop top pods
```
❓ Too much CPU slows a container down; too much memory kills it. Why the difference? *(memory already in use
can't be taken back)*

### 17 · Define an SLO
Apply `07-slo.yaml`: *95% of requests within 500 ms, at most 1% errors.*
❓ Why p95 and not the average? *(averages hide the slow requests users notice)*

### 18 · Break the SLO with fixed replicas
Set `replicas: 1`, Apply. Traffic → **Use the SLO load test** → **Start load**. The SLO turns red.
❓ Nothing is failing. Why is the SLO broken anyway? *(answers that come too late break the promise too)*

### 19 · Meet the SLO with an HPA
Apply `05-hpa.yaml` and run the SLO load test again. The HPA adds pods and the SLO turns green.
```bash
kubectl -n workshop get hpa -w
```

## Bonus

### 20 · Debug a broken Service
Apply `extras/broken-selector.yaml` and send a request to **echo-broken**. It fails. Find the typo and fix it.

## Challenge

### 21 · The cheapest setup that meets the SLO
Same 4-minute load for everyone. Pass the SLO (p95 ≤ 500 ms, ≤ 1% errors) for the lowest cost. You pay for
what each pod reserves (the larger of request and limit), for as long as it exists. Max 2 vCPU at a time.
Tune `replicas`, `resources` and the HPA, then **Run the challenge**.
❓ Two fixed pods at 1000m pass for about $59/month. Can you pass for under $50?

---

## Clean up
```bash
kubectl delete namespace workshop      # or ⟲ Reset lab
./scripts/teardown.sh                  # the whole cluster
```

## kubectl cheat sheet
| | |
|---|---|
| `kubectl get pods -o wide` | list pods, with node and IP |
| `kubectl describe pod <name>` | details and **events**: start here when something is wrong |
| `kubectl logs <pod>` | container logs |
| `kubectl apply -f file.yaml` | create or update to match the file |
| `kubectl delete -f file.yaml` | delete what the file describes |
| `kubectl get <kind> <name> -o yaml` | what the cluster stored |
| `kubectl top pods` | CPU and memory per pod |
| `kubectl rollout restart deployment/<name>` | replace all pods, one by one |
