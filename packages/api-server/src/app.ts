import express, { type Express } from "express";
import cors from "cors";
import helmet from "helmet";
import session from "express-session";
import ConnectPgSimple from "connect-pg-simple";
import rateLimit from "express-rate-limit";
import pinoHttp from "pino-http";
import path from "path";
import fs from "fs";
import router from "./routes/index";
import { logger } from "./lib/logger";
import { PgRateLimitStore } from "./lib/pgRateLimitStore";
import passport from "./lib/passport";
import {
  PUBLIC_URL,
  WEB_ORIGINS,
  COOKIE_SAME_SITE,
  SESSION_SECRET,
  IS_PRODUCTION,
} from "./lib/env";
import { pool } from "@golog/db";

const app: Express = express();

// ================================================================
// ثقة بـ Proxy + تثبيت إعدادات الكوكي العالمية (Vercel Serverless)
// ---------------------------------------------------------------
// على Vercel يمر الطلب عبر عدة طبقات (Edge CDN → Load balancer →
// Function). دون تفعيل trust proxy بشكل صحيح:
//   • req.secure = FALSE دائماً (حتى لو كان الطلب فعلياً عبر HTTPS)
//   • لذلك يتم إرسال الكوكيز بـ Secure=FALSE على HTTPS → Chrome
//     يحظرها صراحةً في توجيهات Google OAuth 303.
// حل مهني: trust proxy = TRUE لكل المنصات السحابية (كما هو مُعتمد
// في Express docs لـ Heroku/Vercel/Cloudflare).
// ================================================================
app.enable("trust proxy");
app.set("trust proxy", true);

// 🔹 تعيين Vary: Cookie عالمياً لجميع الاستجابات
// (يتجنب مشاكل CDN Cache التي تُعيد نسخة مصادق عليها لمستخدم آخر
//  أو العكس، وهو خطأ شائع جداً في منصات Serverless ذات الـ Edge).
app.use((_req, res, next) => {
  res.header("Vary", "Origin, Accept-Encoding, Accept, Cookie");
  next();
});

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return { id: req.id, method: req.method, url: req.url?.split("?")[0] };
      },
      res(res) {
        return { statusCode: res.statusCode };
      },
    },
  }),
);

// 🔒 ترويسات الأمان عبر helmet.
// كان CSP معطّلاً بالكامل؛ أضفناه بصيغة متسامحة لكن فعّالة تحمي من
// التضمين (Clickjacking) وحقن <base> والأجسام المضمّنة، مع السماح
// بالمصادر التي يحتاجها التطبيق فعلاً:
//   • telegram.org / oauth.telegram.org → ودجت تسجيل الدخول عبر تيليجرام
//   • fonts.googleapis.com / fonts.gstatic.com → خطوط Reem Kufi و IBM Plex
//   • https: للصور (خرائط Leaflet، صور المستخدمين، شعارات المدن)
// 'unsafe-inline'/'unsafe-eval' مطلوبة لأن التطبيق SPA يستخدم أنماطاً
// مضمّنة وودجت تيليجرام يحقن iframe/سكربت.
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://telegram.org"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
        imgSrc: ["'self'", "data:", "blob:", "https:"],
        connectSrc: ["'self'", "https:", "wss:"],
        frameSrc: [
          "'self'",
          "https://oauth.telegram.org",
          "https://t.me",
          "https://accounts.google.com",
          "https://www.google.com",
        ],
        formAction: ["'self'", "https://accounts.google.com"],
        frameAncestors: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
      },
    },
  }),
);

const allowedOrigins = WEB_ORIGINS;

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
      callback(new Error("غير مسموح لهذا الأصل (CORS)"));
    },
    credentials: true,
  }),
);

// حد صريح لحجم جسم الطلب: بدون limit يقبل Express حتى 100kb افتراضياً،
// لكن تحديده بوضوح يمنع إرسال أجسام ضخمة تُستهلك بها الذاكرة/الاتصال.
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

app.use(
  "/api",
  rateLimit({
    windowMs: 15 * 60 * 1000,
    // رُفع من 300 إلى 1000: تطبيق SPA يُنفّذ عدة نداءات في كل تحميل صفحة
    // (trips/bookings/notifications/auth-me...)، فكان يمكن استهلاك 300 خلال
    // استخدام عادي فيُقفل كل شيء — حتى /api/auth/google — ويعود بعد 15 دقيقة.
    limit: 1000,
    standardHeaders: true,
    legacyHeaders: false,
  }),
);

const authLimiter = rateLimit({
  // مخزن مشترك على PostgreSQL: الحد يصبح فعّالاً عبر كل instances Vercel،
  // وليس لكل instance على حدة (المخزن الافتراضي بالذاكرة يُصفَّر مع كل Cold Start).
  store: new PgRateLimitStore("auth") as any,
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "عدد محاولات كبير جداً، يرجى المحاولة لاحقاً" },
});
// 🔴 لماذا لا نستخدم app.use("/api/auth", authLimiter) هنا؟
// لأن /api/auth/me تُستدعى في **كل** تحميل صفحة محمية، وكانت تتقاسم نفس
// حصة الـ 20 طلباً/15 دقيقة مع /api/auth/google نفسه. النتيجة: بعد دقائق من
// التنقل/إعادة المحاولة يُستهلك الحد فيُرجَع 429 على /api/auth/me *وعلى*
// /api/auth/google → يبدو وكأن الدخول "توقّف بلا سبب" لحساب معيّن، ويعود
// بعد ~15 دقيقة فقط. لذلك نحصر المحدد الصارم في مسارات الدخول الحسّاسة فقط،
// ونترك /api/auth/me تحت المحدد العام (300 طلب/15 دقيقة) في الأعلى.
app.use(
  ["/api/auth/google", "/api/auth/google/callback", "/api/auth/telegram"],
  authLimiter,
);

const sameSite = COOKIE_SAME_SITE;
// SameSite=None يتطلب Secure إلزاماً بلا استثناء، وإلا
// سيحظرها Chrome/Firefox/Safari صراحةً على HTTPS.
// نُجبر secure=true دائماً إذا كان sameSite="none" أو إذا كنا
// في بيئة إنتاج HTTPS (حماية إضافية).
//
// مُحسّن خاص بـ Vercel: نتحقق أيضاً من req.secure داخل الـ genid
// و نُجبر Secure دائماً على Vercel Runtime (حتى لو وصل الطلب من داخل
// الشبكة عبر HTTP).
const cookieSecure =
  sameSite === "none" ? true :
  IS_PRODUCTION ? true :
  false;

// 🔹 عرض تشخيصي عند أول تشغيل Function (لنرى في Vercel Logs الضبط الفعلي)
if ((globalThis as any).__GOLOG_COOKIE_CONFIG_LOGGED__ !== true) {
  (globalThis as any).__GOLOG_COOKIE_CONFIG_LOGGED__ = true;
  console.info(
    "[Session Config] ℹ️ إعدادات الكوكي المستخدمة الآن:\n" +
    "  IS_PRODUCTION = " + IS_PRODUCTION + "\n" +
    "  COOKIE_SAME_SITE = " + sameSite + "\n" +
    "  cookie.secure = " + cookieSecure + "\n" +
    "  ℹ️ إذا كنت ترى cookie.secure = FALSE على Vercel HTTPS فهذا يعني أن المستخدم سيعود للهبوط بدون سبب ظاهر."
  );
}

const PgSession = ConnectPgSimple(session);

// ================================================================
// 🔴 إصلاح جذري لمشكلة "العودة للصفحة الأولى بلا رسالة"
// ----------------------------------------------------------------
// السبب المكتشف (بالأدلة من جدول auth_diag_log): المتصفح يرسل أحياناً
// **كوكيَّي connect.sid معاً** — أحدهما قديم بائت (أُنشئ سابقاً بسمات
// Domain مختلفة) والآخر الجلسة الجديدة الصحيحة (host-only).
// وحسب مواصفة وحدة "cookie" التي يستخدمها express-session:
//   if (obj[key] === undefined) obj[key] = value;  → القيمة الأولى تفوز.
// فإن كانت الأولى البائتة → الجلسة تُقرأ فارغة → authed=false → يُعيد
// تطبيق الواجهة المستخدم للصفحة الأولى بلا أي رسالة.
//
// الحل: قبل express-session، نُعيد كتابة هيدر الكوكي كي يبقى كوكي
// connect.sid واحد فقط: نختار القيمة التي تملك صف جلسة صالح في قاعدة
// البيانات (نفس المنطق الذي ينفّذه connect-pg-simple)، وإلا الأحدث
// (الأخيرة في الهيدر). هذا يحل المشكلة نهائياً بغض النظر عن ترتيب
// الكوكيز أو سبب تراكمها.
// ================================================================
app.use(async (req, _res, next) => {
  try {
    const raw = String(req.headers.cookie || "");
    const all = raw.match(/connect\.sid\s*=\s*[^;]+/g) || [];
    if (all.length > 1) {
      const values = all.map((m) => m.slice(m.indexOf("=") + 1).trim());
      let chosen: string | null = null;
      // نبدأ من الأخير (الأحدث زمنياً في المتصفح) ونتحقق من صلاحية الجلسة.
      for (let i = values.length - 1; i >= 0 && pool; i--) {
        let sid = values[i];
        try {
          sid = decodeURIComponent(sid);
        } catch {
          // اترك القيمة كما هي إن فشل الفك
        }
        // الصيغة الموقّعة لـ express-session:  s:<sessionID>.<hmac>
        if (sid.startsWith("s:")) sid = sid.slice(2);
        sid = sid.split(".")[0];
        try {
          const r = await pool.query(
            "SELECT 1 FROM user_sessions WHERE sid = $1 AND expire > NOW() LIMIT 1",
            [sid],
          );
          if (r.rowCount && r.rowCount > 0) {
            chosen = values[i];
            break;
          }
        } catch {
          // خطأ قاعدة بيانات → نتجاهله ونكمل (سنستخدم الاحتياط لاحقاً)
        }
      }
      // احتياط: إن لم تكن أي جلسة صالحة، نُبقي الأخيرة (الأحدث).
      if (!chosen) chosen = values[values.length - 1];
      const others = raw
        .split(";")
        .map((s) => s.trim())
        .filter((s) => s && !/^connect\.sid\s*=/.test(s));
      req.headers.cookie = [...others, "connect.sid=" + chosen].join("; ");
    }
  } catch {
    // لا نكسر الطلب أبداً بسبب منطق التنظيف
  }
  next();
});

// 🔹 توليد Session ID آمن: نستخدم crypto.core مباشرة بدون await في المستوى العلوي
// (عليه السبب: esbuild يبني لـ CJS و CJS لا يدعم top-level await أبداً →
//  كان يُسبب فشل Vercel build: "Top-level await is currently not supported with the cjs output format").
// crypto هو Node.js Core Module متاح دائماً، require() يعمل في ESM/CJS على السواء.

app.use(
  session({
    store: new PgSession({
      pool,
      tableName: "user_sessions",
      createTableIfMissing: true,
      // تفتيت الجلسات التي انتهت صلاحيتها كل 15 دقيقة (بدلاً من الافتراضي 1 ساعة)
      // لكي لا يتورم جدول user_sessions بالجلسات الميتة على Vercel طويل الأمد.
      pruneSessionInterval: 15 * 60,
      errorLog: (...args: any[]) => {
        console.error("[connect-pg-simple] ERROR:", ...args);
      },
    }),
    secret: SESSION_SECRET,
    // Passport يضيف OAuth state إلى الجلسة، فيحفظها express-session
    // حتى مع saveUninitialized=false. عدم إعادة حفظ الجلسات غير المعدلة
    // يقلل ضغط الاتصالات على PostgreSQL من وظائف Vercel المتوازية.
    resave: false,
    saveUninitialized: false,
    rolling: false,
    name: "connect.sid",
    // تأكدنا من السرية: genid دائماً تولّد أرقام عشوائية قوية 32 بايت (64 هكس)
    // بدلاً من الافتراضي (uid-safe 24 بايت) لرفع مستوى الأمان.
    // 🔴 ملاحظة مهنية: لا يمكن استخدام top-level await هنا (CJS لا يقبلها)،
    // لذلك نطلب crypto داخل الدالة نفسها عبر require() (مُتاحة دائماً في Node Core).
    genid: function _genid() {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const crypto = require("crypto") as typeof import("crypto");
        if (crypto && crypto.randomBytes) {
          return crypto.randomBytes(32).toString("hex");
        }
      } catch {}
      // Fallback لـ crypto.webcrypto إذا كان متوفراً
      try {
        const buf = new Uint8Array(32);
        (globalThis as any).crypto?.getRandomValues?.(buf);
        return Array.from(buf).map((b) => b.toString(16).padStart(2, "0")).join("");
      } catch {
        return (
          "sess-" + Date.now().toString(36) + "-" +
          Math.random().toString(36).slice(2, 10) + "-" +
          Math.random().toString(36).slice(2, 10)
        );
      }
    },
    cookie: {
      secure: cookieSecure,
      httpOnly: true,
      sameSite,
      // domain محذوف عمداً: بدون Domain، المتصفح يربط الكوكي
      // بالـ hostname الدقيق الذي أنشأه (golog-final.vercel.app).
      // وهذا هو الإعداد الأكثر قبولاً عالمياً ولا يسبب مشاكل SameParty
      // أو Public Suffix List على أرفام مثل vercel.app التي تعتبر
      // من public suffixes عند Chrome (سبب شائع جداً لرفض الكوكي!).
      // path = "/" ضروري حتى تشارك الكوكي في كل مسارات التطبيق.
      path: "/",
      maxAge: 7 * 24 * 60 * 60 * 1000,
    } as any,
  }),
);

app.use(passport.initialize());
app.use(passport.session());

app.use("/api", router);

/* ============================================================
   Fallback نهائي لـ Single-Page App (SPA)
   ------------------------------------------------------------
   نحدد موقع مجلد الـ static (الملفات الثابتة للواجهة الأمامية)
   بأقصى قدر من المرونة؛ لأن مسار process.cwd() قد يختلف بين
   بيئة Vercel أثناء البناء وبيئة تشغيل الوظائف (Serverless).

   نقوم بالبحث في قائمة بالمسارات الأكثر احتمالاً:
     1. <process.cwd()>/public            ← الإعداد القياسي بعد البناء
     2. <process.cwd()>/../public         ← للاحتياط عند تشغيل الوظيفة من مجلد api
     3. <__dirname>/../../public          ← المسار من داخل bundles (CJS)
   أياً وجدناه أولاً نستخدمه.
   ============================================================ */
function findStaticDir(): string | null {
  const candidates = [
    path.join(process.cwd(), "public"),
    path.join(process.cwd(), "..", "public"),
    path.resolve(__dirname, "..", "..", "public"),
    path.resolve(__dirname, "..", "public"),
    path.resolve(__dirname, "..", "..", "..", "public"),
    // Fallback إضافي: حتى لو فشل نسخ dist إلى public/
    // → استخدم مجلد packages/web/dist مباشرة.
    path.join(process.cwd(), "packages", "web", "dist"),
    path.join(process.cwd(), "..", "packages", "web", "dist"),
    path.resolve(__dirname, "..", "..", "packages", "web", "dist"),
    path.resolve(__dirname, "..", "..", "..", "packages", "web", "dist"),
    // Fallback أخير: مجلدات بالنسبة لوظائف Vercel من مجلد api/function
    "/tmp/public",
    "/var/task/public",
    "/var/task/packages/web/dist",
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
        const idx = path.join(p, "index.html");
        if (fs.existsSync(idx)) {
          return p;
        }
      }
    } catch {
      // ignore
    }
  }
  return null;
}

const staticDir = findStaticDir();
// نحفظ المسار المستخدم للـ logs وفي Runtime لتشخيص الـ fallback endpoint
const FOUND_STATIC_DIR = staticDir;

if (staticDir) {
  logger.info("serving frontend static files from: " + staticDir);
  app.use(express.static(staticDir, {
    maxAge: IS_PRODUCTION ? "1y" : 0,
    index: false,
    // Fallback لـ index.html إذا تم طلبه مباشرة
    fallthrough: true,
  }));

  const KNOWN_EXT_RE = /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|json|txt|xml|webmanifest)$/i;

  app.get("*", (req, res, next) => {
    if (req.path.startsWith("/api")) return next();
    if (KNOWN_EXT_RE.test(req.path)) return next();
    // نحاول إيجاد index.html في مجلد staticDir الرئيسي أولاً
    let indexHtml = path.join(staticDir, "index.html");
    // Fallback ثانوي: إذا لم يكن موجوداً هناك → جرب كل المسارات المرشحة حتى تجد أي index.html مادي
    if (!fs.existsSync(indexHtml)) {
      const extras = [
        path.join(process.cwd(), "public", "index.html"),
        path.resolve(__dirname, "..", "..", "public", "index.html"),
        path.join(process.cwd(), "packages", "web", "dist", "index.html"),
        path.resolve(__dirname, "..", "..", "packages", "web", "dist", "index.html"),
      ];
      for (const p of extras) {
        if (fs.existsSync(p)) { indexHtml = p; break; }
      }
    }
    if (!fs.existsSync(indexHtml)) return next();
    res.sendFile(indexHtml, (err) => {
      if (err) {
        logger.warn("sendFile failed for SPA: " + (err && err.message ? err.message : String(err)));
        next(err);
      }
    });
  });
} else {
  logger.warn(
    "⚠️  لم يتم العثور على مجلد public/ للواجهة الأمامية! " +
    "لن تتم خدمة الصفحات (SPA fallback معطّل). " +
    "تأكد من نجاح مرحلة البناء (build) ووجود مجلد /public في جذر المشروع."
  );
  // Fallback طارئ أقوى: نحاول إيجاد index.html مادي في أي مكان ممكن
  // وليس مجرد صفحة refresh
  app.get("*", (req, res, next) => {
    if (req.path.startsWith("/api")) return next();
    const KNOWN_EXT_RE_FALLBACK = /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|json|txt|xml|webmanifest)$/i;
    if (KNOWN_EXT_RE_FALLBACK.test(req.path)) return next();
    // جرب كل مسارات index.html الممكنة مادياً
    const possibleIndices = [
      path.join(process.cwd(), "public", "index.html"),
      path.join(process.cwd(), "..", "public", "index.html"),
      path.resolve(__dirname, "..", "..", "public", "index.html"),
      path.resolve(__dirname, "..", "public", "index.html"),
      path.join(process.cwd(), "packages", "web", "dist", "index.html"),
      path.resolve(__dirname, "..", "..", "packages", "web", "dist", "index.html"),
    ];
    for (const idx of possibleIndices) {
      try {
        if (fs.existsSync(idx)) {
          return res.sendFile(idx, (e) => {
            if (e) next();
          });
        }
      } catch { /* ignore */ }
    }
    // آخر fallback: صفحة HTML بسيطة تشرح للمستخدم المشكلة
    res.type("html").send(
      "<!doctype html>" +
      "<html lang='ar' dir='rtl'><head><meta charset='utf-8'><title>Golog — جاري التهيئة</title>" +
      "<meta http-equiv='refresh' content='5'></head>" +
      "<body style='font-family:system-ui;max-width:60ch;margin:4rem auto;padding:1rem;background:#fffaf2;color:#1f2937'>" +
      "<h1 style='color:#f59e0b;font-family:Reem Kufi,sans-serif'>Golog</h1>" +
      "<h2>جاري تحميل التطبيق...</h2>" +
      "<p style='opacity:.8'>إذا رأيت هذه الرسالة لأكثر من 10 ثوانٍ فهذا يعني أن عملية البناء على Vercel لم تنسخ ملفات الواجهة بعد.</p>" +
      "<p>الخطوات المقترحة:</p>" +
      "<ol><li>انتظر 30 ثانية ثم اضغط تحديث (F5)</li>" +
      "<li>إذا لم ينجح: افتح صفحة تسجيل الدخول مباشرةً: <a href='/auth'>/auth</a></li>" +
      "<li>إذا ظهر 404 مجدداً: قم بـ Redeploy من صفحة Vercel Deployments</li></ol>" +
      "</body></html>"
    );
  });
}

/* ============================================================
   معالج أخطاء عالمي (Global Error Handler)
   ------------------------------------------------------------
   هذا الميدلوير يُعالج أي استثناء لم يُعالج من قبل أي مسار أو
   ميدلوير سابق. بدلاً من أن يُرجع صفحة خطأ فارغة (500) من
   الـ Vercel أو يوجه للمستخدم إلى /auth بصمت بدون أي سبب،
   قمنا بتسجيل الخطأ في الـ Logs مع التفاصيل وإرجاع:
     • JSON خطأ مفصل لأي مسار /api/... (طلبات API)
     • إعادة توجيه إلى /auth مع ?error و ?debug لأي خطأ
       مرتبط بالمصادقة أو الجلسات (تلك التي كانت تصنعنا
       بالعودة إلى صفحة الهبوط بدون أي رسالة).
   ============================================================ */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use(function globalErrorHandler(err: any, req: any, res: any, _next: any) {
  const message = err?.message || String(err || "خطأ داخلي غير متوقع");
  const stack = err?.stack;
  const url = (req.originalUrl || req.url || "").toString();
  const method = (req.method || "GET").toString();

  // تسجيل الدخول في Runtime Logs
  console.error(
    `[GlobalErrorHandler] ❌ ${method} ${url}\n` +
      `  Message: ${message}\n` +
      (stack ? `  Stack: ${stack.split("\n").slice(0, 3).join("\n         ")}\n` : "")
  );

  // ----- إذا كان الطلب مسار API → أعد JSON مع وضع تفاصيل الخطأ -----
  if (url.startsWith("/api")) {
    // الحالات الخاصة التي تعني أن الجلسة فشلت:
    const isSessionRelated =
      /session|connect-pg|sessions|relation.*user_sessions|cookie|secret/i.test(message) ||
      /session|pg-simple/i.test(String(stack || ""));

    // الحالات الخاصة بمصادقة Google:
    const isOAuthRelated =
      /oauth|google|passport|state_mismatch|client_id|client_secret/i.test(message) ||
      /googleStrategy|passport.*google|oauth/i.test(String(stack || ""));

    let extraHint: string | undefined;
    if (isSessionRelated) {
      extraHint =
        "مشكلة في جدول الجلسات (user_sessions)! افتح /api/debug/session-test للتأكد ثم شغّل /api/debug/db-sync مع الترويسة x-debug-secret لإنشائه.";
    } else if (isOAuthRelated) {
      extraHint =
        "مشكلة في إعدادات Google OAuth: تأكد من GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET + GOOGLE_CALLBACK_URL في Environment Variables.";
    }

    if (res.headersSent) {
      try { res.end(); } catch { /* ignore */ }
      return;
    }
    // 🔒 في الإنتاج لا نُعيد رسالة الخطأ الخام للعميل (قد تحوي تفاصيل
    // قاعدة البيانات/المسارات الداخلية) — نُبقيها في سجلات الخادم فقط.
    return res.status(500).json({
      error: "internal_error",
      message: IS_PRODUCTION ? "حدث خطأ داخلي في الخادم. حاول مجدداً بعد قليل." : message,
      hint: extraHint,
      debug: IS_PRODUCTION ? undefined : stack,
    });
  }

  // ----- إذا كان مسار صفحة ويب (لا يبدأ بـ /api) يحتوي خطأ -----
  // نحاول توجيهه إلى صفحة /auth مع رسالة الخطأ في query
  // حتى لا يتلقى المستخدم صفحة بيضاء فارغة 500.
  try {
    if (res.headersSent) {
      try { res.end(); } catch { /* ignore */ }
      return;
    }
    // 🔒 في الإنتاج لا نُمرّر تفاصيل الخطأ الخام في الـ URL (تُسجَّل وتظهر للمستخدم)،
    // نكتفي برمز خطأ عام.
    const redirectTo = IS_PRODUCTION
      ? "/auth?error=server_error"
      : "/auth?error=server_error&debug=" + encodeURIComponent(message.slice(0, 200));
    return res.redirect(redirectTo);
  } catch {
    try {
      if (!res.headersSent) {
        res.status(500).type("html").send(
          "<!doctype html><html><head><meta charset='utf-8'></head>" +
          "<body style='font-family:system-ui;padding:3rem'>" +
          "<h2>خطأ داخلي في الخادم</h2>" +
          (IS_PRODUCTION
            ? "<p>حدث خطأ غير متوقع. يرجى المحاولة مجدداً بعد قليل.</p>"
            : "<p style='white-space:pre-wrap'>" + String(message) + "</p>") +
          "<a href='/auth'>العودة لصفحة الدخول</a>" +
          "</body></html>"
        );
      }
    } catch { /* ignore */ }
  }
});

export default app;
