#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
deploy_preview() (
  cd "$1"
  vercel deploy --environment preview --project "$2" --scope kdeerthi-2182s-projects --yes
)
deploy_preview trash evergreen-recorder
deploy_preview audit evergreen-waste-audit
