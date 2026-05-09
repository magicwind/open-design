#!/bin/sh
# Entrypoint: switches between single-user (daemon direct) and multi-user (gateway) mode.
# Set MULTIUSER=true to enable multi-user mode with Cognito auth.

if [ "$MULTIUSER" = "true" ]; then
  echo "[entrypoint] Starting in MULTI-USER mode (gateway + per-user daemons)"
  exec node /app/gateway/server.js
else
  echo "[entrypoint] Starting in SINGLE-USER mode (daemon direct)"
  exec node /app/apps/daemon/dist/cli.js --no-open
fi
