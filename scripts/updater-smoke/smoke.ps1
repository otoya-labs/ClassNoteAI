$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:SMOKE_RUNNER -ne 'github-hosted') {
    throw 'Only run this installer test on a clean GitHub-hosted Windows runner.'
}
$fixture = Join-Path $PSScriptRoot 'target\debug\updater-smoke.exe'
$appPath = Join-Path $env:LOCALAPPDATA 'ClassNoteAI\classnoteai.exe'
if ((Test-Path -LiteralPath $appPath) -or (Get-Process -Name classnoteai -ErrorAction SilentlyContinue)) {
    throw 'Refusing to test over an existing ClassNoteAI installation.'
}

function Get-InstalledVersion {
    if (Test-Path -LiteralPath $appPath) {
        $version = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($appPath).ProductVersion
        if ($version) { return ([version]$version).ToString(3) }
    }
}

$env:SMOKE_STAGE = 'baseline'
& $fixture
if ($LASTEXITCODE -ne 0) { throw 'Signed baseline download failed.' }
$setup = Start-Process -FilePath "$env:RUNNER_TEMP\baseline.exe" -WindowStyle Hidden -ArgumentList '/S' -PassThru -Wait
if ($setup.ExitCode -ne 0 -or (Get-InstalledVersion) -ne '0.7.1') {
    throw "Baseline installation failed. NSIS exit code $($setup.ExitCode), expected $appPath"
}
if (Get-Process -Name classnoteai -ErrorAction SilentlyContinue) {
    throw 'The baseline must not be running during the fixture upgrade.'
}

# The old UI cannot trigger this flow. Run the checked-out Rust commands
# independently, leaving the actual installed application untouched until NSIS.
$env:SMOKE_STAGE = 'upgrade'
& $fixture
if ($LASTEXITCODE -ne 0) { throw 'Stable check or signed update installation failed.' }
$expected = Get-Content -LiteralPath "$env:RUNNER_TEMP\offered-version.txt" -Raw
if ($expected -notmatch '^\d+\.\d+\.\d+$' -or [version]$expected -le [version]'0.7.1') {
    throw "Unexpected stable offer $expected"
}

# A zero exit status only means that the updater handed off to NSIS.
# Check the same installed file and the actual app restarted by NSIS /R.
$deadline = (Get-Date).AddMinutes(5)
do {
    Start-Sleep -Seconds 3
    if ((Get-InstalledVersion) -ne $expected) { continue }
    $app = Get-Process -Name classnoteai -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $appPath } | Select-Object -First 1
    if (!$app -or !$app.MainWindowHandle.ToInt64()) { continue }
    Start-Sleep -Seconds 8
    $app.Refresh()
    if ($app.HasExited -or !$app.Responding -or !$app.MainWindowHandle.ToInt64()) {
        throw 'The updated app exited or stopped responding at startup.'
    }
    $result = "Windows x64 CPU 0.7.1 → $expected. Tauri verified both installers. The new app restarted and responded (PID $($app.Id))."
    Write-Host $result
    Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Value $result
    exit 0
} while ((Get-Date) -lt $deadline)
throw "No responsive upgraded window at $appPath. Expected $expected, found $(Get-InstalledVersion)."
