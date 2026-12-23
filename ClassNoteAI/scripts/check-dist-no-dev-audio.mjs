#!/usr/bin/env node
/**
 * 建置後檢查：正式版成品裡不能有「測試用音檔來源」的任何痕跡。
 *
 * 用法：npm run build && npm run check:dist
 *   （或 node scripts/check-dist-no-dev-audio.mjs [dist 資料夾]）
 *
 * 找到下面任何一個字串就失敗（結束碼 1）。設了 VITE_CNAI_DEV_AUDIO_FILE 的
 * 測試建置本來就會有這些字串，加 --expect-present 可以反過來確認它有被打包。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const MARKERS = [
  'VITE_CNAI_DEV_AUDIO', // 測試音源的環境變數名
  'createBufferSource', // 測試音源排程音訊用的 API，正式程式沒有用到
  '不能含 ..', // 測試音源的路徑檢查訊息
  'devAudioFileSource', // 模組名／日誌前綴
  '__cnai_dev_audio', // 開發伺服器的音檔端點
  '錄音來源是音檔', // 測試音源啟用時的警告
];

const args = process.argv.slice(2);
const expectPresent = args.includes('--expect-present');
const dist = resolve(args.find((a) => !a.startsWith('--')) ?? 'dist');

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

let files;
try {
  files = walk(dist).filter((f) => /\.(js|mjs|css|html|map|json)$/.test(f));
} catch (error) {
  console.error(`[check-dist] 讀不到 ${dist}：${error.message}（先跑 npm run build）`);
  process.exit(2);
}

const hits = [];
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  for (const marker of MARKERS) {
    if (text.includes(marker)) hits.push({ file: file.slice(dist.length + 1), marker });
  }
}

if (expectPresent) {
  if (hits.length === 0) {
    console.error(`[check-dist] 預期測試建置含測試音源，但 ${files.length} 個檔裡都沒有找到。`);
    process.exit(1);
  }
  console.log(`[check-dist] 測試建置：找到測試音源（${hits.length} 處），符合預期。`);
  for (const h of hits) console.log(`  ${h.file}: ${h.marker}`);
  process.exit(0);
}

if (hits.length > 0) {
  console.error(`[check-dist] 失敗：正式版成品裡有測試用音檔來源的痕跡（${hits.length} 處）：`);
  for (const h of hits) console.error(`  ${h.file}: ${h.marker}`);
  console.error('建置時不要設 VITE_CNAI_DEV_AUDIO_FILE；並確認 audioRecorder 仍用 __CNAI_DEV_AUDIO__ 包住動態 import。');
  process.exit(1);
}
console.log(`[check-dist] 通過：檢查了 ${files.length} 個檔，沒有測試用音檔來源的痕跡。`);
