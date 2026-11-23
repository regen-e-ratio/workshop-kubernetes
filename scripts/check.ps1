# Pre-workshop check: run this at home, before the session. Windows PowerShell.
$ok = $true
foreach ($tool in 'docker','kind','kubectl') {
  if (Get-Command $tool -ErrorAction SilentlyContinue) { Write-Host "OK  $tool" } else { Write-Host "MISSING  $tool" -ForegroundColor Red; $ok = $false }
}
docker info *> $null
if ($LASTEXITCODE -eq 0) { Write-Host 'OK  docker daemon running' } else { Write-Host 'Docker is not running' -ForegroundColor Red; $ok = $false }
if ($ok) { Write-Host "`nReady. Run .\scripts\setup.ps1" -ForegroundColor Green } else { Write-Host "`nInstall the missing tools - see README.md" }
