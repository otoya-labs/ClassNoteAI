# ClassNoteAI · Code Signing

> Status (checked on the published 0.7.3 and 0.7.4-alpha.2 files, 2026-12-24):
>
> - **macOS:** signed with a Developer ID certificate and notarized.
> - **Windows:** installers have **no** Authenticode signature, so SmartScreen
>   can warn. Section 2 describes what a certificate would need.
> - **Updates:** every update package carries Tauri's own ed25519 signature,
>   and the app checks it before installing.
>
> None of the signing keys are in this repository. How a release is made:
> `.agent/skills/release_process/SKILL.md`.

## 1. Why sign

| Platform | If unsigned | If signed |
|----------|-------------|-----------|
| Windows  | SmartScreen "unrecognized publisher" warning; auto-updater (Tauri) refuses installer signature mismatch on update. | Trusted publisher, silent SmartScreen, updater verifies cert chain. |
| macOS    | Gatekeeper blocks (`damaged / unidentified developer`); user must `xattr -d com.apple.quarantine` manually. | Notarized DMG opens cleanly; required for distribution outside App Store. |
| Updater  | `Tauri Updater` ed25519 signature still required regardless — that is *separate* from OS code signing. | Both signatures pass. |

Tauri's **updater signature** (ed25519, see `plugins.updater.pubkey` in
`tauri.conf.json`) and the **OS code signature** are independent — both are
needed for a clean release.

## 2. Windows signing

### 2.1 Certificate sources

Pick one (rough cost / hassle ladder):

1. **Self-signed** — only useful for internal testing. Users still get
   SmartScreen. Do not ship to public.
2. **DigiCert / Sectigo OV cert** — ~USD 250-500/yr, requires identity
   verification, ships as `.pfx` or HSM token.
3. **DigiCert / Sectigo EV cert** — ~USD 500-700/yr, instant SmartScreen
   reputation, **must** live on a hardware token (HSM / YubiKey FIPS).
4. **SignPath.io / Azure Trusted Signing** — managed signing service; cert
   never leaves their HSM, you submit unsigned binaries via API. Easiest for
   CI; recommended.

### 2.2 How Tauri picks the cert up

`tauri.conf.json → bundle.windows`:

```jsonc
{
  "windows": {
    "certificateThumbprint": null,        // SHA-1 thumbprint of cert in Windows cert store
    "digestAlgorithm": "sha256",
    "timestampUrl": "http://timestamp.digicert.com"
  }
}
```

- `certificateThumbprint`: SHA-1 of the cert installed in the local user's
  cert store (`Cert:\CurrentUser\My` on PowerShell). Tauri shells out to
  `signtool.exe sign /sha1 <thumbprint> ...`.
- For HSM / token cert, the thumbprint is enough — `signtool` finds the cert
  and prompts the token (cannot be done in headless CI without dongle pass-
  through; that's why SignPath/Trusted Signing is preferred for CI).
- For SignPath: skip `certificateThumbprint`, use `bundle.windows.signCommand`
  (Tauri ≥ 2.0.0-beta.21) to invoke their CLI instead.

### 2.3 Why timestampUrl matters

When the signing cert expires (typically 1-3 yrs), **without a timestamp** the
signature becomes invalid the moment the cert expires — every shipped build
breaks. With a timestamp, the OS validates: "this binary was signed *while
the cert was valid*", and the signature stays trusted forever.

**Always set `timestampUrl`.** Recommended servers (RFC 3161, sha256):

| Provider  | URL                                  | Notes |
|-----------|--------------------------------------|-------|
| DigiCert  | `http://timestamp.digicert.com`      | Default in this repo. Free, reliable. |
| Sectigo   | `http://timestamp.sectigo.com`       | Backup. |
| GlobalSign| `http://timestamp.globalsign.com/tsa/r6advanced1` | Backup. |

If timestamp server is down at sign time, build fails — keep a fallback in
mind (manually re-run, or switch in conf and re-build).

## 3. macOS signing

### 3.1 Prereqs

- Apple Developer Program membership (USD 99/yr).
- "Developer ID Application" cert installed in Keychain.
- App-specific password for `notarytool` (created at appleid.apple.com).

### 3.2 Tauri config

`signingIdentity` stays `null` in `tauri.conf.json`. The release workflow
imports the certificate into a temporary keychain, looks up the "Developer ID
Application" identity and passes it as `APPLE_SIGNING_IDENTITY`. It signs the
bundled native files first, then `tauri build` signs the app.

`Entitlements.plist` holds one entry, `com.apple.security.device.audio-input`,
for recording.

### 3.3 Notarization

`tauri build` notarizes the app when `APPLE_ID`, `APPLE_PASSWORD` and
`APPLE_TEAM_ID` are set, which the release workflow does.

## 4. Secrets the release build uses

They are kept where the signed builds are made, not in this repository.

| Name | Purpose |
|------|---------|
| `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | ed25519 key for the **updater** signature |
| `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD` | Developer ID certificate as a base64 `.p12` |
| `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | notarization |

There is no Windows signing secret.

## 5. Adding Windows signing

The certificate has to be available on the build machine, either:

- a self-hosted runner with the HSM token plugged in, **or**
- a hosted runner that imports a `.pfx` with `Import-PfxCertificate`, **or**
- a signing service (SignPath, Azure Trusted Signing) called through
  `bundle.windows.signCommand`.

Then set the thumbprint or the sign command (section 2.2), build a reviewed tag
and check the installer as in section 6. The timestamp server is already set.

## 6. Verifying a signed build

```powershell
# Windows: expect "Successfully verified" + "The signature is timestamped"
# once installers are signed; today it reports that no signature was found.
signtool verify /pa /v ClassNoteAI_*.exe
```
```sh
# macOS: spctl must say "accepted source=Notarized"
codesign -dv --verbose=4 ClassNoteAI.app
spctl -a -t exec -vv ClassNoteAI.app
```

## 7. References

- Tauri Distribution docs: https://v2.tauri.app/distribute/
- Microsoft signtool: https://learn.microsoft.com/en-us/dotnet/framework/tools/signtool-exe
- Apple notarytool: https://developer.apple.com/documentation/security/notarizing_macos_software_before_distribution
- SignPath OSS: https://signpath.org/foundation
- Azure Trusted Signing: https://learn.microsoft.com/en-us/azure/trusted-signing/
