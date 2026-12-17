import dotenv from "dotenv";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
dotenv.config({ path: join(__dirname, "..", ".env") });

import app from "./app";
import { logger } from "./lib/logger";

// 🛡️ شبكة أمان أخيرة: أي خطأ غير ملتقط كان يُسقط العملية بصمت. نسجّله الآن
// بوضوح في السجلات بدل موت صامت (خصوصاً أثناء التشغيل المحلي / أي بيئة طويلة).
process.on("unhandledRejection", (reason) => {
  logger.error({ reason: reason instanceof Error ? reason.message : reason }, "unhandledRejection");
});
process.on("uncaughtException", (err) => {
  logger.error({ err: err?.message, stack: err?.stack }, "uncaughtException");
});

const port = Number(process.env.PORT || 8080);

app.listen(port, () => {
  logger.info({ port }, "Golog API server listening");
});
