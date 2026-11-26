# Lab handout

Open **http://localhost:30000** and follow the steps at the top of the page. This page lists the same steps, so
you can see where you are going. Commands run from the repo folder.

Stuck? **⟲ Reset lab** (top right, click twice) starts over.

## Set up

**1. Create a namespace with kubectl.** Run these in a terminal and watch the page notice:
```bash
kubectl apply -f manifests/00-namespace.yaml
kubectl label namespace workshop owner=your-name
```

**2. Add configuration.** Apply `01-configmap.yaml` with the **Apply** button.

## Deploy

**3. Deploy the echo app.** Apply `02-deployment.yaml`. Three pods start.

**4. Expose it with a Service.** Apply `03-service.yaml`.

## Network

**5. Call the Service.** Press **Send 1 request** a few times. Different pods answer.

❓ How does the Service choose a pod? *(kube-proxy on every node sends each new connection to a ready pod, picked
at random.)*

**6. Reach it from your laptop.** Apply `04-service-nodeport.yaml`, then:
```bash
curl http://localhost:30080          # Windows: curl.exe http://localhost:30080
```

## Operate

**7. Scale by editing the YAML.** Change `replicas: 3` to `5` and Apply.

**8. Self-healing.** Delete a pod, send `/crash`, send `/toggle-ready`. Kubernetes fixes each one.

**9. Load-balancing under load.** Press **Start load**. The requests spread over all pods.

## Release

**10. Change the configuration.** Change `MESSAGE`, Apply, then press **restart** to see it.

**11. Roll out version 2.** Start a load test, set `VERSION` to `"v2"`, Apply. Zero errors.

## Connect

**12. Deploy a second service.** Apply `08-quotes.yaml`. Its pods can't start. Find out why:
```bash
kubectl -n workshop describe pods -l app=quotes
```

**13. Add a ConfigMap and a Secret.** Apply `09-quotes-config.yaml`. The pods start. Then read the password:
```bash
kubectl -n workshop get secret quotes-secret -o jsonpath='{.data.password}' | base64 -d
```

❓ Is a Secret encrypted? *(No. Base64 is an encoding: anyone who can read it can decode it.)*

**14. Connect echo to quotes.** Uncomment the 6 `QUOTES_` lines and Apply. Answers now include a quote.

**15. Change the password.** Change it and Apply. Restart echo: errors. Restart quotes: fixed.

❓ Why did nothing break before the restart? *(Containers read their settings when they start.)*

## Scale

**16. Experiment with CPU and memory.** Lower the CPU limit: slower. Send `/alloc?mb=200`: the pod is killed. Ask for `64Gi`:
the pod waits forever. Then put the original values back.

❓ Why is CPU slowed down but memory killed? *(Memory already in use can't be taken back.)*

❓ Can a pod be slowed down even below its CPU limit? *(Yes, when the node is busy: only the request is
guaranteed. Busy neighbours share the CPU in proportion to their requests.)*

**17. Define an SLO.** Apply `07-slo.yaml`: 95% of requests within 500 ms.

**18. Break the SLO with fixed replicas.** Set `replicas: 1`, Apply, run **the SLO load test**. It turns red.

❓ Nothing failed. Why is the SLO broken? *(Answers that come too late break the promise too.)*

**19. Meet the SLO with an HPA.** Apply `05-hpa.yaml` and run the test again. Pods are added; it turns green.

## Bonus

**20. Debug a broken Service.** Apply `extras/broken-selector.yaml` and call **echo-broken**. Find the typo.

## Challenge

**21. The cheapest setup that meets the SLO.** Tune replicas, CPU and memory, and the autoscaler, then press
**Run the challenge**. The page shows your cost. Lowest cost that passes wins.

## When you are done
```bash
./scripts/teardown.sh
```

## kubectl cheat sheet
| Command | What it does |
|---|---|
| `kubectl get pods` | list pods |
| `kubectl describe pod <name>` | details and events: start here when something is wrong |
| `kubectl logs <pod>` | the app's output |
| `kubectl apply -f file.yaml` | create or update what the file describes |
| `kubectl delete -f file.yaml` | delete it |
