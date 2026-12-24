<div align="center">

**English** | [繁體中文](README.zh-TW.md)

# ClassNote AI

**Follow lectures in English when it isn't your first language: live captions with translation, then a recording you can replay and ask questions about.**

[![Download for macOS](https://img.shields.io/badge/Download-macOS_(Apple_silicon)-0067C0?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/otoya-labs/ClassNoteAI/releases/latest)
[![Download for Windows](https://img.shields.io/badge/Download-Windows_(x64)-0067C0?style=for-the-badge)](https://github.com/otoya-labs/ClassNoteAI/releases/latest)

[![Release](https://img.shields.io/github/v/release/otoya-labs/ClassNoteAI?label=stable)](https://github.com/otoya-labs/ClassNoteAI/releases/latest)

<img src="docs/images/live-captions.gif" width="900" alt="Recording a lecture: English captions appear word by word, and a Chinese translation follows each sentence">

</div>

ClassNote AI is a desktop app. It records the lecture, transcribes it on your computer and keeps everything on your disk. The app is free to download. Connecting an AI service is optional, and a cloud service may charge you under your own account.

The app's interface is currently in Traditional Chinese only. Speech recognition is English only.

## Features

### Captions while the lecturer is speaking

English captions appear as the class goes on, each followed by a translation. Speech recognition and translation both run on your computer. Translate into Traditional Chinese, Simplified Chinese, Japanese or Korean. Take notes in a floating panel, or flag a moment that sounds like exam material.

<img src="docs/images/live-captions.png" width="820" alt="Recording page: English captions with Chinese translations, and a floating notes panel beside them">

### Review instead of re-listening

Play the recording and the transcript follows along. Read in English, in translation or both, and open the lecture's PDF slides from the same page. Lectures export to SRT or Markdown.

With an AI service connected, each lecture also gets chapters, a summary and practice questions. These are written in Chinese if your translation language is Chinese, and in English otherwise.

<img src="docs/images/review.png" width="820" alt="Lecture review page: chapters on the left, a transcript in Chinese and English in the middle, an AI summary on the right">

### Ask about the lecture

Ask in your own language. Answers list the transcript passages or slide pages they draw on, so you can check them.

<img src="docs/images/ai-tutor.png" width="820" alt="AI tutor answering a question in Chinese, with links to the transcript passages it used">

### Keep a term in one place

Paste a syllabus, upload it as a PDF or give the address of a public course page, and the AI service fills in the schedule and topics for you to edit. A Canvas calendar feed can bring in due dates. In the versions up to 0.7.4-alpha.2, course page addresses do not work and Canvas needs an address ending in `instructure.com`.

<img src="docs/images/course.png" width="820" alt="Course page with the grading breakdown and ten weekly topics filled in from a syllabus">

<sub>Images show version 0.7.4-alpha.2 with a made-up course and a synthetic voice. The animation plays at real speed.</sub>

## Download and first use

Get the installer from the [latest release](https://github.com/otoya-labs/ClassNoteAI/releases/latest).

| Your computer | File ending in |
|---|---|
| Mac with Apple silicon | `aarch64.dmg` |
| Windows, 64-bit | `x64-setup.exe` |
| Windows with an NVIDIA graphics card, for faster translation | `x64-cuda-setup.exe` |

Intel Macs and Linux have no installer.

1. Open the app, enter a username and follow the setup. It downloads the English speech model (about 850 MB).
2. For translated captions, open **個人頁 → 翻譯** (Profile → Translation) and download the translation model (about 2.5 GB).
3. For summaries and questions, open **個人頁 → AI 服務** (Profile → AI services). Choose a model server on your own computer, [GitHub Models](https://docs.github.com/en/github-models) (AI models hosted by GitHub) or a ChatGPT subscription.
4. Add a course, add a lecture and press **開始錄音** (Start recording). Try a short test before relying on it in class.

The [user guide](docs/user-guide.md) covers each step. If you have v0.7.1 or older, read [upgrading](docs/upgrading.md) first.

One short test, with translation running on the computer:

| | Result |
|---|---|
| Models downloaded | about 3.4 GB (speech 850 MB, translation 2.5 GB) |
| Memory during a 105-second recording | about 5 GB |
| Delay from the end of a sentence to its English caption | usually about 1 second; longest in this test, about 2.5 seconds |
| Delay from the end of a sentence to its translation | usually about 2 seconds; longest in this test, about 4 seconds |

<sub>Pre-release 0.7.4-alpha.2, built from source, on a Mac Studio (M3 Ultra, 256 GB memory) with macOS 27.2. The same 105 seconds of synthetic English speech, 25 sentences, recorded twice. Longer lectures use more memory, and captions fall further behind on a busy computer. The stable 0.7.3 was not measured; it lacks a fix that slows the memory growth. Slower computers were not measured either.</sub>

## Privacy

There is no account server and no usage tracking. Recordings, transcripts, notes and the search index stay on your computer.

| Leaves your computer | When |
|---|---|
| Transcripts, notes, slide text, course outlines and the questions you ask | If you connect a cloud AI service. Summaries then run automatically after each recording, and a syllabus is processed as soon as you add the course. |
| Caption text | If you choose Google for translation, or point translation at a server on another computer. |
| Your address, as with any website visit | When the app downloads models (Hugging Face), checks for updates (GitHub) or loads fonts (Google Fonts), when you connect Canvas and when it reads a course page you gave it. |

Audio is never uploaded. If you select a local AI server, the app does not fall back to a cloud one. [Details and settings](docs/user-guide.md#privacy-settings)

## Run from source

You need Node.js 20+, stable Rust, and the Xcode Command Line Tools or Visual Studio with C++.

```bash
git clone https://github.com/otoya-labs/ClassNoteAI.git
cd ClassNoteAI/ClassNoteAI
npm ci
bash src-tauri/scripts/fetch-onnxruntime.sh   # speech recognition; without it the app opens but makes no subtitles
npm run tauri:dev
```

The first build takes several minutes. On-device translation also needs `llama-server` on your `PATH`; on a Mac, `brew install llama.cpp` provides it.

See [CONTRIBUTING.md](CONTRIBUTING.md) for Windows, [tests](CONTRIBUTING.md#tests) and release builds.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-dark.svg">
  <img src="docs/images/architecture.svg" width="640" alt="Diagram: the microphone feeds the React interface, which works with a Rust core. The core runs speech recognition, translation and search on your computer and stores data in SQLite. An AI service is optional.">
</picture>

The [architecture notes](docs/ARCHITECTURE.md) follow a lecture through the code.

## Documentation

- [User guide](docs/user-guide.md)
- [Upgrading from older versions](docs/upgrading.md)
- [All documentation](docs/README.md)
- [Release notes](https://github.com/otoya-labs/ClassNoteAI/releases)

Found a problem or have an idea? [Open an issue](https://github.com/otoya-labs/ClassNoteAI/issues).

## License

MIT, as stated in [CONTRIBUTING.md](CONTRIBUTING.md#license).
