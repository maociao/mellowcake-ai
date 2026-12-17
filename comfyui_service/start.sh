#!/bin/bash

# Ensure we are in the script's directory
cd "$(dirname "$0")"

if [ ! -d "venv" ]; then
    echo "Virtual environment not found. Please run ./setup.sh first."
    exit 1
fi

source venv/bin/activate

# Default port
PORT=8188

# Check if PORT env var is set
if [ ! -z "$COMFY_PORT" ]; then
    PORT=$COMFY_PORT
fi

echo "Starting ComfyUI on port $PORT..."
# Pass extra args effectively
python ComfyUI/main.py --listen 0.0.0.0 --port $PORT "$@"
