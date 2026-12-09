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
# The standalone HAR selector is required; never fall back to an app build.
if ! report="$(arkui-hvigor "$PWD" --har-module embedding --mode release --directory "$PWD/build" --json)"; then
  printf '%s\n' "$report" >&2
  exit 1
fi
printf '%s\n' "$report"
# The wrapper can report unavailable with exit status zero. Require its
# successful report for the exact artifact, not just an old file on disk.
python3 -c '
import json
from pathlib import Path
import sys

report = json.load(sys.stdin)
artifact = Path("build/embedding.har")
if (report.get("status") != "ok" or report.get("output") != str(artifact.resolve())
        or artifact.is_symlink() or not artifact.is_file() or artifact.stat().st_size == 0):
    raise SystemExit("No successful standalone embedding HAR output")
' <<< "$report"
