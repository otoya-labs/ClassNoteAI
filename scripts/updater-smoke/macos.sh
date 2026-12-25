#!/usr/bin/env bash
set -euo pipefail
# macOS runs this with bash 3.2, where `set -e` ignores a failed [[ ]] on its own line.
# Always end such a check with `|| fail`.
fail() { echo "::error::$1"; exit 1; }
[[ "${GITHUB_ACTIONS:-}" == true && "${SMOKE_RUNNER:-}" == github-hosted ]] || fail "Only for a GitHub-hosted runner"
[[ "$(uname -sm)" == "Darwin arm64" && "$(sw_vers -productVersion)" == 15.* ]] || fail "Expected macOS 15 on Apple silicon"
cd "$GITHUB_WORKSPACE"
work=$(mktemp -d "$RUNNER_TEMP/classnote-updater.XXXXXX")
base=https://github.com/otoya-labs/ClassNoteAI/releases
fetch() { curl -fsSL --retry 3 --max-time 120 "$1" -o "$2"; }
extract() {
  local version=$1 dir=$2 file="ClassNoteAI_${1}_aarch64.app.tar.gz"
  fetch "$base/download/v$version/$file" "$dir/$file"
  node scripts/verify-updater-signatures.cjs "$version" darwin-aarch64 "$dir"
  tar -xzf "$dir/$file" -C "$dir"
  [[ "$(version_of "$dir")" == "$version" ]] || fail "The published archive does not contain $version"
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
channel=${SMOKE_CHANNEL:-stable}
data=${SMOKE_DATA:-false}
[[ "$data" != true || "$channel" == stable ]] || fail "The full data check only supports the stable channel"
case "$channel" in
  stable) feed="$base/latest/download/latest.json" ;;
  alpha|beta) feed="https://otoya-labs.github.io/ClassNoteAI/updater/$channel/latest.json" ;;
  *) echo "::error::Unknown channel"; exit 1 ;;
esac
if [[ "$channel" != stable ]]; then
  # The app decides which version is newer. A wrong order ends in a timeout.
  for v in "$baseline" "$expected"; do
    [[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-(alpha|beta)\.[0-9]+)?$ ]] || exit 1
  done
  [[ "$baseline" != "$expected" ]] || exit 1
else node -e '
  const [a,b] = process.argv.slice(1);
  const version = v => {
    if (!/^\d+\.\d+\.\d+$/.test(v)) throw new Error("Expected a stable release");
    return v.split(".").map(Number);
  };
  const newer = (left,right) => left.reduce((cmp,n,i) => cmp || n-right[i],0) > 0;
  if (!newer(version(b),version(a)) || newer([0,7,2],version(a))) throw new Error("Invalid upgrade range");
' "$baseline" "$expected"
fi
fetch "$base/download/v$baseline/latest.json" "$work/old/latest.json"
extract "$baseline" "$work/old"
place="$work/old"
if [[ "${SMOKE_IN_APPLICATIONS:-false}" == true ]]; then
  # Where users keep it. Only possible on a clean runner.
  [[ ! -e /Applications/ClassNoteAI.app ]] || fail "Refusing to replace an installed app"
  mv "$work/old/ClassNoteAI.app" /Applications/
  place=/Applications
fi
app="$place/ClassNoteAI.app"
exe=$( /usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist" )
[[ "$exe" == classnoteai ]] || fail "Unexpected executable name"
binary="$app/Contents/MacOS/$exe"

codesign --verify --deep --strict "$app"
[[ ! -e "$HOME/Library/Application Support/com.classnoteai" ]] || fail "Refusing to use an existing profile"
if pgrep -x "$exe" >/dev/null; then exit 1; fi
# The profile first: a problem there shows even before the target is public.
if [[ "$channel" != stable ]]; then
  node scripts/updater-smoke/profile.mjs seed "$binary" "$channel" "$baseline"
  [[ "$(version_of "$place")" == "$baseline" ]] || fail "The baseline changed before the observation"
  codesign --verify --deep --strict "$app"
fi
if [[ "$data" == true ]]; then
  node scripts/updater-smoke/data.mjs seed "$binary" "$baseline" "$work/screenshots"
  [[ "$(version_of "$place")" == "$baseline" ]] || fail "The baseline changed before the observation"
  codesign --verify --deep --strict "$app"
fi
for ((i=0;i<32;i++)); do
  if fetch "$feed" "$work/new/latest.json" &&
     node -e 'process.exit(require(process.argv[1]).version===process.argv[2] ? 0 : 1)' "$work/new/latest.json" "$expected"; then
    break
  fi
  sleep 15
done
[[ $i -lt 32 ]] || { echo "::error::$expected unavailable on $channel"; exit 1; }
# Keep the reference archive separate. Only the published baseline may start.
extract "$expected" "$work/new"
reference="$work/new/ClassNoteAI.app/Contents/MacOS/$exe"
codesign --verify --deep --strict "$work/new/ClassNoteAI.app"
if pgrep -x "$exe" >/dev/null; then echo "::error::The baseline kept running"; exit 1; fi

# Only launch the unmodified baseline. Its normal startup performs the entire update.
"$binary" >"$work/app.log" 2>&1 &
original=$!
echo "Launched original $baseline PID $original"
(sleep 8; shot "upgrade-1-prompt-$baseline") &
for ((i=0;i<100;i++)); do
  sleep 3
  if kill -0 "$original" 2>/dev/null; then continue; fi
  [[ "$(version_of "$place" 2>/dev/null || true)" == "$expected" ]] || continue
  pid=$(pgrep -x "$exe" | head -n1 || true)
  [[ -n "$pid" && "$pid" != "$original" ]] || continue
  [[ "$(ps -p "$pid" -o comm=)" == "$binary" ]] || continue
  cmp "$binary" "$reference"
  codesign --verify --deep --strict "$app"
  sleep 12
  [[ "$(ps -p "$pid" -o comm=)" == "$binary" ]] || fail "The updated app did not stay open"
  shot "upgrade-2-restarted-$expected"
  result="macOS arm64 original $baseline (PID $original) automatically upgraded to $channel $expected (PID $pid). Both signatures verified, binary matched, alive after 12s. Location: $([[ "$place" == /Applications ]] && echo /Applications || echo temporary folder)."
  echo "$result" | tee -a "$GITHUB_STEP_SUMMARY"
  if [[ "$channel" != stable ]]; then
    node scripts/updater-smoke/profile.mjs check "$binary" "$channel" "$expected" "$pid"
    shot "upgrade-3-home-$expected"
    echo "Still there after the update: the sign-in, the course, the $channel channel and the finished setup. Recordings, subtitles and notes are not checked." >> "$GITHUB_STEP_SUMMARY"
  fi
  if [[ "$data" == true ]]; then
    node scripts/updater-smoke/data.mjs check "$binary" "$expected" "$work/screenshots" "$pid"
    shot "upgrade-3-data-$expected"
  fi
  exit 0
done
tail -n 60 "$work/app.log"
echo '::error::No verified restart within five minutes.'
exit 1
