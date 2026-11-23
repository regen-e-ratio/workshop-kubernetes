#!/usr/bin/env bash
# Pre-workshop check: run this at home, before the session. macOS + Linux.
ok=1
for tool in docker kind kubectl; do
  if command -v "$tool" >/dev/null 2>&1; then echo "✓ $tool"; else echo "✗ $tool missing"; ok=0; fi
done
docker info >/dev/null 2>&1 && echo "✓ docker daemon running" || { echo "✗ docker daemon not running"; ok=0; }
mem=$(docker info --format '{{.MemTotal}}' 2>/dev/null || echo 0)
[ "$mem" -gt 3800000000 ] 2>/dev/null && echo "✓ docker memory $((mem/1024/1024)) MiB" || echo "! docker has < 4 GiB memory — raise it in Docker Desktop settings"
[ $ok = 1 ] && echo -e "\nReady. Run ./scripts/setup.sh" || echo -e "\nInstall the missing tools — see README.md"
