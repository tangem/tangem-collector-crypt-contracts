#!/usr/bin/env bash
# L-3: successful payments/config updates remain observable without event logs.
# Uses an isolated localhost validator and disposable in-memory signers.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${AGAVE_BIN:?Set AGAVE_BIN to a compatible Agave release bin directory}"
: "${VAULT_SBF_PATH:?Set VAULT_SBF_PATH to the exact candidate v3 executable}"
: "${V3_BUILD_LOG:?Set V3_BUILD_LOG to the completed candidate v3 build log}"
python3 scripts/check_build.py --binary "$VAULT_SBF_PATH" --log "$V3_BUILD_LOG" --expect-sbpf 3
node tests/audit-l3.cjs
