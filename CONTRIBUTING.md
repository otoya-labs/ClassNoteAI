# Contributing to ClassNote AI

Prerequisites and build instructions for contributors. For using the app, see the [user guide](docs/user-guide.md); for how the code fits together, see the [architecture notes](docs/ARCHITECTURE.md).

## Tech stack

- **Frontend**: React 18 + TypeScript + Tailwind CSS + Vite
- **App shell**: Tauri v2 (Rust)
- **Speech to text**: Nemotron streaming (English) via `parakeet-rs` and ONNX Runtime, in-process
- **Translation**: TranslateGemma through a llama.cpp `llama-server` sidecar, or Google if selected
- **Embeddings**: Candle (`bge-small-en-v1.5`)
- **Storage**: SQLite (`rusqlite`, bundled)
- **AI services**: local OpenAI-compatible server / GitHub Models / ChatGPT subscription (through `src/services/llm/`)

## Prerequisites

### Both platforms

- Node.js 20+
- Rust stable (install via [rustup](https://rustup.rs))
- Git

### macOS

- Xcode Command Line Tools (`xcode-select --install`)
- A Mac with Apple silicon (release builds target `aarch64` only)
- `brew install llama.cpp`, if you want on-device translation. Development builds do not bundle the `llama-server` it needs.

### Windows

- Visual Studio 2022 or 2026 with **Desktop development with C++** workload (needs MSVC + Windows SDK)
- Git Bash (ships with Git for Windows)

## Build

```bash
# Clone
git clone https://github.com/otoya-labs/ClassNoteAI.git
cd ClassNoteAI/ClassNoteAI

# Frontend deps
npm ci

# Required: ONNX Runtime. Without it the app hangs during startup.
bash src-tauri/scripts/fetch-onnxruntime.sh

# Dev run
npm run tauri:dev
```

On **Windows**, use the batch file that sets up the Visual Studio environment first:

```bat
src-tauri\scripts\win-tauri-dev.bat
```

The wrapper auto-detects VS 2026 / VS 2022 / VS Build Tools. Override via env vars:

- `VS_VCVARS` — path to `vcvars64.bat`
- `CMAKE_GENERATOR` — CMake Visual Studio generator string

## Tests

```bash
# Frontend (from ClassNoteAI/)
npx vitest run

# Rust, macOS (from ClassNoteAI/src-tauri/, after fetch-onnxruntime.sh)
ORT_DYLIB_PATH="$PWD/resources/ort/libonnxruntime.1.23.0.dylib" cargo test
```

Set `ORT_DYLIB_PATH` as shown. Without it, the ONNX Runtime test never finishes. On Windows the file is `resources/ort/onnxruntime.dll`.

CI does not run the Rust tests, so run them yourself when you change Rust code.

## Release build

```bash
# macOS
npm run tauri build

# Windows
src-tauri\scripts\win-tauri-build.bat
```

Output:

- `src-tauri/target/release/bundle/dmg/*.dmg` (macOS)
- `src-tauri/target/release/bundle/macos/*.app.tar.gz` (macOS, for updater)
- `src-tauri/target/release/bundle/msi/*.msi` (Windows, MSI)
- `src-tauri/target/release/bundle/nsis/*-setup.exe` (Windows, NSIS)

## Project layout

```
ClassNoteAI/
├── src/                       # React frontend
│   ├── components/            # UI
│   └── services/              # Client-side logic
│       ├── llm/               # LLMProvider abstraction + providers
│       ├── embeddingService.ts    # Candle wrapper
│       ├── embeddingStorageService.ts  # SQLite-backed RAG store
│       ├── ragService.ts      # Chunk + index + retrieve
│       ├── recordingSessionService.ts  # Recording lifecycle
│       └── streaming/         # Words -> sentences -> translation
├── src-tauri/                 # Tauri Rust backend
│   ├── src/
│   │   ├── asr/               # Nemotron speech to text
│   │   ├── translation/       # TranslateGemma sidecar and Google
│   │   ├── embedding/         # Candle bge-small-en-v1.5
│   │   ├── storage/           # SQLite (courses, lectures, notes, subtitles, embeddings, chat)
│   │   ├── oauth.rs           # Localhost listener for ChatGPT OAuth callback
│   │   └── lib.rs             # Tauri command handlers
│   └── scripts/               # Windows helpers, ONNX Runtime download
├── scripts/                   # Agent CLI and dev launchers
└── evals/                     # Quality evaluations
```

## Branch strategy

Trunk-based development:

- **`main`** is the sole long-lived branch. Every merged PR lands here. CI runs on `main`. Dependabot targets `main`.
- **Releases are tags, not branches.** Stable: `v0.6.0`, `v0.7.0`. Pre-release: `v0.6.0-alpha.4`, `v0.6.0-beta.1`. The auto-updater fetches by tag, not by branch.
- **Short-lived `feat/*` branches** only for multi-week work (e.g. the v0.6.5 speech pipeline overhaul). Everyday fixes and small features land directly on `main`.
- **After a feature branch merges**, archive it as a tag and delete the branch: `git tag archive/<name> <old-tip-sha> && git push origin archive/<name> && git push origin --delete <name>`. History stays reachable; branch list stays clean.
- **PRs merge with a merge commit.** Squash and rebase merging are turned off, so keep each commit meaningful.

### Current state

The state of `main` at any moment: it contains every merged PR, both stable and pre-release work. **Users should never `git clone main` for production use** — install from the [Releases page](https://github.com/otoya-labs/ClassNoteAI/releases) instead, where tagged builds are signed, notarized (macOS), and tested. `main` exists for contributors.

Check the [Releases page](https://github.com/otoya-labs/ClassNoteAI/releases) for the latest stable and prerelease versions.

### Why not GitFlow / main-vs-develop split

Considered and rejected for a solo-maintainer alpha-stage project. GitFlow works when a dedicated release manager cuts stable releases on cadence; a two-long-lived-branch model creates dependabot-target confusion, merge-conflict tax at every stable cut, and "which branch is authoritative?" questions from visitors. Trunk-based with disciplined tagging solves the same problem with one moving part.

## CI

Pull requests run three jobs: `pr-check-frontend` (tests and a production frontend build), `pr-check-macos` and `pr-check-windows` (both `cargo check`). CodeQL also scans four languages. All of these must pass before merging. Changes that touch only Markdown do not start the `pr-check` jobs, so a maintainer starts them by hand. See [.github/workflows/](.github/workflows/).

Releases are started by hand: a reviewed `v*` tag is built and signed for both platforms, and the files are uploaded to a draft GitHub Release. The `Merge Update Manifest` workflow then checks the signatures and publishes it.

## Code style

- Conventional Commits for PR titles / commit messages (the CI release-notes generator parses these)
- `tsc --noEmit` must pass
- `cargo check` must pass on macOS and Windows
- `npx vitest run` must pass
- `cargo test` must pass if you change Rust code; see [Tests](#tests)

## License

MIT. By contributing, you agree your changes are licensed under MIT.
