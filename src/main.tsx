import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/global.css";
import { applyAppearanceToDocument, loadAppearanceSettings } from "./theme";
import App from "./App";

// 首屏渲染前立即应用已持久化的外观主题，避免闪屏
applyAppearanceToDocument(loadAppearanceSettings());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
