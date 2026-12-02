#!/usr/bin/env bash
# Validates a serverless build request before anything is checked out.
# Inputs come from the environment (never interpolated into shell code):
#   REQ_REPOSITORY REQ_REF REQ_COMMIT REQ_FRAMEWORK REQ_SOURCE_DIR REQ_ARTIFACT
#   REQ_MODE REQ_JAVA REQ_ANDROID_SDK REQ_BACKEND_URL REQ_EXPECT_PACKAGE REQ_VERSION_CODE REQ_VERSION_NAME REQ_MIN_VERSION_CODE REQ_REQUEST_ID
#   REQ_REQUIRE_PERMISSIONS REQ_EXPECT_SIGNER_SHA256
# Usage: validate-request.sh <allowlist file> [github output file]
set -euo pipefail

allowlist="${1:?allowlist file}"
out="${2:-}"
fail() { echo "::error title=Request refused::$*" >&2; echo "REFUSED: $*" >&2; exit 1; }

repo="${REQ_REPOSITORY:-}"
[[ "$repo" =~ ^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$ ]] || fail "source_repository must be owner/name (got '${repo}')"

allowed=false
owner="${repo%%/*}"
while IFS= read -r line || [ -n "$line" ]; do
  line="${line%%#*}"; line="$(echo "$line" | tr -d '[:space:]')"
  [ -z "$line" ] && continue
  if [ "${line,,}" = "${repo,,}" ] || [ "${line,,}" = "${owner,,}/*" ]; then allowed=true; break; fi
done < "$allowlist"
[ "$allowed" = true ] || fail "source_repository '${repo}' is not in $(basename "$allowlist")"

ref="${REQ_REF:-}"
commit="${REQ_COMMIT:-}"
[ -n "$ref" ] || [ -n "$commit" ] || fail "give a branch (ref) or a commit"
if [ -n "$ref" ]; then
  [[ "$ref" =~ ^[A-Za-z0-9._/-]{1,200}$ ]] && [[ "$ref" != *..* ]] && [[ "$ref" != -* ]] || fail "ref '${ref}' has unsupported characters"
fi
if [ -n "$commit" ]; then
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || fail "commit must be a full 40-character SHA (got '${commit}')"
fi

dir="${REQ_SOURCE_DIR:-.}"
[ -z "$dir" ] && dir="."
[[ "$dir" =~ ^[A-Za-z0-9._/-]{1,200}$ ]] || fail "source_dir '${dir}' has unsupported characters"
case "/$dir/" in */../*|*/./../*) fail "source_dir must stay inside the repository";; esac
[[ "$dir" != /* ]] || fail "source_dir must be relative"

framework="${REQ_FRAMEWORK:-auto}"
case "$framework" in
  auto|ANDROID_NATIVE|REACT_NATIVE_CLI|EXPO_MANAGED|EXPO_BARE|CAPACITOR|CORDOVA|FLUTTER) ;;
  *) fail "framework '${framework}' is not supported" ;;
esac

artifact="${REQ_ARTIFACT:-apk}"; mode="${REQ_MODE:-debug}"
case "$artifact" in apk|aab) ;; *) fail "artifact must be apk or aab" ;; esac
case "$mode" in debug|release) ;; *) fail "mode must be debug or release" ;; esac

java="${REQ_JAVA:-auto}"
case "$java" in auto|17|21) ;; *) fail "java must be auto, 17 or 21" ;; esac

sdk="${REQ_ANDROID_SDK:-36}"
[[ "$sdk" =~ ^(3[0-9])$ ]] || fail "android_sdk must be an API level between 30 and 39"

backend="${REQ_BACKEND_URL:-}"
if [ -n "$backend" ]; then
  [[ "$backend" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{2,5})?(/[A-Za-z0-9._~/-]*)?$ ]] || fail "backend_url must be a plain https URL"
fi

pkg="${REQ_EXPECT_PACKAGE:-}"
if [ -n "$pkg" ]; then
  [[ "$pkg" =~ ^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$ ]] || fail "expect_package is not an Android package name"
fi

perms="${REQ_REQUIRE_PERMISSIONS:-}"
if [ -n "$perms" ]; then
  [[ "$perms" =~ ^[A-Za-z0-9_.]+(,[A-Za-z0-9_.]+)*$ ]] || fail "require_permissions must be a comma list of permission names"
fi

signer="${REQ_EXPECT_SIGNER_SHA256:-}"
if [ -n "$signer" ]; then
  signer="$(echo "$signer" | tr -d ': ' | tr 'A-F' 'a-f')"
  [[ "$signer" =~ ^[0-9a-f]{64}$ ]] || fail "expect_signer_sha256 must be a SHA-256 certificate fingerprint"
fi

# Android version: same rules as worker/src/versioning.ts (Play maximum 2100000000).
vcode="${REQ_VERSION_CODE:-}"
if [ -n "$vcode" ]; then
  [[ "$vcode" =~ ^[1-9][0-9]{0,9}$ ]] && [ "$vcode" -le 2100000000 ] || fail "version_code must be an integer between 1 and 2100000000"
fi
vname="${REQ_VERSION_NAME:-}"
if [ -n "$vname" ]; then
  [[ "$vname" =~ ^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$ ]] || fail "version_name has unsupported characters"
fi
vmin="${REQ_MIN_VERSION_CODE:-}"
if [ -n "$vmin" ]; then
  [[ "$vmin" =~ ^[1-9][0-9]{0,9}$ ]] && [ "$vmin" -le 2100000000 ] || fail "min_version_code must be an integer between 1 and 2100000000"
  if [ -n "$vcode" ] && [ "$vcode" -le "$vmin" ]; then fail "version_code ($vcode) must be greater than min_version_code ($vmin)"; fi
fi

rid="${REQ_REQUEST_ID:-}"
if [ -n "$rid" ]; then
  [[ "$rid" =~ ^[A-Za-z0-9._:-]{1,64}$ ]] || fail "request_id has unsupported characters"
fi

emit() { if [ -n "$out" ]; then cat >> "$out"; else cat; fi; }
{
  echo "repository=${repo}"
  echo "checkout_ref=${commit:-$ref}"
  echo "commit=${commit}"
  echo "source_dir=${dir}"
  echo "framework=${framework}"
  echo "artifact=${artifact}"
  echo "mode=${mode}"
  echo "java=${java}"
  echo "android_sdk=${sdk}"
  echo "backend_url=${backend}"
  echo "expect_package=${pkg}"
  echo "require_permissions=${perms}"
  echo "expect_signer_sha256=${signer}"
  echo "version_code=${vcode}"
  echo "version_name=${vname}"
  echo "min_version_code=${vmin}"
  echo "request_id=${rid}"
  echo "release=$([ "$mode" = release ] && echo true || echo false)"
} | emit
echo "Request accepted: ${repo}@${commit:-$ref} (${dir}) ${artifact}/${mode} java=${java} sdk=${sdk}"
