#!/bin/bash
# Switches the "hindsight" systemd service between the vendored Hindsight 0.2.1
# and a separately installed Hindsight 1.3 (own venv, own database).
#
#   sudo scripts/switch-hindsight.sh upgrade    # run Hindsight 1.3 on port 8888
#   sudo scripts/switch-hindsight.sh rollback   # back to the vendored 0.2.1
#
# The switch is a systemd drop-in; the original unit file is not modified and the
# old 0.2.1 database (pg0 instance "hindsight") is left untouched, so rollback
# restores the previous state exactly. Other services (e.g. hindsight-gd) are not changed.
#
# Memories do not carry over between the two databases. To rebuild them from stored
# chats after upgrading:  npx tsx scripts/manage-memories.ts reprocess <character_id> <session_id>
set -euo pipefail

SERVICE=hindsight
DROPIN_DIR=/etc/systemd/system/${SERVICE}.service.d
DROPIN=${DROPIN_DIR}/hindsight-1.3.conf

# Where Hindsight 1.3 is installed (a venv containing bin/hindsight-api).
HINDSIGHT_HOME="${HINDSIGHT_HOME:-/home/mellowcake/.local/share/mellowcake-trials/hindsight-1.3}"
# Plain instruct models extract facts more reliably than roleplay finetunes.
HINDSIGHT_MODEL="${HINDSIGHT_MODEL:-llama3.1:8b}"
OLLAMA_BASE="${OLLAMA_BASE:-http://localhost:11434/v1}"
# Observation consolidation runs in the background after every retain. Its prompts (~5k tokens)
# exceed Ollama's default 4096-token context for OpenAI-style requests, so a small local model
# runs away until the request times out, retries for the better part of an hour and keeps evicting
# the chat model from VRAM. Mellowcake keeps its own relationship profile instead, so it is off.
ENABLE_OBSERVATIONS="${ENABLE_OBSERVATIONS:-false}"
# What fact extraction should keep. Without this a small model records play-by-play narration
# (gestures, sensations, who asked what): 39 "facts" from three short exchanges versus 19 lasting
# ones with it. Must not contain double quotes, percent signs or backslashes (systemd unit syntax).
RETAIN_MISSION="${RETAIN_MISSION:-Keep only lasting knowledge from this roleplay conversation: facts about the people (background, job, family, friends, preferences, dislikes, habits), plans and commitments with their dates, important events and decisions, and changes in the relationship between them. Do not record moment-by-moment actions, gestures, facial expressions, physical sensations, small talk, or what someone asked or said unless it reveals a lasting fact. Summarize an intimate or sexual scene as one fact about what happened and what it showed about their dynamic. Never record the same fact twice. A short exchange usually yields between 0 and 5 facts.}"
# Own embedded Postgres instance, separate from the 0.2.1 one (which listens on 5432).
DATABASE_URL="${DATABASE_URL:-pg0://mellowcake-hindsight:5433}"

if [ "$(id -u)" -ne 0 ]; then
    echo "Run with sudo: sudo $0 ${1:-upgrade}" >&2
    exit 1
fi

wait_healthy() {
    echo -n "Waiting for Hindsight on port 8888"
    for _ in $(seq 1 60); do
        if curl -fs -m 2 http://127.0.0.1:8888/health >/dev/null 2>&1; then
            echo " - healthy."
            return 0
        fi
        echo -n "."
        sleep 3
    done
    echo
    echo "Hindsight did not become healthy. Check: journalctl -u ${SERVICE} -n 50" >&2
    return 1
}

case "${1:-}" in
upgrade)
    if [ ! -x "${HINDSIGHT_HOME}/venv/bin/hindsight-api" ]; then
        echo "Hindsight 1.3 not found at ${HINDSIGHT_HOME}/venv/bin/hindsight-api" >&2
        exit 1
    fi
    mkdir -p "${DROPIN_DIR}"
    # EnvironmentFile is cleared on purpose: values from a file override Environment= lines,
    # and .env.local still carries the settings for the old version.
    cat > "${DROPIN}" <<EOF
[Service]
WorkingDirectory=${HINDSIGHT_HOME}
EnvironmentFile=
Environment=HINDSIGHT_API_DATABASE_URL=${DATABASE_URL}
Environment=HINDSIGHT_API_LLM_PROVIDER=ollama
Environment=HINDSIGHT_API_LLM_API_KEY=ollama
Environment=HINDSIGHT_API_LLM_MODEL=${HINDSIGHT_MODEL}
Environment=HINDSIGHT_API_LLM_BASE_URL=${OLLAMA_BASE}
Environment=HINDSIGHT_API_ENABLE_OBSERVATIONS=${ENABLE_OBSERVATIONS}
Environment="HINDSIGHT_API_RETAIN_MISSION=${RETAIN_MISSION}"
ExecStart=
ExecStart=${HINDSIGHT_HOME}/venv/bin/hindsight-api --host 127.0.0.1 --port 8888
EOF
    systemctl daemon-reload
    systemctl restart "${SERVICE}"
    wait_healthy
    echo "Hindsight 1.3 is live (model: ${HINDSIGHT_MODEL}, database: ${DATABASE_URL})."
    echo "Roll back with: sudo $0 rollback"
    ;;
rollback)
    rm -f "${DROPIN}"
    rmdir "${DROPIN_DIR}" 2>/dev/null || true
    systemctl daemon-reload
    systemctl restart "${SERVICE}"
    wait_healthy
    echo "Back on the vendored Hindsight 0.2.1."
    ;;
*)
    echo "Usage: sudo $0 upgrade|rollback" >&2
    exit 1
    ;;
esac
