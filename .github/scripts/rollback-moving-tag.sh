#!/usr/bin/env bash
set -euo pipefail

family="$1"
snapshot="$2"
case "$family" in
  agent-v1|ci-v1|release-v1) ;;
  *) echo 'Unknown moving tag family' >&2; exit 1 ;;
esac

if [[ ! "$snapshot" =~ ^${family}-[0-9]{8}-[0-9]{4}-[a-f0-9]{7}$ ]]; then
  echo 'Select a retained immutable snapshot from the same tag family' >&2
  exit 1
fi

stable="refs/tags/$family"
source="refs/tags/$snapshot"
git fetch --no-tags origin "+$stable:$stable" "+$source:$source" '+refs/heads/main:refs/remotes/origin/main'
current="$(git rev-parse "$stable")"
candidate="$(git rev-parse "$source^{commit}")"
git merge-base --is-ancestor "$candidate" refs/remotes/origin/main
if [[ "${candidate:0:7}" != "${snapshot##*-}" ]]; then
  echo 'Snapshot name does not match its commit' >&2
  exit 1
fi

git push --no-thin --force-with-lease="$stable:$current" origin "$source:$stable"
verified="$(gh api "repos/${GITHUB_REPOSITORY}/commits/$family" --jq '.sha')"
if [[ "$verified" != "$candidate" ]]; then
  echo 'Restored moving tag did not resolve to the selected commit' >&2
  exit 1
fi
echo "[tag-rollback] $family -> $candidate ($snapshot)"
