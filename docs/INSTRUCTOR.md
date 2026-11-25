# Instructor notes

**Show all panels** (top of the page) shows every panel regardless of the current step. Handy when presenting.

## SLO steps (17–19)

The SLO is a ConfigMap (`manifests/07-slo.yaml`); the playground reads it and judges the running load test over a
rolling window. Requests still waiting for an answer count as slow, so an overloaded pod shows up as a violation,
not as missing data.

The SLO load test sends 8 requests/s to `/work?ms=100`. One pod at `limits.cpu: 500m` serves about 5 per second, so
with `replicas: 1` p95 reaches several seconds. If the HPA already has several pods when the test starts (the pod
was still busy from the last run), the SLO just stays green: wait a minute between tests.

## The challenge (step 21)

Everyone gets the same 4-minute load against Service `echo`: `/work?ms=50`, 30 s at 4 req/s, a 2-minute ramp to
30 req/s, 50 s at 30, then 40 s at 4. A run passes if, over the whole run, p95 ≤ 500 ms and errors ≤ 1%. Latency
is measured from when each request was *due*, so an overloaded service can't hide behind a slow load generator.

**Cost** is billed on *reserved* capacity: every pod selected by Service `echo`, for each second it is on a node,
at max(request, limit), at $0.04 per vCPU-hour and $0.005 per GiB-hour. No limit = billed as 2 vCPU / 4 GiB.
A run doesn't count if it goes over 2 vCPU reserved, if the setup changes during the run, or if another load test
replaces it. **Copy my best result** gives students one line to paste into a chat or a sheet.

**Why results are comparable between laptops**
* Each request burns 50 ms of CPU *time*, so a pod's capacity depends on its CPU limit, not the machine's speed.
* Cost depends only on the configuration, never on measured usage.
* The 2 vCPU cap fits in a 4-CPU Docker VM, so nobody's laptop slows them down.
* Setup makes metrics-server measure every 10 s and the HPA check every 5 s. With the defaults (15 s each) the
  HPA reacted after ~85 s and no autoscaled setup could pass.

Timing still differs a little (pod start-up, metrics lag): treat results within a few percent as a tie. Simulator
runs are marked: its HPA reacts faster than a real one.

**Reference runs** (kind on an M-series Mac, Colima with 4 CPUs):

| Setup | Result | p95 | $/month |
|---|---|---|---|
| 2 replicas, cpu limit 1000m, no HPA | pass | ~130 ms | 59.31 |
| HPA 1–2 @ 40%, cpu 1000m/1000m | pass | ~130 ms | 44.80 |
| HPA 2–4 @ 40%, cpu 500m/500m | borderline: passed once, failed once | 320–600 ms | ~45 |
| HPA 1–4 @ 40% or 60%, cpu 500m/500m | fail: scales too late | 2–9 s | 37–39 |
| 1 replica, cpu 1000m | fail | ~11 s | 29.66 |
| HPA 1–10 @ 50%, cpu 100m/500m (step 19's HPA) | doesn't count: 5 vCPU, over the cap | ~100 ms | 89.40 |

Costs repeat within about 1%; latency near the limit varies between runs (a lesson in itself: leave headroom).

## Running the playground elsewhere

`cd playground && npm install && npm start` runs it on the laptop against the current kubectl context (minikube,
Docker Desktop's Kubernetes, k3d…). Requests to Services then go through the API server's service proxy. For the
NodePort step on minikube use `minikube service echo-public -n workshop --url`.
