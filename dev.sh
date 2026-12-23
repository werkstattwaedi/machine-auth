#!/usr/bin/env bash
# Copyright Offene Werkstatt Wädenswil
# SPDX-License-Identifier: MIT
#
# One-command dev environment startup.
# Checks prerequisites, builds if needed, then starts all services.

set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

info() { echo -e "${GREEN}[dev]${NC} $1"; }
warn() { echo -e "${YELLOW}[dev]${NC} $1"; }
error() { echo -e "${RED}[dev]${NC} $1"; exit 1; }

FRESH=false
for arg in "$@"; do
  case "$arg" in
    --fresh) FRESH=true ;;
  esac
done

# Check prerequisites
command -v node >/dev/null 2>&1 || error "node is required. Install Node.js 24+ (see .nvmrc)."
command -v firebase >/dev/null 2>&1 || error "firebase CLI is required. Run: npm i -g firebase-tools"

NODE_VERSION=$(node -v | cut -d'v' -f2 | cut -d'.' -f1)
if [ "$NODE_VERSION" -lt 24 ]; then
  error "Node.js 24+ required, found $(node -v)"
fi

# Install all workspaces (shared, web/*, functions, kiosk, scripts) at root
if [ ! -d "node_modules" ]; then
  info "Installing all workspace dependencies..."
  npm install
fi

# Build shared TS package if needed (consumed by web + functions + kiosk)
if [ ! -d "shared/dist" ]; then
  info "Building @oww/shared..."
  npm run build:shared
fi

# Build functions if needed
if [ ! -d "functions/lib" ]; then
  info "Building functions..."
  (cd functions && npm run build)
fi

# Generate env files from operations config
info "Generating environment files..."
npm run generate-env

if [ "$FRESH" = true ]; then
  warn "Fresh start requested — clearing persisted emulator data..."
  rm -rf firebase-data
fi

if [ -d "firebase-data" ]; then
  info "Restoring emulator data from previous session."
else
  info "No persisted data found — starting with empty emulators."
  info "  Run 'npm run seed' after startup to populate test data."
fi

info "Starting dev environment..."
info "  Emulator UI:  http://localhost:4000"
info "  Functions:    http://localhost:5001"
info "  Checkout:     https://localhost:5173"
info "  Admin:        https://localhost:5174"
info "  MCP app:      http://localhost:5175"
info "  Hosting:      http://localhost:5050"
info ""
info "Press Ctrl+C to stop all services."
info "  Tip: use './dev.sh --fresh' to start with empty emulators."
echo ""

npm run dev
