#!/usr/bin/env bash
# Library-only build entry. No application source, signing or publishing.
set -euo pipefail
cd "$(dirname "$0")"
if [[ -n "${DEAL_NATIVE_TEST_MODE:-}" ]]; then
  echo 'Production library build refuses local-candidate mode.' >&2
  exit 1
fi
python3 ../tools/ohos/prepare.py
stage="$(node ../tools/ohos/build-native.cjs)"
python3 ../tools/ohos/gen_controller_bundle.py --stage "$stage" \
  --output embedding/src/main/cpp/controller_bundle.h
# The installed arkui-hvigor exposes assembleApp only; it cannot build an
# independent HAR. Do not substitute a HAP or invoke the SDK directly.
echo 'BLOCKED: SDK wrapper must support independent assembleHar and report the .har output.' >&2
exit 1
