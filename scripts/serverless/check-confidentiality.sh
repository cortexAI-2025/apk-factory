#!/usr/bin/env bash
# A private source may only be built by a workflow run that belongs to the same
# repository: its logs and artifacts then stay as private as the code. Fails closed:
# a visibility that could not be read is treated as private.
# Usage: check-confidentiality.sh <public|private|unknown> <source owner/name> <run owner/name>
set -euo pipefail
visibility="${1:?visibility}" source="${2:?source repository}" run="${3:?run repository}"

case "$visibility" in
  public)
    echo "Source ${source} is public: it may be built from ${run}"
    ;;
  private|unknown)
    if [ "${source,,}" != "${run,,}" ]; then
      echo "::error title=Confidentiality::${source} is ${visibility/unknown/not readable as public}: build it from a workflow in ${source} (workflow_call), not from ${run}, so its logs and artifacts stay private" >&2
      exit 1
    fi
    echo "Source ${source} is ${visibility}: built inside its own repository, logs and artifacts stay private"
    ;;
  *)
    echo "::error::unexpected visibility '${visibility}'" >&2
    exit 1
    ;;
esac
