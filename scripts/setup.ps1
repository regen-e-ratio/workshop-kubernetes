# Creates the workshop cluster and installs the playground. Windows (PowerShell 5+ or 7).
# Usage:  powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')

$Cluster = 'workshop'
$MetricsVersion = 'v0.7.2'

function Say($msg)  { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Fail($msg) { Write-Host "`nx $msg" -ForegroundColor Red; exit 1 }
function Run { & $args[0] $args[1..($args.Length-1)]; if ($LASTEXITCODE -ne 0) { Fail "Command failed: $($args -join ' ')" } }

Say 'Checking prerequisites'
foreach ($tool in 'docker','kind','kubectl') {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { Fail "'$tool' is not installed. See README.md -> Install." }
}
docker info *> $null
if ($LASTEXITCODE -ne 0) { Fail 'Docker is installed but not running. Start Docker Desktop and retry.' }
kind version

$existing = (kind get clusters 2>$null) -split "`n"
if ($existing -contains $Cluster) {
  Say "Cluster '$Cluster' already exists - reusing it"
} else {
  Say 'Creating a 3-node kind cluster (1-2 min the first time)'
  Run kind create cluster --config cluster/kind-config.yaml
}
Run kubectl config use-context "kind-$Cluster"

Say 'Installing metrics-server (needed for CPU metrics + autoscaling)'
Run kubectl apply -f "https://github.com/kubernetes-sigs/metrics-server/releases/download/$MetricsVersion/components.yaml"
# kind's kubelets use self-signed certs, so metrics-server must skip TLS verification (local clusters only!).
# It also measures every 10 s instead of 15 s, so autoscaling reacts faster (the final challenge needs that).
$patch = '[{"op":"replace","path":"/spec/template/spec/containers/0/args","value":["--cert-dir=/tmp","--secure-port=10250","--kubelet-preferred-address-types=InternalIP,ExternalIP,Hostname","--kubelet-use-node-status-port","--kubelet-insecure-tls","--metric-resolution=10s","--kubelet-request-timeout=5s"]}]'
$patchFile = New-TemporaryFile
Set-Content -Path $patchFile -Value $patch -Encoding ascii
kubectl -n kube-system patch deployment metrics-server --type=json --patch-file $patchFile *> $null
Remove-Item $patchFile

# The HPA controller checks every 5 s instead of every 15 s. Same setting on every laptop, so
# challenge results stay comparable. (The controller manager is a static pod: the kubelet restarts it.)
$cm = '/etc/kubernetes/manifests/kube-controller-manager.yaml'
docker exec "$Cluster-control-plane" sh -c "grep -q horizontal-pod-autoscaler-sync-period $cm || sed -i 's|    - --leader-elect=true|    - --leader-elect=true\n    - --horizontal-pod-autoscaler-sync-period=5s|' $cm"

Say 'Building container images'
Run docker build -t workshop/echo:1.0 apps/echo
Run docker build -t workshop/playground:1.0 -f playground/Dockerfile .

Say 'Loading images into the cluster nodes (no registry needed)'
Run kind load docker-image workshop/echo:1.0 workshop/playground:1.0 --name $Cluster

Say 'Deploying the playground'
Run kubectl apply -f playground/k8s/playground.yaml
Run kubectl -n playground rollout restart deployment/playground
Run kubectl -n playground rollout status deployment/playground --timeout=180s
kubectl -n kube-system rollout status deployment/metrics-server --timeout=180s

Write-Host ''
Write-Host '  All set!  Open the playground:   http://localhost:30000' -ForegroundColor Green
Write-Host ''
Write-Host '     Try:   kubectl get nodes'
Write-Host '            kubectl get pods -A'
Write-Host '     Reset: .\scripts\teardown.ps1'
