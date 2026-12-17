process.env.NODE_ENV = process.env.NODE_ENV || "production";

if (!process.env.VERCEL) {
  try {
    const fs = require("fs");
    const path = require("path");
    const dotenv = require("dotenv");
    const envPath = path.resolve(__dirname, "..", "packages", "api-server", ".env");
    if (fs.existsSync(envPath)) dotenv.config({ path: envPath });
  } catch (e) {}
}

let cachedApp: any = null;
function getExpressApp() {
  if (cachedApp) return cachedApp;
  const path = require("path");
  const bundlePath = path.resolve(__dirname, "..", "_api_bundle", "app.bundle.js");
  const mod = require(bundlePath);
  cachedApp = mod.default || mod;
  return cachedApp;
}

function ensureApiPrefix(req: any) {
  const prefix = "/api";
  if (!req.url.startsWith(prefix + "/") && req.url !== prefix) {
    req.url = prefix + (req.url.startsWith("/") ? req.url : "/" + req.url);
  }
  if (req.originalUrl && !req.originalUrl.startsWith(prefix + "/") && req.originalUrl !== prefix) {
    req.originalUrl = prefix + (req.originalUrl.startsWith("/") ? req.originalUrl : "/" + req.originalUrl);
  }
}

export default async function handler(req: any, res: any) {
  try {
    ensureApiPrefix(req);
    const app = getExpressApp();
    if (!app || typeof app !== "function") {
      return res.status(500).json({ error: "API failed to boot", appType: typeof app });
    }
    return new Promise<void>((resolve) => {
      app(req, res, (err?: any) => {
        if (err) {
          console.error("[vercel:api] Express error:", err);
          if (!res.headersSent) {
            // لا نُعيد تفاصيل الخطأ الخام للعميل في الإنتاج (تُسجَّل في الخادم فقط).
            res.status(500).json({ error: "Internal server error" });
          }
        }
        resolve();
      });
    });
  } catch (e: any) {
    console.error("[vercel:api] handler crashed:", e);
    return res.status(500).json({ error: "API crashed" });
  }
}
