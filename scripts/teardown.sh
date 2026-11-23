#!/usr/bin/env bash
# Deletes the whole workshop cluster (all Docker containers it created).
set -euo pipefail
kind delete cluster --name workshop
