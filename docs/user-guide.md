**English** | [繁體中文](user-guide.zh-TW.md)

# User guide

This guide covers installing ClassNote AI, recording a first lecture and choosing what leaves your computer. The interface is in Traditional Chinese, so button names are given in Chinese with a translation.

- [Install](#install)
- [First launch](#first-launch)
- [Set up translation](#set-up-translation)
- [Connect an AI service](#connect-an-ai-service)
- [Record a lecture](#record-a-lecture)
- [Review a lecture](#review-a-lecture)
- [Privacy settings](#privacy-settings)
- [Where your data is](#where-your-data-is)
- [Updates](#updates)
- [Known limits](#known-limits)

## Install

Download the file for your computer from the [latest release](https://github.com/otoya-labs/ClassNoteAI/releases/latest).

- **macOS**: open the `.dmg` and drag the app to Applications. You need a Mac with Apple silicon.
- **Windows**: run `x64-setup.exe`. `x64-cuda-setup.exe` runs translation on an NVIDIA graphics card. It is a much larger download, and the standard installer works on the same computer.

Keep about 4 GB free for models, plus room for recordings.

## First launch

1. Enter a username. It names a profile on this computer; it is not an online account.
2. Choose the language captions are translated into.
3. Connect an AI service, or skip it (**跳過此步驟**).
4. Read the recording reminder and tick the box. Get any permission you need before recording a class.
5. Add a Canvas calendar feed, or skip it. If your school uses its own Canvas address, the app asks you to allow that site.
6. Install the English speech model (about 850 MB). The optional search model (about 130 MB) lets the AI tutor find relevant passages.

## Set up translation

Open **個人頁 → 翻譯** (Profile → Translation).

- **On your computer**: download the TranslateGemma 4B model (about 2.5 GB). Captions stay on your machine. This is the default.
- **Google**: caption text is sent to Google, even if you leave the API key empty.

You can also turn automatic translation off. English captions work without it.

## Connect an AI service

Open **個人頁 → AI 服務** (Profile → AI services). Summaries, chapters, practice questions, the AI tutor and syllabus import need one of these:

| Service | What you need |
|---|---|
| Local AI (**本機 AI**) | A server with an OpenAI-compatible API running on your computer, such as llama.cpp's `llama-server`. Enter its address, press **讀取模型** (Load models) and pick one. |
| GitHub Models | A GitHub personal access token with the `models:read` permission. |
| ChatGPT subscription | Sign in through your browser. This uses the Codex sign-in flow and is not an official integration. |

Recording and captions work without any of them.

Summaries, chapters and practice questions are written in Chinese if your translation language is Traditional or Simplified Chinese. For any other choice, including Japanese and Korean, they are in English.

## Record a lecture

1. Press **＋** in the left bar to add a course, then **新增 →** (Add) on the course page to add a lecture.
2. To follow slides alongside the captions, press **匯入教材** (Import material) and choose a PDF.
3. Press **開始錄音** (Start recording). Allow microphone access if asked. Check that the timer moves and captions appear.
4. During class, **筆記** (Notes) opens a floating panel, and **標記考點** (Mark for exam) flags the current moment.
5. Press **結束 · 儲存** (Stop and save), then **結束** (Stop) to confirm. Wait until the app says the lecture is saved.

If captions are still catching up when you stop, the app keeps waiting for them, so leave it open. Version 0.7.3 and older waited only about ten seconds; on a busy computer, sentences not finished by then are missing from the transcript. The saved audio runs to the end in either case.

If the app closes during a recording, open it again. It offers to restore what was saved.

### If the recording cannot be written to disk

This describes 0.7.4 and later.

- **開始錄音** (Start recording) first tries to write a test file. If that fails, recording does not start and the app says why.
- If writing stops working during class (disk full, folder turned read-only, external drive came loose), a warning appears within seconds. Recording continues and the sound is held in memory, for up to 30 minutes; after that the oldest part is dropped. Writing resumes by itself once the disk is back, and any dropped part is silent in the recording.
- If the audio still cannot be saved when you stop, the captions are saved to the lecture separately. If the app's whole folder cannot be written, for example because it is on an external drive that was unplugged, the captions stay in memory too. The app says what has been saved.
- Press **再試一次** (Try again) or **另存到別處…** (Save somewhere else). Keep the app open until then: anything that is only in memory is gone once the app closes.
- A copy saved somewhere else cannot be played on the lecture's page. The page shows where you saved it.

## Review a lecture

Open the lecture from its course page.

- **展開播放器** (Show player) opens the playback bar. The transcript follows the audio.
- **雙語 / 中 / EN** switches between both languages, translation only and English only.
- The right-hand tabs hold your notes, the AI summary and the practice questions.
- **匯入 PDF 教材** (Import PDF) links slides to the lecture.
- Right-click a lecture in its course page to export it as SRT or Markdown.
- <kbd>⌘K</kbd> / <kbd>Ctrl K</kbd> searches courses, lectures and notes. Searching inside transcripts is new in 0.7.4.

## Privacy settings

Model downloads, update checks and interface fonts happen by default. Everything else below happens only after you connect a service or change a setting.

| Goes out | To | How to stop it |
|---|---|---|
| Transcript and slide text, for summaries, chapters and answers | The cloud AI service you connected | Use local AI, or do not connect a service |
| The syllabus you add to a course, pasted, from a PDF or from a web page, including any names and email addresses in it. It is sent as soon as you create the course. | The same service | Leave the syllabus out, or use local AI |
| Your questions to the AI tutor, with part of the earlier conversation and the passages it looks up | The same service | Use local AI |
| Your notes, when you ask the AI tutor about them | The same service | Do not ask about your notes, or use local AI |
| Caption text, if you choose Google | Google | Keep translation on the local model |
| Caption text, if you change the translation server address to another computer | That computer | Keep the default address |
| Requests for your calendar and announcements | Your school's Canvas | Do not add a feed |
| Requests for a course page you gave the address of, and up to four related pages on the same site | That website | Paste the text or upload a PDF |
| Model downloads | Hugging Face | Needed once per model |
| Update checks | GitHub | Profile → About and updates |
| Interface fonts | Google Fonts | No setting yet; the app uses system fonts when offline |

With a cloud service connected, summaries run after every recording without asking again.

Profile → AI services also has a switch for reading slides with a vision model. Importing a PDF in the current versions only reads its text and does not send page images.

If you pick local AI, the app will not switch to a cloud service when the local one is unavailable. If you connected both cloud services and one is not set up, the app can use the other.

**Keys and sign-ins.** They are stored in the macOS Keychain or Windows Credential Manager. Version 0.7.3 and older kept them in the app's own data on your computer, unencrypted; they are moved when you update.

**Canvas links.** Anyone who has your calendar or announcements link can read that feed. From 0.7.4 the links are kept in the Keychain or Credential Manager too, links saved earlier are moved there, and exported files no longer contain them. Add them again after moving to another computer.

## Where your data is

| System | Folder |
|---|---|
| macOS | `~/Library/Application Support/com.classnoteai/` |
| Windows | `%APPDATA%\com.classnoteai\` |

The folder holds the database, recordings, slides and models. Your typed notes, exam marks and AI tutor conversations are **not** in it. They are kept in separate storage that belongs to the app's web view.

To back up your lectures:

1. Open **個人頁 → 資料管理** (Profile → Data) and export the JSON file. It holds courses, captions, typed notes and summaries. The file is not encrypted.
2. Quit the app and copy the folder above for the recordings and PDFs.

Exam marks and AI tutor conversations are in neither, and there is no export for them yet.

Importing the JSON file adds a new copy of each course. It does not merge with the original, and the copy has no recordings.

## Updates

The app checks for a new version when it starts. If you leave it idle, it counts down ten seconds, then downloads the update, verifies its signature, installs it and restarts. Press **稍後再說** (Later) to postpone. It never installs during a recording. Change this under **個人頁 → 關於與更新** (Profile → About and updates).

Coming from v0.7.1 or older? See [upgrading](upgrading.md).

## Known limits

- Only English speech is recognised.
- The desktop app records from a microphone. It does not import audio or video files.
- Filling in a course from a web address works for public pages only, not for pages behind a sign-in or built by JavaScript. The app asks before it reads a new site, refuses addresses inside your own network, stops after 30 seconds or 2 MB per page, and does not use proxy settings.
- In 0.7.3 and older, web addresses do not work at all, and Canvas feeds work only for addresses ending in `instructure.com`.
- Slides that are scanned images have no text to read, so the AI tutor cannot use them.
- Captions fall behind on a heavily loaded computer. If audio was missed, the recording page shows a warning.
- 0.7.4 was tested on macOS, mostly with audio files as input and once, for a short time, with a real microphone. It has not been tried by hand on Windows, with a real school Canvas account, or with a whole class recorded through a microphone.
