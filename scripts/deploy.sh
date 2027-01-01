#!/usr/bin/env bash
# Production deploy without git metadata (Vercel Hobby blocks deploys whose commit author isn't a team member).
# Usage: nix develop --command scripts/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."
# What goes live is a commit that passed the checks, not whatever lies in the folder.
if [ -n "$(git status --porcelain)" ]; then echo "Commit or set aside your changes first." >&2; exit 1; fi
npm run typecheck && npm test
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT
tar --exclude=./.git --exclude=./node_modules --exclude=./.next --exclude=./data --exclude='./.env*' --exclude=./public/_review -cf - . | tar -xf - -C "$OUT"
cd "$OUT" && vercel deploy --prod --yes
