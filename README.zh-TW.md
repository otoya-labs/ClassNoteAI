<div align="center">

[English](README.md) | **繁體中文**

# ClassNote AI

**母語不是英文，也能跟上英文授課：上課時看即時字幕和翻譯，下課後可以重播錄音，也可以直接提問。**

[![下載 macOS 版](https://img.shields.io/badge/下載-macOS_(Apple_晶片)-0067C0?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/otoya-labs/ClassNoteAI/releases/latest)
[![下載 Windows 版](https://img.shields.io/badge/下載-Windows_(x64)-0067C0?style=for-the-badge)](https://github.com/otoya-labs/ClassNoteAI/releases/latest)

[![正式版](https://img.shields.io/github/v/release/otoya-labs/ClassNoteAI?label=%E6%AD%A3%E5%BC%8F%E7%89%88)](https://github.com/otoya-labs/ClassNoteAI/releases/latest)

<img src="docs/images/live-captions.gif" width="900" alt="錄課中：英文字幕逐字出現，每句後面接著中文翻譯">

</div>

ClassNote AI 是桌面 App。它把課錄下來，在你的電腦上轉成文字，資料都存在自己的硬碟。App 免費下載。要不要接 AI 服務由你決定，雲端服務可能從你自己的帳號收費。

App 介面目前只有繁體中文，語音辨識只支援英文。

## 主要功能

### 老師邊講，字幕邊出現

上課時會一句一句出現英文字幕，下面接著翻譯。辨識和翻譯都在你的電腦上跑。可以翻成繁體中文、簡體中文、日文或韓文。你可以在浮動視窗寫筆記，聽到像是會考的地方就標起來。

<img src="docs/images/live-captions.png" width="820" alt="錄音頁：英文字幕和中文翻譯，旁邊是浮動筆記視窗">

### 複習時不用整堂重聽

播放錄音時，逐字稿會跟著走。可以只看英文、只看翻譯或兩種對照，也能在同一頁打開這堂課的 PDF 投影片。課堂可以匯出成 SRT 或 Markdown。

接上 AI 服務後，每堂課還會有章節、摘要和練習題。翻譯語言選中文時，這些內容會用中文寫；選其他語言時會用英文。

<img src="docs/images/review.png" width="820" alt="課堂複習頁：左邊是章節，中間是中英對照逐字稿，右邊是 AI 摘要">

### 直接問這堂課

用你習慣的語言發問。回答會列出依據的逐字稿段落或投影片頁碼，方便你核對。

<img src="docs/images/ai-tutor.png" width="820" alt="AI 助教用中文回答問題，並附上引用的逐字稿段落">

### 整學期的課放在一起

貼上課綱、上傳 PDF，或給一個公開課程網頁的網址，AI 服務會填好上課時間和每週主題，你再修改。連接 Canvas 行事曆後可以帶入作業期限。0.7.4-alpha.2 和更早的版本還不能用網址，Canvas 也只支援結尾是 `instructure.com` 的網址。

<img src="docs/images/course.png" width="820" alt="課程頁：從課綱整理出的評分比例和十週主題">

<sub>圖片是 0.7.4-alpha.2，課程是虛構的，聲音是合成語音。動圖是實際速度。</sub>

## 下載與第一次使用

從[最新正式版](https://github.com/otoya-labs/ClassNoteAI/releases/latest)下載安裝檔。

| 你的電腦 | 檔名結尾 |
|---|---|
| Apple 晶片的 Mac | `aarch64.dmg` |
| Windows 64 位元 | `x64-setup.exe` |
| Windows，有 NVIDIA 顯示卡，想讓翻譯更快 | `x64-cuda-setup.exe` |

Intel Mac 和 Linux 沒有安裝檔。

1. 打開 App，輸入用戶名，照著設定走。過程會下載英文語音模型（約 850 MB）。
2. 要看翻譯字幕，到**個人頁 → 翻譯**下載翻譯模型（約 2.5 GB）。
3. 要用摘要和問答，到**個人頁 → AI 服務**，選自己電腦上的模型服務、[GitHub Models](https://docs.github.com/en/github-models)（GitHub 提供的雲端 AI 模型）或 ChatGPT 訂閱。
4. 新增課程和課堂，按**開始錄音**。正式上課前先錄一小段試試。

每一步的說明在[使用說明](docs/user-guide.zh-TW.md)。如果你用的是 v0.7.1 或更早的版本，請先看[舊版升級](docs/upgrading.zh-TW.md)。

一次短測試的結果，全程開著本機翻譯：

| | 結果 |
|---|---|
| 下載的模型 | 約 3.4 GB（語音 850 MB、翻譯 2.5 GB） |
| 錄音 105 秒期間的記憶體 | 約 5 GB |
| 一句講完到英文字幕出現 | 通常約 1 秒，這次測試最慢約 2.5 秒 |
| 一句講完到翻譯出現 | 通常約 2 秒，這次測試最慢約 4 秒 |

<sub>測試版 0.7.4-alpha.2，從原始碼建置；Mac Studio（M3 Ultra、256 GB 記憶體）、macOS 27.2。同一段 105 秒的合成英文語音，共 25 句，錄了兩次。課越長，用的記憶體越多；電腦很忙時，字幕會落後更久。正式版 0.7.3 沒有量過，它少了一項減緩記憶體增加的修正。比較慢的電腦也沒有量過。</sub>

## 隱私

沒有帳號伺服器，也不追蹤使用情形。錄音、逐字稿、筆記和搜尋索引都留在你的電腦上。

| 會離開電腦的資料 | 什麼時候 |
|---|---|
| 逐字稿、筆記、投影片文字、課綱，還有你問的問題 | 接了雲端 AI 服務時。接了之後，每次錄完會自動產生摘要；新增課程時附的課綱也會立刻送去整理。 |
| 字幕文字 | 把翻譯改成 Google，或改用另一台電腦上的翻譯服務時。 |
| 你的網路位址，和瀏覽一般網站相同 | App 下載模型（Hugging Face）、檢查更新（GitHub）、載入字型（Google Fonts）時，以及你連接 Canvas、或要它讀課程網頁時。 |

錄音檔不會上傳。選了本機 AI 服務之後，App 不會改用雲端服務。[細節和設定](docs/user-guide.zh-TW.md#隱私設定)

## 從原始碼執行

需要 Node.js 20 以上、Rust 穩定版，以及 Xcode Command Line Tools 或含 C++ 的 Visual Studio。

```bash
git clone https://github.com/otoya-labs/ClassNoteAI.git
cd ClassNoteAI/ClassNoteAI
npm ci
bash src-tauri/scripts/fetch-onnxruntime.sh   # 語音辨識要用；少了它，App 打得開但沒有字幕
npm run tauri:dev
```

第一次編譯要好幾分鐘。要在本機翻譯，`PATH` 裡還要有 `llama-server`；Mac 可以用 `brew install llama.cpp` 安裝。

Windows、[測試](CONTRIBUTING.md#tests)和發行版建置請看 [CONTRIBUTING.md](CONTRIBUTING.md)（英文）。

## 運作方式

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture.zh-TW-dark.svg">
  <img src="docs/images/architecture.zh-TW.svg" width="640" alt="架構圖：麥克風的聲音進到 React 介面，介面交給 Rust 核心處理；核心在你的電腦上執行語音辨識、翻譯和搜尋，並把資料存進 SQLite。AI 服務是選用的。">
</picture>

[架構說明](docs/ARCHITECTURE.md)（英文）用一堂課的流程介紹程式。

## 文件

- [使用說明](docs/user-guide.zh-TW.md)
- [舊版升級](docs/upgrading.zh-TW.md)
- [所有文件](docs/README.md)
- [版本說明](https://github.com/otoya-labs/ClassNoteAI/releases)

遇到問題或有想法，歡迎[開 issue](https://github.com/otoya-labs/ClassNoteAI/issues)。

## 授權

MIT 授權，寫在 [CONTRIBUTING.md](CONTRIBUTING.md#license)。
