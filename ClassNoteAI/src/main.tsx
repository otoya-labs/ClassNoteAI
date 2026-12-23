import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { AuthProvider } from "./contexts/AuthContext";
import App from "./App";
import { installConsoleRedaction } from "./services/loggerService";
import { initKeyStore } from "./services/llm/keyStore";
import "./styles/tokens.css";  // v0.7.0 H18 design tokens (CSS vars)
import "./index.css";          // Tailwind + 舊 reset
import "./styles/global.css";  // v0.7.0 H18 base 用 vars 覆寫 body/scrollbar

// Phase 7 W19: always wrap console.* through redact, dev included
// (avoid leaking API keys in screen recordings / pair programming).
installConsoleRedaction();

// API keys / OAuth tokens live in the OS credential store. Loading them
// (and migrating legacy plaintext entries) runs in the background: the
// first paint must never wait on the keychain — a locked keychain makes
// macOS show a password prompt and the call blocks until it is answered.
void initKeyStore();

function render() {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <BrowserRouter>
        <AuthProvider>
          <App />
        </AuthProvider>
      </BrowserRouter>
    </React.StrictMode>,
  );
}

// 開發用：VITE_CNAI_DEV_AUDIO_FILE 有設時，錄音來源改成音檔（不開實體
// 麥克風）。只在 vite dev 生效；正式版建置時這段和 ./dev/audioFileSource
// 整個被移除。先裝好再 render，確保沒有任何元件搶先碰到真的麥克風。
const devAudioFile = import.meta.env.DEV
  ? (import.meta.env.VITE_CNAI_DEV_AUDIO_FILE as string | undefined)
  : undefined;

if (import.meta.env.DEV && devAudioFile) {
  import("./dev/audioFileSource")
    .then((m) =>
      m.installDevAudioFileSource(
        devAudioFile,
        import.meta.env.VITE_CNAI_DEV_AUDIO_LOOP !== "0",
      ),
    )
    .catch((error) => console.error("[DevAudioFileSource] 安裝失敗:", error))
    .finally(render);
} else {
  render();
}
