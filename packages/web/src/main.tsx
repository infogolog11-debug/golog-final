import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
import { applyFontScale, getFontScale } from "./lib/font-scale";
import { applyTheme, getTheme } from "./lib/theme";

applyFontScale(getFontScale());
applyTheme(getTheme());

// تسجيل Service Worker (في الإنتاج فقط) — يمنح التطبيق صفة "قابل للتثبيت"
// على الشاشة الرئيسية. لا يخزّن شيئاً ولا يتدخل بالطلبات، فهو آمن تماماً.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      /* فشل التسجيل لا يؤثر على عمل التطبيق إطلاقاً */
    });
  });
}

createRoot(document.getElementById("root")!).render(<App />);
