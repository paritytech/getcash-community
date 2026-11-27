#!/usr/bin/env bash
# Container entrypoint: runs setup.sh (the full flow, or the flag it is given), then copies RESULTS.md and the logs to /out.
# With --stay first, the stack keeps running afterwards until the container is stopped.
# The exit status is setup.sh's: 0 only when every scenario passed.
set -uo pipefail

POC_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
out=${GC_OUT_DIR:-/out}
logs=${GC_E2E_WORK:?GC_E2E_WORK is required}/logs
expose_ports=${GC_EXPOSE_PORTS:-9944 11144 12144}

stay=0
if [[ ${1:-} == --stay ]]; then stay=1; shift; fi

# shellcheck disable=SC2086
node "$POC_DIR/docker/expose.mjs" $expose_ports &

status=0
"$POC_DIR/setup.sh" "$@" || status=$?

if [[ -d $out ]]; then
  mkdir -p "$out/logs" "$out/stack-logs"
  cp -f "$POC_DIR/e2e/RESULTS.md" "$out/" 2>/dev/null || true
  cp -rf "$logs/." "$out/logs/" 2>/dev/null || true
  cp -f "${OUTPUT_DIR:-/tmp/snowbridge-v2}"/*.log "$out/stack-logs/" 2>/dev/null || true
  cp -rf "$POC_DIR/e2e/data" "$out/" 2>/dev/null || true
fi

if (( status != 0 )); then
  for log in stack.log stack-memcap.log; do
    if [[ -f $logs/$log ]]; then printf '\n== tail of %s\n' "$log" >&2; tail -n 40 "$logs/$log" >&2; fi
  done
fi

if (( stay )); then
  cat <<'EOF'

== the stack stays up until the container is stopped (docker stop)
  Asset Hub    https://polkadot.js.org/apps/?rpc=ws://127.0.0.1:12144#/explorer
  Bridge Hub   https://polkadot.js.org/apps/?rpc=ws://127.0.0.1:11144#/explorer
  Relay chain  https://polkadot.js.org/apps/?rpc=ws://127.0.0.1:9944#/explorer
  Ethereum     http://127.0.0.1:8545 (chain id 11155111)
EOF
  trap 'exit "$status"' TERM INT
  sleep infinity &
  wait $!
fi
exit "$status"
