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
  node current/scripts/verify-updater-signatures.cjs "$version" darwin-aarch64 "$dir"
  tar -xzf "$dir/$file" -C "$dir"
  [[ "$(version_of "$dir")" == "$version" ]]
}
version_of() {
  /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$1/ClassNoteAI.app/Contents/Info.plist"
}
mkdir "$work/old" "$work/new"
fetch "$base/download/v0.7.1/latest.json" "$work/old/latest.json"
extract 0.7.1 "$work/old"
app="$work/old/ClassNoteAI.app"
exe=$( /usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist" )
[[ "$exe" == classnoteai ]]
binary="$app/Contents/MacOS/$exe"

python3 current/scripts/updater-smoke/backport.py old
(
  cd old/ClassNoteAI
  bash src-tauri/scripts/bootstrap-vendor.sh
  bash src-tauri/scripts/fetch-onnxruntime.sh
  mkdir -p src-tauri/resources/binaries
  cp -R "$app/Contents/Resources/binaries/." src-tauri/resources/binaries/
  npm ci
  npm run build
  cd src-tauri
  cargo build --locked --features tauri/custom-protocol --bin classnoteai
  install -m 755 target/debug/classnoteai "$binary"
)
# Re-sign only this disposable instrumented copy. Leave the OS security policy intact.
codesign --force --sign - "$app"
codesign --verify --strict "$app"

for ((i=0;i<180;i++)); do
  if fetch "$base/latest/download/latest.json" "$work/new/latest.json" &&
     expected=$(node -e 'const v=require(process.argv[1]).version;
       if(!/^\d+\.\d+\.\d+$/.test(v)) process.exit(1);
       const [a,b,c]=v.split(".").map(Number);
       if(!a && (b<7 || (b===7 && c<=1))) process.exit(1); console.log(v)' "$work/new/latest.json"); then
    break
  fi
  sleep 15
done
[[ -n "${expected:-}" ]]
extract "$expected" "$work/new"
reference="$work/new/ClassNoteAI.app/Contents/MacOS/$exe"
codesign --verify --deep --strict "$work/new/ClassNoteAI.app"
[[ ! -e "$HOME/Library/Application Support/com.classnoteai" ]]
if pgrep -x "$exe" >/dev/null; then exit 1; fi

# Only launch the backported baseline. Its normal startup performs the entire update.
"$binary" >"$work/app.log" 2>&1 &
original=$!
echo "Launched 0.7.1 PID $original"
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
  result="macOS arm64 backported 0.7.1 (PID $original) automatically upgraded to $expected (PID $pid). Both signatures verified, binary matched, alive after 12s."
  echo "$result" | tee -a "$GITHUB_STEP_SUMMARY"
  exit 0
done
tail -n 60 "$work/app.log"
echo '::error::No verified restart within five minutes.'
exit 1
