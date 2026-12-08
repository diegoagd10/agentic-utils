#!/usr/bin/env bash
# Installs what record-video needs into the skill folder: Playwright, its Chromium, xterm.js and an
# ffmpeg with libx264. Safe to run again. Needs network access on the first run.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ ! -d node_modules/playwright ] || [ ! -d node_modules/@xterm/xterm ] || [ ! -x node_modules/ffmpeg-static/ffmpeg ]; then
  npm install --no-audit --no-fund --foreground-scripts
fi
if [ ! -x node_modules/ffmpeg-static/ffmpeg ]; then
  # npm may skip install scripts; ffmpeg-static downloads its binary in one.
  node node_modules/ffmpeg-static/install.js
fi
node -e "const p=require('playwright');process.exit(require('fs').existsSync(p.chromium.executablePath())?0:1)" \
  || npx --no-install playwright install chromium
exec node scripts/record-video.mjs doctor
