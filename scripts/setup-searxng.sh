#!/usr/bin/env bash
# Sets up the search service the characters use to look things up on the internet:
# a private SearXNG instance in Docker, reachable from this machine only.
#
#   bash scripts/setup-searxng.sh            # install or update, then start
#   bash scripts/setup-searxng.sh remove     # stop and remove the container
#
# The app finds it at SEARCH_URL (default http://127.0.0.1:8890).
set -euo pipefail

NAME=mellowcake-searxng
PORT="${SEARXNG_PORT:-8890}"
IMAGE="${SEARXNG_IMAGE:-searxng/searxng:latest}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/mellowcake-searxng"
SETTINGS="$CONFIG_DIR/settings.yml"

if [ "${1:-}" = "remove" ]; then
    docker rm -f "$NAME" >/dev/null 2>&1 && echo "Removed $NAME." || echo "$NAME was not running."
    exit 0
fi

mkdir -p "$CONFIG_DIR"
if [ ! -f "$SETTINGS" ]; then
    # The key only signs SearXNG's own links; it is made here so it is never in the repository.
    KEY="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    cat > "$SETTINGS" <<EOF
# Private SearXNG for Mellowcake AI. Created by scripts/setup-searxng.sh.
use_default_settings: true
server:
  secret_key: "$KEY"
  # Only the app on this machine talks to it, so no rate limiting is needed.
  limiter: false
  image_proxy: false
search:
  # The app asks for JSON; SearXNG refuses that format unless it is listed here.
  formats:
    - html
    - json
EOF
    chmod 644 "$SETTINGS"
    echo "Wrote $SETTINGS"
fi

docker pull "$IMAGE"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --restart unless-stopped \
    -p "127.0.0.1:${PORT}:8080" \
    -v "$SETTINGS:/etc/searxng/settings.yml:ro" \
    "$IMAGE" >/dev/null

echo "Waiting for SearXNG on 127.0.0.1:${PORT} ..."
for _ in $(seq 1 30); do
    if curl -fsS -m 5 "http://127.0.0.1:${PORT}/search?q=test&format=json" >/dev/null 2>&1; then
        echo "SearXNG is up and answers JSON searches."
        exit 0
    fi
    sleep 2
done
echo "SearXNG did not answer in time. Check: docker logs $NAME" >&2
exit 1
