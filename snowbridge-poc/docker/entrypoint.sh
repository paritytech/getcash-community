#!/usr/bin/env bash
# Container entrypoint: runs setup.sh (the full flow, or the flag it is given), then copies RESULTS.md and the logs to /out.
# With --stay first, the stack keeps running afterwards until the container is stopped.
# With --demo, setup.sh runs the live demo in the foreground until the container is stopped (that implies --stay for a demo that
# fails) and the demo wallet is copied to /out as soon as the demo has written it; a wallet already in /out keeps its key.
# The deploy keys go to /out/keys.env and come back from there, so a new run deploys to the same addresses.
# The exit status is setup.sh's: 0 only when every scenario passed, or when the demo was stopped.
set -uo pipefail

POC_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
out=${GC_OUT_DIR:-/out}
logs=${GC_E2E_WORK:?GC_E2E_WORK is required}/logs
expose_ports=${GC_EXPOSE_PORTS:-9944 11144 12144}
wallet=$POC_DIR/e2e/data/demo/wallet.json
keys=$POC_DIR/e2e/.env.local

# Keys from an earlier run: on a fresh chain the deploy keeps them, so every contract lands at the same address again.
if [[ -f $out/keys.env ]]; then install -m 0600 "$out/keys.env" "$keys"; fi
save_keys() {
  if [[ -f $keys ]]; then
    install -m 0600 "$keys" "$out/keys.env"
    chown --reference="$out" "$out/keys.env" || true
  fi
}

stay=0 demo=0
if [[ ${1:-} == --stay ]]; then stay=1; shift; fi
for arg in "$@"; do
  if [[ $arg == --demo ]]; then demo=1 stay=1; fi
done

# shellcheck disable=SC2086
node "$POC_DIR/docker/expose.mjs" $expose_ports &

# The file the demo writes at every start, so the one from an earlier run does not count.
publish_wallet() {
  local started=$1
  until [[ $wallet -nt $started ]]; do sleep 1; done
  install -m 0600 "$wallet" "$out/wallet.json"
  chown --reference="$out" "$out/wallet.json" || true
  save_keys
  printf "\n== the demo wallet is copied to %s/wallet.json (snowbridge-poc/out with the README's docker run)\n" "$out"
}

if (( demo )) && [[ -d $out ]]; then
  # The key from an earlier run keeps the MetaMask account; -p keeps the old mtime, so publish_wallet waits for this run's file.
  if [[ -f $out/wallet.json ]]; then
    mkdir -p "$(dirname "$wallet")"
    install -p -m 0600 "$out/wallet.json" "$wallet"
  fi
  started=$(mktemp)
  publish_wallet "$started" &
  export GC_DEMO_WALLET="$out/wallet.json, on the host snowbridge-poc/out/wallet.json with the README's docker run"
fi

stopped=0
stop_setup() {
  stopped=1
  kill -TERM "$setup_pid" 2>/dev/null || true
}

# In the background so that docker stop reaches setup.sh while it runs: bash holds a signal back until a foreground command ends.
"$POC_DIR/setup.sh" "$@" &
setup_pid=$!
trap stop_setup TERM INT
wait "$setup_pid"
status=$?
# a trapped signal ends the first wait early, while setup.sh is still shutting down
if (( stopped )); then
  wait "$setup_pid"
  status=$?
fi
trap - TERM INT

if [[ -d $out ]]; then
  mkdir -p "$out/logs" "$out/stack-logs"
  cp -f "$POC_DIR/e2e/RESULTS.md" "$out/" 2>/dev/null || true
  cp -rf "$logs/." "$out/logs/" 2>/dev/null || true
  cp -f "${OUTPUT_DIR:-/tmp/snowbridge-v2}"/*.log "$out/stack-logs/" 2>/dev/null || true
  cp -rf "$POC_DIR/e2e/data" "$out/" 2>/dev/null || true
  rm -f "$out/data/demo/wallet.json"
  save_keys
  chown -R --reference="$out" "$out/logs" "$out/stack-logs" "$out/data" "$out/RESULTS.md" 2>/dev/null || true
fi

if (( status != 0 && ! stopped )); then
  for log in stack.log stack-memcap.log; do
    if [[ -f $logs/$log ]]; then printf '\n== tail of %s\n' "$log" >&2; tail -n 40 "$logs/$log" >&2; fi
  done
fi

if (( stopped )); then exit "$status"; fi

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
