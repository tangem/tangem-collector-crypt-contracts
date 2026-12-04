#!/usr/bin/env bash
# An actual loader upgrade preserves pre-existing state and accepts transactions
# built with the historical mainnet IDL, including owner and admin updates.
# Starts its own localhost validator and generates disposable local signers.
set -euo pipefail
cd "$(dirname "$0")/.."

: "${AGAVE_BIN:?Set AGAVE_BIN to a compatible Agave release bin directory}"
: "${VAULT_SBF_PATH:?Set VAULT_SBF_PATH to the exact candidate v3 executable}"
: "${V3_BUILD_LOG:?Set V3_BUILD_LOG to the completed candidate v3 build log}"
python3 scripts/check_build.py --binary "$VAULT_SBF_PATH" --log "$V3_BUILD_LOG" --expect-sbpf 3
node tests/audit-upgrade.cjs
