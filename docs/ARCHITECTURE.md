# Architecture

ClassNote AI is a [Tauri 2](https://tauri.app/) desktop app: a React and TypeScript interface running in the system web view, and a Rust process that owns the models, the database and the files. There is no server component.

All paths below are relative to [`ClassNoteAI/`](../ClassNoteAI).

## Following one lecture

```mermaid
sequenceDiagram
    participant UI as React interface
    participant Core as Rust core
    participant MT as llama-server (translation)
    participant AI as AI service (optional)
    UI->>Core: microphone audio, in small chunks
    Core-->>UI: English text as it is recognised
    UI->>UI: group words into sentences
    UI->>Core: one finished sentence
    Core->>MT: translate
    MT-->>Core: translation
    Core-->>UI: bilingual caption
    UI->>Core: stop: save audio, captions and lecture
    UI->>AI: summary, chapters, practice questions
    UI->>Core: build the search index
```

1. **Capture.** `src/services/audioRecorder.ts` reads the microphone. `src/services/recordingSessionService.ts` owns the recording from start to save, so moving between pages does not interrupt it. Audio is written to disk during the recording so an interrupted session can be restored.
2. **Speech to text.** `src-tauri/src/asr/` runs NVIDIA's Nemotron streaming English model inside the app through `parakeet-rs` and ONNX Runtime. Text comes back through `asr-text` events.
3. **Sentences.** `src/services/streaming/` turns the word stream into sentences and passes each one on for translation.
4. **Translation.** `src-tauri/src/translation/` starts a bundled `llama-server` from llama.cpp and sends it sentences for TranslateGemma. Google is an alternative the user can select.
5. **Storage.** `src-tauri/src/storage/` keeps courses, lectures, captions, AI summaries and embeddings in SQLite. Audio and PDFs are files next to the database. Typed notes, exam marks and AI tutor conversations are kept in the web view's `localStorage`.
6. **After class.** `src/services/llm/` asks the selected AI service for a summary, chapters and practice questions.
7. **Questions.** `src/services/ragService.ts` splits transcripts and slides into passages. `src-tauri/src/embedding/` embeds them with `bge-small-en-v1.5` on Candle. A question is matched by both meaning and keywords, and the best passages go to the AI service along with it. Answers cite those passages.

## AI services

Every AI feature goes through one interface in `src/services/llm/`, with three implementations in `providers/`: a local OpenAI-compatible server, GitHub Models and a ChatGPT subscription. `registry.ts` picks the active one. When the local server is selected, it never falls back to a cloud service.

Keys are held in the macOS Keychain or Windows Credential Manager by `src-tauri/src/secrets.rs` (from 0.7.4). Private Canvas links are kept there too: `canvas_links.rs` takes them out of a course or the settings before they reach the database.

The web view may only contact the services listed in `src-tauri/capabilities/default.json`. Sites the user pastes go through `src-tauri/src/web_fetch.rs`, which asks the user about each new site, refuses addresses that are not public or belong to this computer's own networks, and limits size and time. `site_prompt.rs` shows the question; Enter and Esc answer no.

## Code map

| Path | Contents |
|---|---|
| `src/components/h18/` | Current interface: home, course, recording, review, AI tutor and settings pages |
| `src/services/` | Recording, translation, search, AI and update logic on the interface side |
| `src-tauri/src/lib.rs` | Commands the interface can call |
| `src-tauri/src/asr/`, `translation/`, `embedding/` | On-device models |
| `src-tauri/src/downloads/`, `setup/` | Model downloads and first-run checks |
| `src-tauri/src/updater.rs` | Signed updates by release channel |
| `src-tauri/src/agent_bridge.rs` | Opt-in local control for testing; see the [agent CLI](development/AGENT_CLI.md) |
| `scripts/`, `evals/` | Development tools and quality evaluations |

## Releases

Each reviewed `v*` tag is built in GitHub Actions into a signed, notarized macOS app and two Windows installers (standard and CUDA). The app reads an update manifest for its channel, checks the package signature and installs it. The current manifests are in [`docs/updater/`](updater).
