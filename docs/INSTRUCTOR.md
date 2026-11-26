# Instructor notes

## Running the session
* Demo steps 1–5 on the projector, then let everyone work at their own pace.
* Tick **show all panels** (top of the page) to see every panel at once.
* No Docker for someone? `cd playground && npm install && npm run mock` runs a simulated cluster (Node.js 20+).
* Leave 20 minutes for the challenge: each run takes 4 minutes.

## SLO steps (17–19)
If the SLO stays green in step 18, the pod was still busy from an earlier test and the autoscaler had already
added pods. Wait a minute between tests.

## The challenge (step 21)
The rules are on the page. Results are comparable between laptops because:
* each request costs a fixed amount of CPU *time*, so speed depends on the CPU limit, not the laptop;
* cost is computed from the setup, never measured;
* the 2 vCPU cap fits in every 4-CPU Docker, so no laptop slows anyone down.

Treat results within a few percent as a tie. Simulator results don't count: its autoscaler is faster.

What to expect (kind on a 4-CPU Mac):

| Setup | Result | $/month |
|---|---|---|
| 2 replicas, CPU limit 1000m | pass | 59 |
| Autoscaler 1–2 pods at 40%, CPU 1000m | pass | 45 |
| Autoscaler 1–4 pods at 40–60%, CPU 500m | fail: scales too late | 37–39 |
| 1 replica, CPU 1000m | fail | 30 |
