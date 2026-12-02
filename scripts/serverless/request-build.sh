#!/usr/bin/env bash
# Submit a build to the serverless factory and fetch the result.
# For agents (CTO, Open Cortex Code, Builder, QA, REDLAC, ACDA) and humans alike.
#
# Needs: gh (GitHub CLI) authenticated with a token that has "actions: write" on
# cortexAI-2025/apk-factory, plus unzip and sha256sum.
#
#   scripts/serverless/request-build.sh \
#     --repo AiWorkPay-SASU/AFUS-MA --commit <sha> --dir mobile \
#     --framework CAPACITOR --artifact apk --mode debug --java auto \
#     --expect-package pro.afusma.app --out ./dist \
#     [--expect-signer-sha256 <hex>] [--version-code 106 --version-name 1.0.0 --min-version-code 105]
#
# Prints the run URL, waits for completion, downloads the artifact, verifies every
# *.sha256 file and prints build-manifest.json. Exit 0 only when status is SUCCESS.
set -euo pipefail

FACTORY="${APK_FACTORY_REPO:-cortexAI-2025/apk-factory}"
WORKFLOW="universal-build.yml"
FACTORY_REF="${APK_FACTORY_REF:-main}"
repo="" ref="" commit="" dir="." framework="auto" artifact="apk" mode="debug" java="auto" sdk="36" backend="" pkg="" signer="" vcode="" vname="" vmin="" out="./apk-factory-out" rid="" timeout_min=90

while [ $# -gt 0 ]; do
  case "$1" in
    --repo) repo="$2";; --ref) ref="$2";; --commit) commit="$2";; --dir) dir="$2";;
    --framework) framework="$2";; --artifact) artifact="$2";; --mode) mode="$2";;
    --java) java="$2";; --android-sdk) sdk="$2";; --backend-url) backend="$2";;
    --expect-package) pkg="$2";; --out) out="$2";; --request-id) rid="$2";;
    --factory-ref) FACTORY_REF="$2";; --timeout-min) timeout_min="$2";;
    --expect-signer-sha256) signer="$2";; --version-code) vcode="$2";; --version-name) vname="$2";;
    --min-version-code) vmin="$2";;
    *) echo "unknown option $1" >&2; exit 2;;
  esac
  shift 2
done
[ -n "$repo" ] || { echo "--repo is required" >&2; exit 2; }
[ -n "$ref" ] || [ -n "$commit" ] || ref="main"
rid="${rid:-req-$(date -u +%Y%m%d%H%M%S)-$RANDOM}"

echo "Dispatching ${repo}@${commit:-$ref} (${dir}) ${artifact}/${mode} as ${rid}"
gh api -X POST "repos/${FACTORY}/actions/workflows/${WORKFLOW}/dispatches" \
  -f ref="$FACTORY_REF" \
  -f "inputs[source_repository]=$repo" -f "inputs[ref]=$ref" -f "inputs[commit]=$commit" \
  -f "inputs[framework]=$framework" -f "inputs[source_dir]=$dir" -f "inputs[artifact]=$artifact" \
  -f "inputs[mode]=$mode" -f "inputs[java]=$java" -f "inputs[android_sdk]=$sdk" \
  -f "inputs[backend_url]=$backend" -f "inputs[expect_package]=$pkg" -f "inputs[request_id]=$rid" \
  -f "inputs[expect_signer_sha256]=$signer" -f "inputs[version_code]=$vcode" -f "inputs[version_name]=$vname" \
  -f "inputs[min_version_code]=$vmin" > /dev/null

# workflow_dispatch returns no run id: the request id is in the run name.
run_id=""
for _ in $(seq 1 30); do
  run_id="$(gh api "repos/${FACTORY}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=20" \
    --jq ".workflow_runs[] | select(.display_title | endswith(\" ${rid}\")) | .id" | head -1)"
  [ -n "$run_id" ] && break
  sleep 5
done
[ -n "$run_id" ] || { echo "run for ${rid} not found" >&2; exit 1; }
echo "Run: https://github.com/${FACTORY}/actions/runs/${run_id}"

deadline=$(( $(date +%s) + timeout_min * 60 ))
while :; do
  read -r status conclusion < <(gh api "repos/${FACTORY}/actions/runs/${run_id}" --jq '"\(.status) \(.conclusion)"')
  [ "$status" = completed ] && break
  [ "$(date +%s)" -lt "$deadline" ] || { echo "timed out waiting for run ${run_id}" >&2; exit 1; }
  sleep 20
done
echo "Run finished: ${conclusion}"

mkdir -p "$out"
name="$(gh api "repos/${FACTORY}/actions/runs/${run_id}/artifacts" \
  --jq '[.artifacts[] | select(.name | endswith("-build") | not)] | sort_by(.created_at) | last | .name')"
[ -n "$name" ] && [ "$name" != null ] || { echo "no artifact published" >&2; exit 1; }
id="$(gh api "repos/${FACTORY}/actions/runs/${run_id}/artifacts" --jq ".artifacts[] | select(.name == \"${name}\") | .id")"
gh api "repos/${FACTORY}/actions/artifacts/${id}/zip" > "$out/${name}.zip"
unzip -oq "$out/${name}.zip" -d "$out/${name}"
rm -f "$out/${name}.zip"

( cd "$out/${name}" && for f in *.sha256; do [ -e "$f" ] && sha256sum -c "$f"; done )
manifest="$out/${name}/build-manifest.json"
cat "$manifest"
grep -q '"status": "SUCCESS"' "$manifest"
