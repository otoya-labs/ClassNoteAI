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

render();
