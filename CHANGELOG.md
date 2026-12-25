# Changelog · 變更紀錄

Changes that are on `main` but not in a release yet. Released versions are described on the [releases page](https://github.com/otoya-labs/ClassNoteAI/releases) and in [`docs/releases`](docs/releases).

這裡只列已經在 `main`、還沒發版的改變。已發布的版本請看[發行頁](https://github.com/otoya-labs/ClassNoteAI/releases)和 [`docs/releases`](docs/releases)。

## Unreleased · 還沒發版

### Fixed

- **Settings:** a setting changed before the stored settings had loaded, such as the update channel, is no longer dropped without a message. If the settings cannot be read, the page says so, stays locked and offers to read them again ([#14](https://github.com/otoya-labs/ClassNoteAI/issues/14), [#22](https://github.com/otoya-labs/ClassNoteAI/pull/22)).
- **Recording:** after a pause of less than about 1.3 seconds, the sound no longer plays 5% too fast for a while, and the pause itself is no longer recorded. Measured on macOS, not with a physical microphone and not on Windows ([#23](https://github.com/otoya-labs/ClassNoteAI/pull/23)).
- **Courses:** answering "no" to the question about the announcements site no longer keeps the other changes to the course from being saved ([#24](https://github.com/otoya-labs/ClassNoteAI/pull/24)).
- **Local AI:** it stays set up when the Keychain or Credential Manager cannot be used. Its address and model name are no longer kept there. After going back to 0.7.4, changes made to the local AI there are not taken over by a later update ([#25](https://github.com/otoya-labs/ClassNoteAI/pull/25)).
- **Captions:** a recording without any captions now always offers **補上字幕** (Add captions), also when it is shorter than 60 seconds ([#26](https://github.com/otoya-labs/ClassNoteAI/pull/26)).

### 修正

- **設定：** 設定還沒載入完就改，例如更新通道，不會再被悄悄忽略。讀不到設定時，頁面會說明、暫時不能修改，並可以重新讀取（[#14](https://github.com/otoya-labs/ClassNoteAI/issues/14)、[#22](https://github.com/otoya-labs/ClassNoteAI/pull/22)）。
- **錄音：** 暫停不到約 1.3 秒就續錄，之後的聲音不會再快 5%，暫停的那一小段也不會錄進去。在 macOS 上量過，沒有用實體麥克風，也沒有在 Windows 上測（[#23](https://github.com/otoya-labs/ClassNoteAI/pull/23)）。
- **課程：** 編輯課程時不允許連到公告網站，其他修改照樣會儲存（[#24](https://github.com/otoya-labs/ClassNoteAI/pull/24)）。
- **本機 AI：** 鑰匙圈或認證管理員不能用時，本機 AI 仍維持已設定。它的網址和模型名稱不再存在那裡。退回 0.7.4 後在那裡改的本機 AI 設定，之後再更新不會帶過來（[#25](https://github.com/otoya-labs/ClassNoteAI/pull/25)）。
- **字幕：** 完全沒有字幕的錄音，不到 60 秒也會出現「補上字幕」（[#26](https://github.com/otoya-labs/ClassNoteAI/pull/26)）。
