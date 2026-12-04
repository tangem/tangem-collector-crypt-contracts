#!/usr/bin/env bash
# L-1 regression suite against the selected v3 vault and a source-built hook.
# Both programs are loaded at genesis in an isolated localhost validator.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${AGAVE_BIN:?Set AGAVE_BIN to Agave 4.4.0 bin directory}"
: "${ANCHOR_WALLET:?Use a separate local-only test payer}"
: "${VAULT_SBF_PATH:?Set VAULT_SBF_PATH to the exact v3 vault artifact}"
: "${V3_BUILD_LOG:?Set V3_BUILD_LOG to its build log}"
hook_artifact="${AUDIT_HOOK_SBF_PATH:-target/fixtures/audit_transfer_hook.so}"
hook_log="${AUDIT_HOOK_BUILD_LOG:-target/audit-hook-build.log}"
hook_id="3mg7sM6RFEBHiiFotFNfvteH1WdFcc9cujKuPaqZdfDz"
python3 scripts/check_build.py --binary "$VAULT_SBF_PATH" --log "$V3_BUILD_LOG" --expect-sbpf 3
python3 scripts/check_build.py --binary "$hook_artifact" --log "$hook_log" --expect-sbpf 3 --fixture audit-transfer-hook
program_id="$(node -p 'require("./idl/tangem_gacha_vault.json").address')"
authority="$("$AGAVE_BIN/solana-keygen" pubkey "$ANCHOR_WALLET")"
run_dir="$(mktemp -d "${TMPDIR:-/tmp}/tangem-audit-l1.XXXXXX")"
validator_pid=""
cleanup() {
  if [ -n "$validator_pid" ]; then
    kill "$validator_pid" 2>/dev/null || true
    wait "$validator_pid" 2>/dev/null || true
  fi
  mkdir -p target
  cp "$run_dir/validator.log" target/audit-l1-validator.log 2>/dev/null || true
  cp "$run_dir/ledger/validator.log" target/audit-l1-validator-runtime.log 2>/dev/null || true
  rm -rf "$run_dir"
}
trap cleanup EXIT
export ANCHOR_PROVIDER_URL="http://127.0.0.1:18799"
"$AGAVE_BIN/solana-test-validator" \
  --ledger "$run_dir/ledger" --bind-address 127.0.0.1 \
  --rpc-port 18799 --faucet-port 19799 --gossip-port 23001 \
  --dynamic-port-range 23000-23100 --mint "$authority" \
  --upgradeable-program "$program_id" "$VAULT_SBF_PATH" "$authority" \
  --bpf-program "$hook_id" "$hook_artifact" \
  > "$run_dir/validator.log" 2>&1 &
validator_pid=$!
ready=false
for attempt in $(seq 1 120); do
  if ! kill -0 "$validator_pid" 2>/dev/null; then
    cat "$run_dir/validator.log"
    exit 1
  fi
  if node -e 'fetch(process.env.ANCHOR_PROVIDER_URL, {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({jsonrpc:"2.0",id:1,method:"getSlot",params:[{commitment:"confirmed"}]}), signal:AbortSignal.timeout(500)}).then(r=>r.json()).then(r=>process.exit(r.result>=3?0:1)).catch(()=>process.exit(1))'; then
    ready=true
    break
  fi
  sleep 0.25
done
[ "$ready" = true ] || { cat "$run_dir/validator.log"; exit 1; }

"$AGAVE_BIN/solana" --url "$ANCHOR_PROVIDER_URL" --commitment confirmed \
  program dump "$program_id" "$run_dir/vault.so"
"$AGAVE_BIN/solana" --url "$ANCHOR_PROVIDER_URL" --commitment confirmed \
  program dump "$hook_id" "$run_dir/hook.so"
python3 - "$VAULT_SBF_PATH" "$run_dir/vault.so" "$hook_artifact" "$run_dir/hook.so" <<'PY'
import hashlib
from pathlib import Path
import sys
for expected_path, actual_path in zip(sys.argv[1::2], sys.argv[2::2]):
    expected, actual = Path(expected_path).read_bytes(), Path(actual_path).read_bytes()
    if actual[:len(expected)] != expected or any(actual[len(expected):]):
        raise SystemExit(f"Loaded executable mismatch: {expected_path}")
    print(f"Verified local executable: {hashlib.sha256(expected).hexdigest()}")
PY
yarn run ts-mocha -p ./tsconfig.json -t 1000000 tests/audit-l1.ts "$@"
