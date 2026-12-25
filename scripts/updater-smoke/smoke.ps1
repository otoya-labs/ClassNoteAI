$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:SMOKE_RUNNER -ne 'github-hosted') {
    throw 'Only run this installation test on a clean GitHub-hosted Windows runner.'
}

$baseline = $env:SMOKE_BASELINE
$expected = $env:SMOKE_TARGET
# upgrade: install the old stable release and watch it update itself.
# fresh:   install the target release on a clean machine and watch it start.
$mode = if ($env:SMOKE_MODE) { $env:SMOKE_MODE } else { 'upgrade' }
if ($mode -notin @('upgrade', 'fresh')) { throw 'Expected upgrade or fresh.' }
$channel = if ($env:SMOKE_CHANNEL) { $env:SMOKE_CHANNEL } else { 'stable' }
if ($channel -notin @('stable', 'alpha', 'beta')) { throw 'Expected stable, alpha or beta.' }
$anyVersion = '^\d+\.\d+\.\d+(-(alpha|beta)\.\d+)?$'
if ($mode -eq 'fresh') {
    # A prerelease such as 0.7.4-alpha.1 is allowed here, so an installer can
    # be exercised before the stable tag exists.
    if ($expected -notmatch $anyVersion) { throw 'Expected a release version.' }
} elseif ($channel -ne 'stable') {
    # The app decides which version is newer. A wrong order ends in a timeout.
    if ($baseline -notmatch $anyVersion -or $expected -notmatch $anyVersion -or $baseline -eq $expected) {
        throw 'Expected two different release versions.'
    }
} elseif ($baseline -notmatch '^\d+\.\d+\.\d+$' -or $expected -notmatch '^\d+\.\d+\.\d+$' -or
    [version]$baseline -lt [version]'0.7.2' -or [version]$expected -le [version]$baseline) {
    throw 'Expected two increasing stable versions starting at 0.7.2 or newer.'
}
$variant = $env:SMOKE_VARIANT
if ($variant -notin @('cpu', 'cuda')) { throw 'Expected cpu or cuda.' }
$suffix = if ($variant -eq 'cuda') { '-cuda' } else { '' }
$platform = "windows-x86_64$suffix"
$targetName = "ClassNoteAI_$($expected)_x64$suffix-setup.exe"
$releases = 'https://github.com/otoya-labs/ClassNoteAI/releases'
$feed = if ($channel -eq 'stable') { "$releases/latest/download/latest.json" }
    else { "https://otoya-labs.github.io/ClassNoteAI/updater/$channel/latest.json" }
$scratch = Join-Path $env:RUNNER_TEMP 'updater-smoke'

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
        return [System.Diagnostics.FileVersionInfo]::GetVersionInfo($Path).ProductVersion
    }
}

# Evidence for the run summary. A capture failure must not hide the real result.
function Save-Screenshot([string]$Name) {
    try {
        Add-Type -AssemblyName System.Windows.Forms, System.Drawing
        $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
        $bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
        $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
        $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
        $file = Join-Path $shots "$Name.png"
        $bitmap.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
        $graphics.Dispose(); $bitmap.Dispose()
        Write-Host "Screenshot saved: $file"
    } catch {
        Write-Warning "Screenshot $Name failed: $($_.Exception.Message)"
    }
}

function Wait-Window([string]$Path, [int]$ExcludeId, [datetime]$Deadline) {
    do {
        $app = Get-Process -Name classnoteai -ErrorAction SilentlyContinue |
            Where-Object { $_.Id -ne $ExcludeId -and $_.Path -eq $Path } | Select-Object -First 1
        if ($app -and $app.MainWindowHandle.ToInt64()) { return $app }
        Start-Sleep -Seconds 3
    } while ((Get-Date) -lt $Deadline)
}

# After the real check has passed, reopen the verified app and sign in so the
# run keeps a picture of the home page. The setup marker only skips the model
# download. Nothing here can fail the run.
function Save-HomeScreenshot([System.Diagnostics.Process]$Running, [string]$Name) {
    try {
        Stop-Process -Id $Running.Id -Force
        $Running.WaitForExit(15000) | Out-Null
        Set-Content -LiteralPath "$profileDir\setup_complete.json" -Encoding ASCII -Value '{"complete":true}'
        $bridge = "$profileDir\agent-bridge.json"
        Remove-Item -LiteralPath $bridge -ErrorAction SilentlyContinue
        $env:CNAI_AGENT_BRIDGE = '1'
        $env:CNAI_AGENT_BRIDGE_PORT = '0'
        $home1 = Start-Process -FilePath $appPath -WorkingDirectory $appDir -PassThru
        $deadline = (Get-Date).AddMinutes(2)
        while (!(Test-Path -LiteralPath $bridge) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }
        if (!(Test-Path -LiteralPath $bridge)) { throw 'The app bridge did not start.' }
        $cli = "$PSScriptRoot\..\..\ClassNoteAI\scripts\cnai-agent.mjs"
        node $cli ui wait-for --target auth.username --timeout-ms 60000 --json | Out-Null
        node $cli ui type --target auth.username --text smoke --json | Out-Null
        node $cli ui click --target auth.submit --json | Out-Null
        node $cli ui wait-for --text Inbox --timeout-ms 60000 --json | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'The home page did not appear.' }
        Start-Sleep -Seconds 3
        Save-Screenshot $Name
        Write-Host 'Home page reached after sign-in.'
        Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Value "Home page screenshot: $Name.png"
        Stop-Process -Id $home1.Id -Force -ErrorAction SilentlyContinue
    } catch {
        Write-Warning "Home page screenshot skipped: $($_.Exception.Message)"
    } finally {
        $env:CNAI_AGENT_BRIDGE = '0'
        $env:CNAI_AGENT_BRIDGE_PORT = $null
    }
}

if (Test-Path -LiteralPath $appDir) { throw 'Refusing to overwrite an existing installation.' }
New-Item -ItemType Directory -Path $scratch | Out-Null
$shots = Join-Path $scratch 'screenshots'
New-Item -ItemType Directory -Path $shots | Out-Null

if ($mode -eq 'fresh') {
    foreach ($name in @('latest.json', $targetName)) {
        curl.exe --fail --silent --show-error --location --retry 3 --max-time 360 --output "$scratch\$name" "$releases/download/v$expected/$name"
        if ($LASTEXITCODE -ne 0) { throw "Download failed for $name" }
    }
    node "$PSScriptRoot\..\verify-updater-signatures.cjs" $expected $platform $scratch
    if ($LASTEXITCODE -ne 0) { throw 'Installer signature verification failed.' }
    $setup = Start-Process -FilePath (Join-Path $scratch $targetName) -WindowStyle Hidden -ArgumentList '/S' -PassThru -Wait
    $installed = if (Test-Path -LiteralPath $appPath -PathType Leaf) {
        [System.Diagnostics.FileVersionInfo]::GetVersionInfo($appPath).ProductVersion
    }
    if ($setup.ExitCode -ne 0 -or $installed -ne $expected) {
        throw "Fresh installation failed. NSIS exit code $($setup.ExitCode), found version '$installed' at $appPath"
    }
    if ($variant -eq 'cuda' -and !(Test-Path -LiteralPath "$appDir\cublas64_12.dll")) { throw 'CUDA runtime missing after installation.' }
    try {
        $first = Start-Process -FilePath $appPath -WorkingDirectory $appDir -PassThru -RedirectStandardOutput "$scratch\stdout.log" -RedirectStandardError "$scratch\stderr.log"
        $app = Wait-Window $appPath 0 (Get-Date).AddMinutes(3)
        if (!$app) { throw 'No window within three minutes of the first launch.' }
        Start-Sleep -Seconds 20
        $app.Refresh()
        if ($app.HasExited -or !$app.Responding -or !$app.MainWindowHandle.ToInt64()) {
            throw 'The freshly installed app exited or stopped responding at startup.'
        }
        if (!(Test-Path -LiteralPath "$profileDir\classnoteai.db")) { throw 'The first launch did not create its database.' }
        Save-Screenshot "fresh-$variant-$expected"
        $result = "Windows x64 $variant fresh install of $expected (PID $($app.Id)). Verified installer signature, silent installation, responsive first window and new database."
        Write-Host $result
        Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Value $result
        Save-HomeScreenshot $app "fresh-$variant-home-$expected"
        return
    } finally {
        $log = Join-Path $env:LOCALAPPDATA 'com.classnoteai\logs\classnoteai.log'
        if (Test-Path -LiteralPath $log) { Copy-Item -LiteralPath $log -Destination $scratch }
    }
}

# Install only the old release. The app must obtain the upgrade itself.
$installerName = "ClassNoteAI_$($baseline)_x64$suffix-setup.exe"
foreach ($name in @('latest.json', $installerName)) {
    curl.exe --fail --silent --show-error --location --retry 3 --max-time 360 --output "$scratch\$name" "$releases/download/v$baseline/$name"
    if ($LASTEXITCODE -ne 0) { throw "Baseline download failed for $name" }
}
$installer = Join-Path $scratch $installerName
node "$PSScriptRoot\..\verify-updater-signatures.cjs" $baseline $platform $scratch
if ($LASTEXITCODE -ne 0) { throw 'Baseline signature verification failed.' }
$setup = Start-Process -FilePath $installer -WindowStyle Hidden -ArgumentList '/S' -PassThru -Wait
if ($setup.ExitCode -ne 0 -or (Get-AppVersion $appPath) -ne $baseline) {
    throw "Baseline installation failed. NSIS exit code $($setup.ExitCode), expected $appPath"
}
$beforeHash = (Get-FileHash -LiteralPath $appPath).Hash
Write-Host "Installed original $variant $baseline. Executable SHA256 $beforeHash"

function Wait-Release {
    $deadline = (Get-Date).AddMinutes(8)
    do {
        try {
            $file = Join-Path $scratch 'stable.json'
            Invoke-WebRequest -Uri $feed -OutFile $file -TimeoutSec 30
            $manifest = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
        } catch {
            Write-Warning "The $channel manifest is temporarily unavailable."
            $manifest = $null
        }
        if ($manifest.version -eq $expected) {
            $entry = $manifest.platforms.$platform
            if (!$entry.signature -or $entry.url -ne "$releases/download/v$expected/$targetName") {
                throw "Unexpected $platform entry in the $channel manifest."
            }
            Write-Host "$expected is public on $channel. The app will check it independently."
            return
        }
        if ($channel -eq 'stable' -and $manifest.version -and $manifest.version -ne $baseline) {
            throw "Unexpected stable version $($manifest.version). Expected $expected."
        }
        Write-Host "Waiting for $channel $expected until $deadline"
        Start-Sleep -Seconds 30
    } while ((Get-Date) -lt $deadline)
    throw "$expected was not available on $channel within eight minutes."
}


# The profile first: a problem there shows even before the target is public.
if ($channel -ne 'stable') {
    node "$PSScriptRoot\profile.mjs" seed $appPath $channel $baseline
    if ($LASTEXITCODE -ne 0) { throw 'Preparing the test profile failed.' }
}
if ($env:SMOKE_DATA -eq 'true') {
    if ($channel -ne 'stable') { throw 'The full data check only supports the stable channel.' }
    node "$PSScriptRoot\data.mjs" seed $appPath $baseline $shots
    if ($LASTEXITCODE -ne 0) { throw 'Preparing the test data failed.' }
}
Wait-Release
if ((Get-FileHash -LiteralPath $appPath).Hash -ne $beforeHash -or (Get-Process -Name classnoteai -ErrorAction SilentlyContinue)) {
    throw 'Baseline changed or launched before observation.'
}
$observed = Join-Path $scratch 'observed'
New-Item -ItemType Directory -Path $observed | Out-Null
Copy-Item -LiteralPath "$scratch\stable.json" -Destination "$observed\latest.json"

# Launch once. Only observe the application's own update and the NSIS restart.
try {
    $old = Start-Process -FilePath $appPath -WorkingDirectory $appDir -WindowStyle Hidden -PassThru -RedirectStandardOutput "$scratch\stdout.log" -RedirectStandardError "$scratch\stderr.log"
    $null = $old.Handle
    Write-Host "Launched original $baseline (PID $($old.Id)). Waiting for automatic restart."
    $promptShot = (Get-Date).AddSeconds(8)
    $deadline = (Get-Date).AddMinutes(10)
    do {
        Start-Sleep -Seconds 3
        if ($promptShot -and (Get-Date) -ge $promptShot) {
            Save-Screenshot "upgrade-$variant-1-prompt-$baseline"
            $promptShot = $null
        }
        if (Test-Path -LiteralPath "$profileDir\agent-bridge.json") { throw 'Agent bridge unexpectedly enabled.' }
        if (!$old.HasExited) { continue }
        if ($old.ExitCode -ne 0) { throw "Original app exited with $($old.ExitCode)." }
        # Tauri 2.10.1 stages the actual NSIS installer here before exiting.
        # Verify those bytes against the selected variant, without launching it.
        if (!(Test-Path -LiteralPath "$observed\$targetName")) {
            $installers = @(Get-ChildItem -Path "$env:TEMP\ClassNoteAI-*-updater-*\ClassNoteAI-*-installer.exe" -File)
            if ($installers.Count -ne 1) { throw "Expected one Tauri download, found $($installers.Count)." }
            Copy-Item -LiteralPath $installers[0].FullName -Destination "$observed\$targetName"
            node "$PSScriptRoot\..\verify-updater-signatures.cjs" $expected $platform $observed
            if ($LASTEXITCODE -ne 0) { throw 'Actual update download failed signature verification.' }
        }
        $app = Get-Process -Name classnoteai -ErrorAction SilentlyContinue |
            Where-Object { $_.Id -ne $old.Id -and $_.Path -eq $appPath } | Select-Object -First 1
        if (!$app -or !$app.MainWindowHandle.ToInt64()) { continue }
        if ((Get-AppVersion $appPath) -ne $expected) { throw 'Restarted executable is not the expected version.' }
        Start-Sleep -Seconds 8
        $app.Refresh()
        if ($app.HasExited -or !$app.Responding -or !$app.MainWindowHandle.ToInt64()) {
            throw 'The updated app exited or stopped responding at startup.'
        }
        if ($variant -eq 'cuda' -and !(Test-Path -LiteralPath "$appDir\cublas64_12.dll")) { throw 'CUDA runtime missing after upgrade.' }
        if ((Get-FileHash -LiteralPath $appPath).Hash -eq $beforeHash) { throw 'Executable did not change.' }
        Save-Screenshot "upgrade-$variant-2-restarted-$expected"
        $result = "Windows x64 $variant original $baseline (PID $($old.Id)) to $channel $expected (PID $($app.Id)). Verified downloaded installer, automatic installation and responsive restart."
        Write-Host $result
        Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Value $result
        if ($env:SMOKE_DATA -eq 'true') {
            node "$PSScriptRoot\data.mjs" check $appPath $expected $shots $app.Id
            if ($LASTEXITCODE -ne 0) { throw 'The user data did not survive the update.' }
            Save-Screenshot "upgrade-$variant-3-data-$expected"
            return
        }
        if ($channel -eq 'stable') {
            Save-HomeScreenshot $app "upgrade-$variant-3-home-$expected"
            return
        }
        node "$PSScriptRoot\profile.mjs" check $appPath $channel $expected $app.Id
        if ($LASTEXITCODE -ne 0) { throw 'The user data did not survive the update.' }
        Save-Screenshot "upgrade-$variant-3-home-$expected"
        Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Value "Still there after the update: the sign-in, the course, the $channel channel and the finished setup. Recordings, subtitles and notes are not checked."
        return
    } while ((Get-Date) -lt $deadline)
    throw "No responsive upgraded window. Expected $expected, found $(Get-AppVersion $appPath)."
} finally {
    $log = Join-Path $env:LOCALAPPDATA 'com.classnoteai\logs\classnoteai.log'
    if (Test-Path -LiteralPath $log) { Copy-Item -LiteralPath $log -Destination $scratch }
}
