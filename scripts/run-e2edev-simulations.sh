#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DOCS_DIR="${DOCS_DIR:-$ROOT_DIR/docs/E2EDev_sampled}"
SANDBOX_DIR="${SANDBOX_DIR:-/home/beomseok/sandbox}"
IMAGE="${IMAGE:-opencode}"
CONFIG_TEMPLATE="${CONFIG_TEMPLATE:-$ROOT_DIR/configuration_template/simulation.json}"
AGENT_MODEL="${AGENT_MODEL:-qwen3.5:27b}"

if ! command -v jq >/dev/null 2>&1; then
  echo "jq is required" >&2
  exit 1
fi

if [ ! -d "$DOCS_DIR" ]; then
  echo "Docs directory not found: $DOCS_DIR" >&2
  exit 1
fi

for requirement_file in "$DOCS_DIR"/*/requirement.md; do
  [ -f "$requirement_file" ] || continue

  bench="$(basename "$(dirname "$requirement_file")")"
  workspace="$SANDBOX_DIR/$bench"
  container_requirement="/docs/E2EDev_sampled/$bench/requirement.md"

  mkdir -p "$workspace"

  sim_config="$(
    jq -c --arg req "$container_requirement" --arg agent_model "$AGENT_MODEL" '
      .external_context = $req
      | .requirements_path = $req
      | .agent_model = $agent_model
      | .auto_start_simulation = true
      | .exit_after_simulation = true
      | .post_simulation_logging = true
    ' "$CONFIG_TEMPLATE"
  )"

  echo "Running simulation for $bench"
  docker run --rm \
    --shm-size=2gb \
    -v "$workspace:/workspace" \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "$ROOT_DIR/configuration_template:/.opencode" \
    -v "$ROOT_DIR/docs:/docs:ro" \
    -w /workspace \
    --add-host=host.docker.internal:host-gateway \
    -e SIMULATION_CONFIG_JSON="$sim_config" \
    -e OLLAMA_HOST="http://host.docker.internal:11434/v1" \
    "$IMAGE"
done
