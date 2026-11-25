#!/usr/bin/env bash
# Creates the workshop cluster and installs the playground. macOS + Linux (and WSL).
# Usage: ./scripts/setup.sh
set -euo pipefail
cd "$(dirname "$0")/.."

CLUSTER=workshop
METRICS_VERSION=v0.7.2

say()  { printf "\n\033[1;34m==>\033[0m %s\n" "$*"; }
fail() { printf "\n\033[1;31mx\033[0m %s\n" "$*"; exit 1; }

say "Checking prerequisites"
for tool in docker kind kubectl; do
  command -v "$tool" >/dev/null 2>&1 || fail "'$tool' is not installed. See README.md → Install."
done
docker info >/dev/null 2>&1 || fail "Docker is installed but not running. Start Docker Desktop (or the docker service) and retry."
echo "docker $(docker version --format '{{.Server.Version}}') · $(kind version) · kubectl $(kubectl version --client -o json | grep -m1 gitVersion | cut -d'"' -f4)"

if kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  say "Cluster '$CLUSTER' already exists — reusing it"
else
  say "Creating a 3-node kind cluster (≈1–2 min the first time)"
  kind create cluster --config cluster/kind-config.yaml
fi
kubectl config use-context "kind-$CLUSTER" >/dev/null

say "Installing metrics-server (needed for CPU metrics + autoscaling)"
kubectl apply -f "https://github.com/kubernetes-sigs/metrics-server/releases/download/${METRICS_VERSION}/components.yaml" >/dev/null
# kind's kubelets use self-signed certs, so metrics-server must skip TLS verification (local clusters only!).
# It also measures every 10 s instead of 15 s, so autoscaling reacts faster (the final challenge needs that).
kubectl -n kube-system patch deployment metrics-server --type=json \
  -p='[{"op":"replace","path":"/spec/template/spec/containers/0/args","value":["--cert-dir=/tmp","--secure-port=10250","--kubelet-preferred-address-types=InternalIP,ExternalIP,Hostname","--kubelet-use-node-status-port","--kubelet-insecure-tls","--metric-resolution=10s","--kubelet-request-timeout=5s"]}]' >/dev/null

# The HPA controller checks every 5 s instead of every 15 s. Same setting on every laptop, so
# challenge results stay comparable. (The controller manager is a static pod: the kubelet restarts it.)
docker exec "$CLUSTER-control-plane" sh -c "grep -q horizontal-pod-autoscaler-sync-period /etc/kubernetes/manifests/kube-controller-manager.yaml || sed -i 's|    - --leader-elect=true|    - --leader-elect=true\\n    - --horizontal-pod-autoscaler-sync-period=5s|' /etc/kubernetes/manifests/kube-controller-manager.yaml"

say "Building container images"
docker build -t workshop/echo:1.0 apps/echo
docker build -t workshop/playground:1.0 -f playground/Dockerfile .

say "Loading images into the cluster nodes (no registry needed)"
kind load docker-image workshop/echo:1.0 workshop/playground:1.0 --name "$CLUSTER"

say "Deploying the playground"
kubectl apply -f playground/k8s/playground.yaml
kubectl -n playground rollout restart deployment/playground >/dev/null
kubectl -n playground rollout status deployment/playground --timeout=180s
kubectl -n kube-system rollout status deployment/metrics-server --timeout=180s || echo "(metrics-server still starting — CPU data will appear in a minute)"

cat <<MSG

  ✅  All set!  Open the playground:   http://localhost:30000

     Try:   kubectl get nodes
            kubectl get pods -A
     Reset: ./scripts/teardown.sh

MSG
