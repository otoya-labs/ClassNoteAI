**English** | [繁體中文](upgrading.zh-TW.md)

# Upgrading from older versions

## v0.6.0-alpha.7 to v0.7.1: reinstall once

These versions look for updates at an address that no longer works, so they cannot update themselves. The original v0.7.1 also has no working install button.

1. Stop any recording and save your work, then quit the app.
2. Download the current installer from the [latest release](https://github.com/otoya-labs/ClassNoteAI/releases/latest). On Windows, pick the same kind you have now: standard or CUDA.
3. Install it over the old version.

Later versions update themselves.

## v0.7.2 and later: automatic

The app checks for updates when it starts and installs them if you leave it idle. See [updates](user-guide.md#updates).

## If you stay on v0.7.1

- Setup installs older speech models. Open **個人頁 → 本地轉錄模型** (Profile → Local speech models) and download **parakeet-int8** for live English captions.
- Press **結束 · 儲存** (Stop and save) before closing the window.
- If local translation fails, captions can be sent to Google even without an API key. Do not use this version for sensitive material. From v0.7.2, captions go to Google only if you choose it.

## Going back from 0.7.4 to 0.7.3

Version 0.7.4 moves keys, sign-ins and Canvas links to the system's credential store. After going back to 0.7.3 you need to enter them again.
