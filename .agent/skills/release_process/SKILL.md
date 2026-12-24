---
name: Release Process
description: How to release a new version of ClassNoteAI. Releases are started by hand; pushing a tag builds nothing.
---

# ClassNoteAI 發布流程

**推標籤不會編譯，也不會發版。** 每一步都由維護者手動啟動，公開之前可以隨時停下。

簽章用的金鑰不在這個倉庫。安裝檔由維護者在另一個保管金鑰的地方，用看過的提交手動編譯和簽章，再上傳到這裡的草稿發行。沒有那邊權限的人，只能做到步驟 2。

## 1. 更新版號和發布說明

版號要一致的地方：

| 檔案 | 位置 |
|---|---|
| `ClassNoteAI/VERSION` | 整個檔 |
| `ClassNoteAI/package.json` | `version` |
| `ClassNoteAI/package-lock.json` | 最上面兩處 `version` |
| `ClassNoteAI/src-tauri/Cargo.toml` | `[package]` 的 `version` |
| `ClassNoteAI/src-tauri/Cargo.lock` | `classnoteai` 套件的 `version` |
| `ClassNoteAI/src-tauri/tauri.conf.json` | `version` |

檢查：

```bash
python3 scripts/check_version_consistency.py --repo-root . source
```

發布說明寫在 `docs/releases/v<版號>.md`，給使用者看，寫這版改了什麼、已知限制和還沒驗證的事。

版號不能重用。公開過的版號有問題時，發下一個版號，不要重建。

## 2. 併進 main

照一般的合併請求流程，必過的檢查全部變綠才併。

## 3. 建標籤

在 `main` 上看過的那個提交建 `v<版號>`，只推這一個標籤：

```bash
git tag v<版號> <提交編號>
git push origin v<版號>
```

這一步不會觸發任何流程。

## 4. 編譯、簽章、上傳草稿

維護者用同一個標籤和提交編號，分別手動啟動 macOS 和 Windows 的簽章編譯。兩邊都成功後，把安裝檔、更新包和三份平台清單上傳成**草稿**發行：

**測試版**（版號帶 `-alpha` 或 `-beta`）：

```bash
gh release create v<版號> -R otoya-labs/ClassNoteAI --verify-tag --draft --prerelease \
  --title v<版號> --notes-file docs/releases/v<版號>.md <檔案…>
```

**正式版**：

```bash
gh release create v<版號> -R otoya-labs/ClassNoteAI --verify-tag --draft \
  --title v<版號> --notes-file docs/releases/v<版號>.md <檔案…>
```

兩條只差 `--prerelease`。測試版少了它，會推給所有正式版使用者。

這個倉庫的 `release-macos.yml` 和 `release-windows.yml` 只能手動啟動，而且這裡沒有簽章金鑰，不要用它們發版。

公開之前，先照 `ClassNoteAI/docs/sop/release-smoke-test.md` 試裝草稿裡的安裝檔。

## 5. 驗證簽章並公開

```bash
gh workflow run merge-update-manifest.yml -R otoya-labs/ClassNoteAI -f tag=v<版號>
```

它會先檢查版號和「測試版」標記是否一致，不一致就停下，並印出修正指令。接著重驗每個更新包的簽章、合成 `latest.json`、把草稿改成公開，並推一條 `updater-manifest/v<版號>` 分支。**跑完就公開了，這一步不能收回。**

## 6. 更新測試頻道

流程不一定能自己開合併請求。沒有的話手動開：

```bash
gh pr create -R otoya-labs/ClassNoteAI --head updater-manifest/v<版號> --base main \
  --title "chore(updater): publish manifest for v<版號>" --body ''
```

檢查變綠後併進 main。在那之前，alpha 和 beta 頻道收不到新版，流程的最後一項檢查也會失敗；併完再重跑那一項。正式頻道讀的是發行附件，不受影響。

## 7. 發布後驗證

照 `ClassNoteAI/docs/sop/update-verification.md`。
