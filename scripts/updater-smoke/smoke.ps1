param([Parameter(Mandatory)][ValidateSet('Install', 'Observe')][string]$Phase)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:SMOKE_RUNNER -ne 'github-hosted') {
    throw 'Only run this installation test on a clean GitHub-hosted Windows runner.'
}

$expected = '0.7.2'
$releases = 'https://github.com/otoya-labs/ClassNoteAI/releases'
$scratch = Join-Path $env:RUNNER_TEMP 'updater-smoke'
$source = Join-Path $env:GITHUB_WORKSPACE 'old\ClassNoteAI\src-tauri'
$appDir = Join-Path $env:LOCALAPPDATA 'ClassNoteAI'
$appPath = Join-Path $appDir 'classnoteai.exe'
$profileDir = Join-Path $env:APPDATA 'com.classnoteai'
if ((Test-Path -LiteralPath $profileDir) -or (Get-Process -Name classnoteai -ErrorAction SilentlyContinue)) {
    throw 'Refusing to use an existing profile or running instance.'
}
$env:CNAI_AGENT_BRIDGE = '0'
$env:CNAI_AGENT_BRIDGE_PORT = $null
$env:CNAI_AGENT_BRIDGE_TOKEN = $null

function Get-AppVersion([string]$Path) {
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        $version = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($Path).ProductVersion
        if ($version) { return ([version]$version).ToString(3) }
    }
}

# Keep the original NSIS registration, executable location and bundled assets.
if ($Phase -eq 'Install') {
    if (Test-Path -LiteralPath $appDir) { throw 'Refusing to overwrite an existing installation.' }
    New-Item -ItemType Directory -Path $scratch | Out-Null
    $installerName = 'ClassNoteAI_0.7.1_x64-setup.exe'
    $baselineSha = 'c2c3c029fb986efa1cb1681097cc593363b4acce846a7f5a119c39dfd58ff09b'
    foreach ($name in @('latest.json', $installerName)) {
        curl.exe --fail --silent --show-error --location --retry 3 --max-time 360 --output "$scratch\$name" "$releases/download/v0.7.1/$name"
        if ($LASTEXITCODE -ne 0) { throw "Baseline download failed for $name" }
    }
    $installer = Join-Path $scratch $installerName
    if ((Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ne $baselineSha) {
        throw 'Baseline installer digest mismatch.'
    }
    node "$PSScriptRoot\..\verify-updater-signatures.cjs" 0.7.1 windows-x86_64 $scratch
    if ($LASTEXITCODE -ne 0) { throw 'Baseline signature verification failed.' }
    $setup = Start-Process -FilePath $installer -WindowStyle Hidden -ArgumentList '/S' -PassThru -Wait
    if ($setup.ExitCode -ne 0 -or (Get-AppVersion $appPath) -ne '0.7.1') {
        throw "Baseline installation failed. NSIS exit code $($setup.ExitCode), expected $appPath"
    }
    # Populate the build's native resource globs from the verified installation.
    # At runtime the installed app continues to use its original resources.
    Copy-Item -LiteralPath "$appDir\resources\ort\onnxruntime.dll" -Destination "$source\resources\ort\onnxruntime.dll"
    Copy-Item -LiteralPath "$appDir\binaries\llama-server.exe" -Destination "$source\resources\binaries\llama-server.exe"
    if (!(Test-Path -LiteralPath "$appDir\resources\silero\silero_vad.onnx")) { throw 'Missing Silero resource.' }
    Write-Host 'Installed verified CPU 0.7.1 and staged original native resources.'
    return
}

function Wait-StableRelease {
    $deadline = (Get-Date).AddMinutes(45)
    do {
        try {
            $file = Join-Path $scratch 'stable.json'
            Invoke-WebRequest -Uri "$releases/latest/download/latest.json" -OutFile $file -TimeoutSec 30
            $manifest = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
        } catch {
            Write-Warning 'Stable manifest is temporarily unavailable.'
            $manifest = $null
        }
        if ($manifest.version -eq $expected) {
            $entry = $manifest.platforms.'windows-x86_64'
            if (!$entry.signature -or $entry.url -ne "$releases/download/v$expected/ClassNoteAI_$($expected)_x64-setup.exe") {
                throw 'Unexpected Windows CPU entry in the stable manifest.'
            }
            Write-Host "Stable $expected is public. The app will check it independently."
            return
        }
        if ($manifest.version -and $manifest.version -ne '0.7.1') {
            throw "Unexpected stable version $($manifest.version). Expected $expected."
        }
        Write-Host "Waiting for stable $expected until $deadline"
        Start-Sleep -Seconds 30
    } while ((Get-Date) -lt $deadline)
    throw "Stable $expected was not available within 45 minutes."
}


$patched = Join-Path $source 'target\debug\classnoteai.exe'
if ((Get-AppVersion $patched) -ne '0.7.1' -or (Get-AppVersion $appPath) -ne '0.7.1') {
    throw 'Both the installed and repaired executables must report version 0.7.1.'
}
$patchedHash = (Get-FileHash -LiteralPath $patched).Hash
Copy-Item -LiteralPath $patched -Destination $appPath -Force
if ((Get-FileHash -LiteralPath $appPath).Hash -ne $patchedHash) { throw 'Repaired 0.7.1 copy failed.' }
Write-Host "Replaced the 0.7.1 executable only. SHA256 $patchedHash"
Wait-StableRelease

# Launch once. Only observe the application's own update and the NSIS restart.
try {
    $old = Start-Process -FilePath $appPath -WorkingDirectory $appDir -WindowStyle Hidden -PassThru -RedirectStandardOutput "$scratch\stdout.log" -RedirectStandardError "$scratch\stderr.log"
    $null = $old.Handle
    Write-Host "Launched repaired 0.7.1 (PID $($old.Id)). Waiting for automatic restart."
    $deadline = (Get-Date).AddMinutes(10)
    do {
        Start-Sleep -Seconds 3
        if (Test-Path -LiteralPath "$profileDir\agent-bridge.json") { throw 'Agent bridge unexpectedly enabled.' }
        if (!$old.HasExited) { continue }
        if ($old.ExitCode -ne 0) { throw "Patched app exited with $($old.ExitCode)." }
        $app = Get-Process -Name classnoteai -ErrorAction SilentlyContinue |
            Where-Object { $_.Id -ne $old.Id -and $_.Path -eq $appPath } | Select-Object -First 1
        if (!$app -or !$app.MainWindowHandle.ToInt64()) { continue }
        if ((Get-AppVersion $appPath) -ne $expected) { throw 'Restarted executable is not the expected version.' }
        Start-Sleep -Seconds 8
        $app.Refresh()
        if ($app.HasExited -or !$app.Responding -or !$app.MainWindowHandle.ToInt64()) {
            throw 'The updated app exited or stopped responding at startup.'
        }
        $result = "Windows x64 CPU patched 0.7.1 (PID $($old.Id)) to stable $expected (PID $($app.Id)). Automatic installation and responsive restart confirmed."
        Write-Host $result
        Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Value $result
        return
    } while ((Get-Date) -lt $deadline)
    throw "No responsive upgraded window. Expected $expected, found $(Get-AppVersion $appPath)."
} finally {
    $log = Join-Path $env:LOCALAPPDATA 'com.classnoteai\logs\classnoteai.log'
    if (Test-Path -LiteralPath $log) { Copy-Item -LiteralPath $log -Destination $scratch }
}
