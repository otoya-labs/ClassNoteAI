#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${SMOKE_RUNNER:-}" == github-hosted ]]
[[ "$(uname -sm)" == "Darwin arm64" && "$(sw_vers -productVersion)" == 15.* ]]
cd "$GITHUB_WORKSPACE"
work=$(mktemp -d "$RUNNER_TEMP/classnote-updater.XXXXXX")
base=https://github.com/otoya-labs/ClassNoteAI/releases
fetch() { curl -fsSL --retry 3 --max-time 120 "$1" -o "$2"; }
extract() {
  local version=$1 dir=$2 file="ClassNoteAI_${1}_aarch64.app.tar.gz"
  fetch "$base/download/v$version/$file" "$dir/$file"
  node scripts/verify-updater-signatures.cjs "$version" darwin-aarch64 "$dir"
  tar -xzf "$dir/$file" -C "$dir"
  [[ "$(version_of "$dir")" == "$version" ]]
}
version_of() {
  /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$1/ClassNoteAI.app/Contents/Info.plist"
}
mkdir "$work/old" "$work/new" "$work/screenshots"
# Evidence for the run page. A capture failure must not hide the real result.
shot() { screencapture -x "$work/screenshots/$1.png" 2>/dev/null || echo "::warning::Screenshot $1 failed"; }
echo "SMOKE_SHOTS=$work/screenshots" >> "$GITHUB_ENV"
baseline=$SMOKE_BASELINE
expected=$SMOKE_TARGET
node -e '
  const [a,b] = process.argv.slice(1);
  const version = v => {
    if (!/^\d+\.\d+\.\d+$/.test(v)) throw new Error("Expected a stable release");
    return v.split(".").map(Number);
  };
  const newer = (left,right) => left.reduce((cmp,n,i) => cmp || n-right[i],0) > 0;
  if (!newer(version(b),version(a)) || newer([0,7,2],version(a))) throw new Error("Invalid upgrade range");
' "$baseline" "$expected"
fetch "$base/download/v$baseline/latest.json" "$work/old/latest.json"
extract "$baseline" "$work/old"
app="$work/old/ClassNoteAI.app"
exe=$( /usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist" )
[[ "$exe" == classnoteai ]]
binary="$app/Contents/MacOS/$exe"

codesign --verify --deep --strict "$app"
for ((i=0;i<32;i++)); do
  if fetch "$base/latest/download/latest.json" "$work/new/latest.json" &&
     node -e 'process.exit(require(process.argv[1]).version===process.argv[2] ? 0 : 1)' "$work/new/latest.json" "$expected"; then
    break
  fi
  sleep 15
done
[[ $i -lt 32 ]] || { echo "::error::Stable $expected unavailable"; exit 1; }
# Keep the reference archive separate. Only the published baseline may start.
extract "$expected" "$work/new"
reference="$work/new/ClassNoteAI.app/Contents/MacOS/$exe"
codesign --verify --deep --strict "$work/new/ClassNoteAI.app"
[[ ! -e "$HOME/Library/Application Support/com.classnoteai" ]]
if pgrep -x "$exe" >/dev/null; then exit 1; fi

# Only launch the unmodified baseline. Its normal startup performs the entire update.
"$binary" >"$work/app.log" 2>&1 &
original=$!
echo "Launched original $baseline PID $original"
(sleep 8; shot "upgrade-1-prompt-$baseline") &
for ((i=0;i<100;i++)); do
  sleep 3
  if kill -0 "$original" 2>/dev/null; then continue; fi
  [[ "$(version_of "$work/old" 2>/dev/null || true)" == "$expected" ]] || continue
  pid=$(pgrep -x "$exe" | head -n1 || true)
  [[ -n "$pid" && "$pid" != "$original" ]] || continue
  [[ "$(ps -p "$pid" -o comm=)" == "$binary" ]] || continue
  cmp "$binary" "$reference"
  codesign --verify --deep --strict "$app"
  sleep 12
  [[ "$(ps -p "$pid" -o comm=)" == "$binary" ]]
  shot "upgrade-2-restarted-$expected"
  result="macOS arm64 original $baseline (PID $original) automatically upgraded to $expected (PID $pid). Both signatures verified, binary matched, alive after 12s."
  echo "$result" | tee -a "$GITHUB_STEP_SUMMARY"
  exit 0
done
tail -n 60 "$work/app.log"
echo '::error::No verified restart within five minutes.'
exit 1
