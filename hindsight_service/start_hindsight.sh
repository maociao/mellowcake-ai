#!/bin/bash
# Starts the Hindsight memory service by hand (the systemd unit does the same).
# Install first:  cd hindsight_service && uv sync --frozen
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -x .venv/bin/hindsight-api ]; then
    echo "Hindsight is not installed. Run: cd hindsight_service && uv sync --frozen" >&2
    exit 1
fi

set -a
source ./hindsight.env
if [ -f ./hindsight.local.env ]; then
    source ./hindsight.local.env
fi
set +a

echo "Starting Hindsight on 127.0.0.1:8888 (model: ${HINDSIGHT_API_LLM_MODEL})..."
exec .venv/bin/hindsight-api --host 127.0.0.1 --port 8888
