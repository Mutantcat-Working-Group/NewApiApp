// NewApiApp desktop — 由异猫工作群（mutantcat.org）发行
// GitHub: https://github.com/Mutantcat-Working-Group
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { migrateLegacyAccountStore } from "./api";
import "./App.css";

async function bootstrap() {
  // Both the main and floating WebViews use this entry point. Finish the
  // non-destructive migration before React can read legacy plaintext tokens.
  const migrated = await migrateLegacyAccountStore();
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App secureStorageWarning={!migrated} />
    </React.StrictMode>,
  );
}

void bootstrap();
