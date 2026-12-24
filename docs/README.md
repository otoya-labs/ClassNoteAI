# ClassNote AI documentation

New here? Start with the [project overview](https://github.com/otoya-labs/ClassNoteAI#readme) ([繁體中文](https://github.com/otoya-labs/ClassNoteAI/blob/main/README.zh-TW.md)).

## Using the app

| | English | 繁體中文 |
|---|---|---|
| Install, record, review and privacy settings | [User guide](user-guide.md) | [使用說明](user-guide.zh-TW.md) |
| Moving from v0.7.1 or older | [Upgrading](upgrading.md) | [舊版升級](upgrading.zh-TW.md) |
| What changed in each version | [Releases](https://github.com/otoya-labs/ClassNoteAI/releases) | [版本說明](https://github.com/otoya-labs/ClassNoteAI/releases) |

## Working on the code

- [Architecture](ARCHITECTURE.md): how a lecture moves through the app, and where the code is
- [Contributing](https://github.com/otoya-labs/ClassNoteAI/blob/main/CONTRIBUTING.md): setup, tests and pull requests
- [Agent CLI](development/AGENT_CLI.md): drive a development build from the command line
- [Release smoke test](https://github.com/otoya-labs/ClassNoteAI/blob/main/ClassNoteAI/docs/sop/release-smoke-test.md) and [update verification](https://github.com/otoya-labs/ClassNoteAI/blob/main/ClassNoteAI/docs/sop/update-verification.md) (Chinese)

## Design records

These describe decisions at the time they were written. They are kept for background and may not match the current app.

- [Interface design system](https://github.com/otoya-labs/ClassNoteAI/blob/main/ClassNoteAI/docs/design/h18-deep/H18-DESIGN-SYSTEM.md)
- The `whisper/`, `transcription/`, `translation/`, `pdf/` and `storage/` folders cover versions before v0.6.5, which used different speech and translation models.
