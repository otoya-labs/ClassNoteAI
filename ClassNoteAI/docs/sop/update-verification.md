# 自動更新：怎麼運作、發版前後怎麼驗

適用 v0.7.2 以後。指令裡的 `0.7.3`、`0.7.4` 換成實際的舊版、新版。

## 1. 更新怎麼運作

**發版（每一步都由維護者手動啟動，推標籤不會編譯也不會發版）**

1. 維護者用看過的標籤和提交，在保管簽章金鑰的地方手動編譯 macOS 和 Windows 版，再把安裝檔和「各平台一小段清單」（`latest-macos-aarch64.json`、`latest-windows-x86_64.json`、`latest-windows-x86_64-cuda.json`）上傳到這個倉庫的**草稿**發行。
2. 更新包用 Tauri 的 ed25519 金鑰簽名，私鑰不在這個倉庫；公鑰寫在 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`。Mac 版另外做 Apple 簽章和公證。
3. 維護者手動啟動 `merge-update-manifest.yml`。它把三小段合成一份 `latest.json`，重新驗一次每個更新包的簽名，上傳到發行、把草稿改成公開，並推一條更新 `docs/updater/{alpha,beta,stable}/latest.json` 的分支（GitHub Pages，給 alpha／beta 通道用）。這條分支要併進 `main`，測試通道才收得到新版。
4. 正式版公開後，會自動跑 `updater-smoke.yml`（Windows CPU、CUDA）和 `updater-smoke-macos.yml`：在乾淨機器裝上一版，看它自己更新到新版。測試版不會自動跑，要手動啟動。

完整步驟在 `.agent/skills/release_process/SKILL.md`。

**App 端**

1. 啟動 3 秒後查清單。正式通道查 `https://github.com/otoya-labs/ClassNoteAI/releases/latest/download/latest.json`；alpha／beta 查 `https://otoya-labs.github.io/ClassNoteAI/updater/<通道>/latest.json`。
2. 清單版本比自己新就跳提示。使用者沒碰鍵盤滑鼠、沒在錄音時倒數 10 秒自動安裝；碰過就改成等使用者按「下載並安裝」。
3. 下載時顯示百分比，下載完用內建公鑰驗簽，驗不過就停、保留原版。
4. Mac 直接換掉 `.app` 後重開；Windows 執行 NSIS 安裝程式（被動模式）後重開。

## 2. 新版發布後的驗收

### 自動（GitHub 乾淨機器，會留下紀錄連結和截圖）

正式版發布後會自己跑。要重跑時手動啟動：

```bash
gh workflow run updater-smoke.yml       -R otoya-labs/ClassNoteAI -f baseline=0.7.3 -f target=0.7.4 -f variant=both -f mode=both
gh workflow run updater-smoke-macos.yml -R otoya-labs/ClassNoteAI -f baseline=0.7.3 -f target=0.7.4
gh run list -R otoya-labs/ClassNoteAI --workflow updater-smoke.yml --limit 3
```

**測試版（`-alpha.N`、`-beta.N`）不會自己跑，公開而且測試頻道的清單併進 `main` 之後手動啟動：**

```bash
# 從上一個測試版更新
gh workflow run updater-smoke.yml       -R otoya-labs/ClassNoteAI -f channel=alpha -f baseline=0.7.4-alpha.2 -f target=0.7.4-alpha.4 -f variant=both -f mode=upgrade
gh workflow run updater-smoke-macos.yml -R otoya-labs/ClassNoteAI -f channel=alpha -f baseline=0.7.4-alpha.2 -f target=0.7.4-alpha.4
# 全新安裝（只有 Windows）
gh workflow run updater-smoke.yml       -R otoya-labs/ClassNoteAI -f target=0.7.4-alpha.4 -f mode=fresh
```

加了 `channel=alpha` 或 `beta`，會先在舊版登入、建一門課、切到那個頻道，再看它自己更新；重開後檢查登入、課程、頻道和設定完成紀錄（`setup_complete.json`）都還在。0.7.2、0.7.3 不能用自動化選選單，課程和頻道會直接寫進測試用的資料庫。

**綠燈只保證這四樣：登入、一門課、更新頻道、設定完成紀錄。** 測試資料裡沒有課堂，所以不保證錄音、字幕和筆記還在；這些要另外手動看。不填 `channel` 時不檢查資料，只看更新有沒有裝好、重開後有沒有繼續開著。

- `mode=upgrade`：裝 0.7.3 → 看它自己變成 0.7.4。`mode=fresh`：乾淨機器直接裝 0.7.4、開起來。`both` 兩段都跑。
- 算過：每個工作都是綠的，執行頁的摘要有一行 `... to stable 0.7.4 ... responsive restart` 或 `fresh install of 0.7.4 ...`。
- 截圖：執行頁下方的 `updater-smoke-screenshots-*` 附件。

### 手動，Mac

```bash
# 裝舊版到測試位置，不碰 /Applications
hdiutil attach -nobrowse -readonly ClassNoteAI_0.7.3_aarch64.dmg
ditto /Volumes/ClassNoteAI/ClassNoteAI.app ~/Applications/cnai-test/ClassNoteAI.app
# 用獨立資料夾啟動，不碰平常的資料
HOME=/tmp/cnai-verify ~/Applications/cnai-test/ClassNoteAI.app/Contents/MacOS/classnoteai
```

不要碰鍵盤滑鼠，約 20 秒內它會自己重開。算成功：

- `/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' ~/Applications/cnai-test/ClassNoteAI.app/Contents/Info.plist` 印出新版號。
- `codesign --verify --deep --strict ~/Applications/cnai-test/ClassNoteAI.app` 沒有輸出。
- 重開後的程序 12 秒後還活著。

同一台 Mac 上若已開著另一份 ClassNoteAI，第二份會安靜結束；先關掉那一份。

### 手動，Windows

只在**沒有裝過 ClassNoteAI** 的 Windows 帳號做：安裝程式照登錄檔找安裝位置，無法和既有安裝並存。

1. 執行 `ClassNoteAI_0.7.3_x64-setup.exe`（或 `-cuda`）。
2. 開啟 App，不要碰，等它倒數、下載、安裝、重開。
3. 算成功：`%LOCALAPPDATA%\ClassNoteAI\classnoteai.exe` 按右鍵 → 內容 → 詳細資料，產品版本是新版號；App 視窗有回應。
4. 出錯時看 `%LOCALAPPDATA%\com.classnoteai\logs\classnoteai.log` 最後幾行。

### 出錯怎麼退

- **使用者端**：更新失敗時原版不會被動到，可繼續用。要退回舊版就重裝舊版安裝檔。資料庫升級只會往前，退版前先備份資料夾（Mac `~/Library/Application Support/com.classnoteai`，Windows `%APPDATA%\com.classnoteai`）。
- **發行端**：更新只會往更新的版號走，不能叫已升級的人自動降版。發現新版有問題：先把那個發行改成 prerelease（`releases/latest` 就會指回上一版，還沒升級的人不會再收到），再發一個版號更高的修正版。

## 3. 不發正式版先預演

### 方法一：本機預演（不碰 GitHub，已實測）

用一把一次性的測試金鑰和本機清單伺服器，建兩個只認本機位址的版本。

```bash
cd ClassNoteAI
npx tauri signer generate -w /tmp/rehearsal.key --ci -p "rehearsal-only"   # 測試金鑰，要設密碼（空密碼簽名會失敗）
PUB=$(cat /tmp/rehearsal.key.pub)
for v in old:0.7.3 new:0.7.4; do
  echo "{\"version\":\"${v#*:}\",\"identifier\":\"com.classnoteai.rehearsal\",\"plugins\":{\"updater\":{\"pubkey\":\"$PUB\",\"endpoints\":[\"http://127.0.0.1:18473/latest.json\"],\"dangerousInsecureTransportProtocol\":true}}}" > /tmp/rehearsal-${v%:*}.json
done
export TAURI_SIGNING_PRIVATE_KEY="$(cat /tmp/rehearsal.key)" TAURI_SIGNING_PRIVATE_KEY_PASSWORD="rehearsal-only"
npx tauri build --target aarch64-apple-darwin --bundles app --config /tmp/rehearsal-old.json   # 建完把 .app 複製走
npx tauri build --target aarch64-apple-darwin --bundles app --config /tmp/rehearsal-new.json   # 建完留下 .app.tar.gz 和 .sig
node ../scripts/updater-smoke/rehearsal-server.mjs --version 0.7.4 --platform darwin-aarch64 \
  --artifact <新版的 ClassNoteAI.app.tar.gz> --kbps 16000        # --kbps 限速，方便看進度
HOME=/tmp/cnai-rehearsal <舊版 .app>/Contents/MacOS/classnoteai
```

獨立的 `identifier` 讓預演版和正式版、開發版互不干擾。這兩個建置只認測試金鑰，不能拿去發。

### 方法二：alpha 通道（走完整條發版流程，正式通道使用者收不到）

照發版步驟發一個測試版（例如 `v0.7.4-alpha.1`），發行標成 prerelease，`releases/latest` 不變。之後：

- 全新安裝：`gh workflow run updater-smoke.yml -f baseline=0.7.3 -f target=0.7.4-alpha.1 -f mode=fresh`
- 更新：照第 2 節「測試版」那一段。

