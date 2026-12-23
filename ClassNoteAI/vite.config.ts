import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { createReadStream, statSync } from "node:fs";
import type { Plugin } from "vite";

// 開發用：把 VITE_CNAI_DEV_AUDIO_FILE 指到的音檔掛在 /__cnai_dev_audio，
// 給 src/dev/audioFileSource.ts 當「假麥克風」的來源。apply: 'serve'
// → 只存在於 vite dev server，`vite build` 不會帶到。
function devAudioFileSource(): Plugin {
  return {
    name: "cnai-dev-audio-file-source",
    apply: "serve",
    configureServer(server) {
      // 前端回報事件（已安裝、開了幾條假串流、錯誤），印在 vite 的輸出。
      server.middlewares.use("/__cnai_dev_audio_log", (req, res) => {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          console.log(`[cnai-dev-audio] ${new Date().toISOString()} ${body.slice(0, 500)}`);
          res.statusCode = 204;
          res.end();
        });
      });
      server.middlewares.use("/__cnai_dev_audio", (_req, res) => {
        const file: string | undefined = process.env.VITE_CNAI_DEV_AUDIO_FILE;
        if (!file) {
          res.statusCode = 404;
          res.end("VITE_CNAI_DEV_AUDIO_FILE is not set");
          return;
        }
        try {
          const size = statSync(file).size;
          res.setHeader("Content-Type", "application/octet-stream");
          res.setHeader("Content-Length", String(size));
          res.setHeader("Cache-Control", "no-store");
          createReadStream(file).pipe(res);
        } catch (error) {
          res.statusCode = 404;
          res.end(`cannot read ${file}: ${String(error)}`);
        }
      });
    },
  };
}

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// Wrapper scripts (e.g. `npm run dev:ephemeral`) inject a chosen free
// port via VITE_DEV_PORT / VITE_HMR_PORT。沒設 = fallback 到歷史的
// 1420/1421 (單機 solo 開發者習慣)。
// @ts-expect-error process is a nodejs global
const devPort = Number.parseInt(process.env.VITE_DEV_PORT ?? '1420', 10);
// @ts-expect-error process is a nodejs global
const hmrPort = Number.parseInt(process.env.VITE_HMR_PORT ?? '1421', 10);

// https://vitejs.dev/config/
export default defineConfig(async ({ mode }) => ({
  plugins: [react(), devAudioFileSource()],

  // 測試用音檔來源（src/services/devAudioFileSource.ts）只在建置時設了
  // VITE_CNAI_DEV_AUDIO_FILE 才打包；沒設就是 false，相關程式整段不進成品。
  define: {
    // @ts-expect-error process is a nodejs global
    __CNAI_DEV_AUDIO__: JSON.stringify(Boolean(process.env.VITE_CNAI_DEV_AUDIO_FILE)),
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: devPort,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: hmrPort,
        }
      : undefined,
    watch: {
      // 3. tell vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
  // 啟用詳細日誌
  logLevel: 'info',
  build: {
    // W20: production 不外漏 source code (PHASE-7-PLAN §9.2)
    sourcemap: mode === 'production' ? false : true,
    // N1: production minify on (esbuild — vite 內建，不需額外 dep)。
    // NOTE: terser 比 esbuild 小 ~5-10% 但需加 devDependency，
    //       待 user approve 加 `terser` dep 後再切換為 'terser'。
    minify: mode === 'production' ? 'esbuild' : false,
  },
}));
