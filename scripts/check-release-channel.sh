#!/usr/bin/env bash
# Stop a release whose version and pre-release mark disagree.
#
#   check-release-channel.sh <tag> <true|false: is it marked as a pre-release>
#
# The stable update feed is the latest release that is not a pre-release. A test
# version without the mark would be installed on every stable user's computer; a
# stable version with it would never reach them.
#
# `check-release-channel.sh --self-test` checks the rules without any network.
set -euo pipefail

check() {
  local tag=$1 marked=$2 expected
  if [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-(alpha|beta)(\.[0-9]+)?$ ]]; then
    expected=true
  elif [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    expected=false
  else
    echo "ERROR: '$tag' is neither a stable, an alpha nor a beta version."
    return 1
  fi
  case "$marked" in
    "$expected") echo "OK: $tag, pre-release=$marked." ;;
    false)
      echo "ERROR: $tag is a test version but not marked as a pre-release. Stable users would get it."
      echo "Fix: gh release edit $tag --prerelease"
      return 1 ;;
    true)
      echo "ERROR: $tag is a stable version but marked as a pre-release. Stable users would not get it."
      echo "Fix: gh release edit $tag --prerelease=false"
      return 1 ;;
    *)
      echo "ERROR: could not read whether $tag is marked as a pre-release (got '$marked')."
      return 1 ;;
  esac
}

if [[ "${1:-}" == --self-test ]]; then
  failures=0
  while read -r tag marked expected; do
    [[ "$marked" == - ]] && marked=''
    if check "$tag" "$marked" >/dev/null; then result=pass; else result=stop; fi
    printf '%-18s pre-release=%-6s %s (expected %s)\n' "$tag" "$marked" "$result" "$expected"
    [[ "$result" == "$expected" ]] || failures=$((failures + 1))
  done <<'CASES'
v0.7.4-alpha.3 true pass
v0.7.4-alpha.3 false stop
v0.7.4 false pass
v0.7.4 true stop
v0.7.4-beta.1 true pass
v0.7.4-beta.1 false stop
v0.7.4-rc.1 true stop
v0.7.4-rc.1 false stop
v0.7.4 - stop
CASES
  exit "$((failures > 0))"
fi

[[ $# -eq 2 ]] || { echo "usage: $0 <tag> <true|false>"; exit 2; }
check "$1" "$2"
