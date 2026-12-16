<div align="center">

# ClassNote AI

**A desktop study companion for recording lectures, turning them into searchable notes, and asking questions with your own AI tools.**

[![Release](https://img.shields.io/github/v/release/otoya-labs/ClassNoteAI)](https://github.com/otoya-labs/ClassNoteAI/releases/latest)
![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-blue)
![License](https://img.shields.io/badge/license-MIT-green)

[Download](https://github.com/otoya-labs/ClassNoteAI/releases/latest) | [Landing Page](https://otoya-labs.github.io/ClassNoteAI/landing/) | [Contributing](CONTRIBUTING.md)

</div>

---

ClassNote AI records English lectures on your computer. You can take notes while recording, then reopen the lecture to read the transcript and play the audio. Translation, summaries and Q&A depend on the services you configure.

## What It Does

| Area | Capability |
|---|---|
| Live recording | Record a class and generate transcript captions while the session is running. |
| Media import | The agent CLI exposes an experimental media import workflow. The desktop recording screen accepts PDF slides. |
| Translation | Produce Chinese subtitles from English lecture audio, with final transcript text used for stable translation. |
| Recording recovery | The app periodically saves audio during recording. After an interruption, check the recovery prompt. Automatic shutoff and speaker identification are still in development. |
| Course memory | Search across lecture transcripts, PDFs, notes, and course material. |
| AI assistant | Ask questions about a lecture or course using your configured AI provider. |
| Local-first data | Store lecture data, subtitles, notes, and indexes on your machine. |
| Desktop app | Runs as a macOS / Windows desktop app; no separate server setup for normal use. |

## Download

Get the latest build from [Releases](https://github.com/otoya-labs/ClassNoteAI/releases/latest).

**Existing installations of v0.6.0-alpha.7 through v0.7.1** use a retired update address. The original v0.7.1 app also lacks a working install action. Those binaries cannot fetch a fix themselves. For affected installations, [the release page](https://github.com/otoya-labs/ClassNoteAI/releases) provides replacements. Save your work and choose the same Windows variant.

From v0.7.2, ClassNoteAI checks for updates on startup. On an idle launch, a ten-second countdown precedes the automatic download, signature check, installation and restart. Choose **稍後再說** to defer. Interacting with the app cancels unattended installation for that launch. You can change this preference or check for updates under **個人頁 → 關於與更新**.

| Platform | Asset |
|---|---|
| macOS | `ClassNoteAI_<version>_aarch64.dmg` |
| Windows | `ClassNoteAI_<version>_x64-setup.exe` |
| Windows GPU build | `ClassNoteAI_<version>_x64-cuda-setup.exe` |

## Before your first class

**If you downloaded v0.7.1**, the setup wizard installs older models. Open **個人頁 → 本地轉錄模型** and download **parakeet-int8** for live English captions. Use **結束 · 儲存** before closing the window. The fixes on `main` have not shipped in that installer.

**From v0.7.2**, first-run setup checks for Nemotron and downloads the INT8 files (about 851 MiB) if neither variant is installed. A cloud AI account is optional.

1. Create a local profile, add a course and create a lecture. From v0.7.3, you can connect a local AI server during setup or later in **個人頁 → AI 服務**.
2. Choose **準備錄音** on the home page for a scheduled class. Start recording on the lecture screen and speak in English. Confirm that the timer and captions advance.
3. Add a note. Stop and save, then reopen the lecture and check playback, text and notes.
4. Try this with a short sample before relying on the app during a class. Keep a backup for important sessions.

## Privacy

- Lecture data is stored locally by default.
- Local transcription and indexing do not require uploading class audio.
- In v0.7.1, subtitle translation can send transcript text to Google if local translation fails, even without an API key. For sensitive material, avoid that release.
- From v0.7.2, automatic subtitle translation uses Google only when selected. You can turn it off under **個人頁 → 翻譯**. Cloud summaries and Q&A can send lecture content to your configured provider.
- There is no hidden telemetry pipeline for lecture content.

## Development

For setup, CI notes, and contribution guidance, see [CONTRIBUTING.md](CONTRIBUTING.md).

Common local commands live in the app directory:

```bash
cd ClassNoteAI
npm install
npm run tauri:dev
```

The app workspace also includes an opt-in agent CLI for local debugging, smoke checks, and high-level workflow validation.

## License

[MIT License](LICENSE)
