import { Router } from "express";
import passport from "../lib/passport";
import { db, usersTable, pool } from "@golog/db";
import { eq } from "drizzle-orm";
import { verifyTelegramLogin, type TelegramLoginPayload } from "../lib/telegramAuth";
import {
  GOOGLE_CLIENT_ID,
  COOKIE_SAME_SITE,
  IS_PRODUCTION,
} from "../lib/env";

// Use the same cookie policy as express-session for diagnostics.
const sameSite = COOKIE_SAME_SITE;
const cookieSecure =
  sameSite === "none" ? true : IS_PRODUCTION ? true : false;

const router = Router();

// ============================================================
// 🩺 نظام تشخيص مصادقة مكتوب في قاعدة البيانات (auth_diag_log)
// الهدف: لا يمكننا قراءة Vercel Runtime Logs من بيئتنا، لذلك نُسجّل
// كل مرحلة من تدفق OAuth في جدول قابل للقراءة مباشرة. هذا الكود
// محصّن بالكامل بـ try/catch + CREATE TABLE IF NOT EXISTS حتى لا
// يكسر تسجيل الدخول تحت أي ظرف.
// ============================================================
let diagTableReady = false;
async function diagLog(stage: string, req: any, detail: Record<string, any> = {}) {
  const work = (async () => {
    if (!pool) return;
    if (!diagTableReady) {
      await pool.query(
        "CREATE TABLE IF NOT EXISTS auth_diag_log (" +
        "id serial primary key, ts timestamptz not null default now(), " +
        "stage text, sid text, user_id int, has_cookie boolean, detail jsonb)"
      );
      diagTableReady = true;
    }
    const cookieHeader = String(req?.headers?.cookie || "");
    const hasCookie = /(?:^|;\s*)connect\.sid\s*=/.test(cookieHeader);
    // نُسجّل الكوكي الخام لـ connect.sid لنرى بالضبط ما يرسله المتصفح فعلاً،
    // ونُبرز كل قيم connect.sid إن وُجدت أكثر من واحدة (سبب متكرر لتوليد sid جديد).
    const connectSidValues = (cookieHeader.match(/connect\.sid\s*=\s*[^;]+/g) || []).map((v) => v.slice(0, 90));
    const sid = (req as any)?.sessionID ? String((req as any).sessionID).slice(0, 20) : null;
    const uid = typeof (req?.user as any)?.id === "number" ? (req.user as any).id : null;
    const enriched = {
      ...detail,
      rawCookie: cookieHeader.slice(0, 260),
      connectSidCount: connectSidValues.length,
      connectSidValues: connectSidValues,
    };
    await pool.query(
      "INSERT INTO auth_diag_log (stage, sid, user_id, has_cookie, detail) VALUES ($1,$2,$3,$4,$5)",
      [stage, sid, uid, hasCookie, JSON.stringify(enriched).slice(0, 2500)]
    );
  })();
  try {
    // لا نسمح أبداً للتسجيل التشخيصي بتعطيل تسجيل الدخول: مهلة أمان 1.5s
    await Promise.race([
      work,
      new Promise((_r, rej) => setTimeout(() => rej(new Error("diag_timeout")), 1500)),
    ]);
  } catch (e) {
    console.error("[auth-diag] فشل التسجيل التشخيصي (تم تجاهله):", (e as Error)?.message);
  }
}

// --- Google OAuth ---
router.get("/auth/google", async (req, res, next) => {
  try {
    if (!GOOGLE_CLIENT_ID) {
      console.error("[auth/google] ❌ GOOGLE_CLIENT_ID غير مُعرَّف في إعدادات Vercel.");
      return res.redirect(
        "/auth?error=google_missing&details=" +
          encodeURIComponent("أضف GOOGLE_CLIENT_ID و GOOGLE_CLIENT_SECRET في Environment Variables على Vercel ثم أعد النشر.")
      );
    }

    // ============== الخطوة 0: تذكر المسار الذي كان عليه المستخدم قبل الذهاب إلى Google ==============
    // إذا أتى المستخدم من رابط مثل ?redirect=/passenger → احفظه في session.returnTo
    // وبالتالي عند العودة من Callback → نعيده إلى نفس المسار بدلاً من الافتراضي.
    const redirectHint = String(req.query.redirect || req.query.returnTo || "").trim();
    const refHeader = String(req.headers.referer || "").trim();
    let returnTo: string | null = null;
    if (redirectHint && /^\/[A-Za-z0-9_\-\/?=&.%#+]*$/.test(redirectHint) && !redirectHint.startsWith("//")) {
      returnTo = redirectHint;
    } else if (refHeader && /passenger|driver|bookings|messages|profile|earnings|points|complete-profile|notifications|admin/i.test(refHeader)) {
      try {
        const u = new URL(refHeader);
        if (u.pathname && u.pathname.length > 1) returnTo = u.pathname + u.search;
      } catch { /* ignore */ }
    }
    if (returnTo && req.session) {
      (req.session as any).returnTo = returnTo;
      console.log("[auth/google] ✅ تم حفظ returnTo في الجلسة:", returnTo);
      // Passport stores OAuth state in this same modified session before redirect.
    }

    // تسجيل تشخيصي فائق لكي نرى في Vercel Runtime Logs أين يتوقف بالضبط
    console.log("[auth/google] ✅ STEP 1/4: بداية مسار Google — الـ Session ID الحالي:", req.sessionID?.slice(0, 8) + "...");
    console.log("[auth/google] ✅ STEP 2/4: req.session موجودة؟", typeof req.session === "object" && req.session !== null);
    console.log("[auth/google] ✅ STEP 3/4: GOOGLE_CLIENT_ID مُعَرَّف =", GOOGLE_CLIENT_ID.slice(0, 8) + "...");
    console.log("[auth/google] ✅ STEP 4/4: ندعو passport.authenticate الآن — إذا توقف عند هنا → المشكلة في حفظ الـ state داخل الجلسة.");
    await diagLog("google_start", req, {
      returnTo: returnTo,
      sessionKeys: req.session ? Object.keys(req.session) : null,
      ua: String(req.headers["user-agent"] || "").slice(0, 120),
      referer: String(req.headers.referer || "").slice(0, 160),
    });

    // مصيدة الأخطاء الحقيقية: بدلاً من أن يمرر passport الخطأ للـ global handler بصمت
    // نعالجه هنا مع تسجيل كل تفاصيله وإرجاعها للمستخدم عبر debug query
    passport.authenticate("google", { scope: ["profile", "email"] })(req, res, (wrapErr?: any) => {
      if (wrapErr) {
        console.error("[auth/google] ❌ passport.authenticate فشل في المرحلة الأولى (قبل إعادة التوجيه إلى Google):", wrapErr);
        console.error("[auth/google] ❌ stack:", wrapErr?.stack);
        const msg =
          wrapErr?.message ||
          (typeof wrapErr === "string" ? wrapErr : "خطأ غير معروف في المرحلة الأولى — راجع Vercel Runtime Logs");
        // التخمين الأكثر شيوعاً للأسباب:
        let hint = "";
        const m = (msg || "").toLowerCase();
        if (m.includes("session") || m.includes("connect-pg") || m.includes("sessions") || m.includes("relation")) {
          hint =
            " — السبب الأغلب: جدول user_sessions غير موجود! افتح https://<دومينك>/api/debug/db-sync?secret=<DB_SYNC_SECRET> لإنشائه فوراً.";
        } else if (m.includes("client_secret") || m.includes("client_id") || m.includes("oauth")) {
          hint = " — السبب الأغلب: GOOGLE_CLIENT_SECRET أو GOOGLE_CLIENT_ID ناقص أو غير صحيح.";
        }
        return res.redirect(
          "/auth?error=google_internal&debug=" + encodeURIComponent(msg + hint)
        );
      }
      // نقطة إصلاح إضافية: قبل أن يُرسل passport إعادة التوجيه إلى صفحة Google،
      // تأكدنا من أن الـ OAuth state تم حفظه فعلياً في جدول الجلسات.
      // بدون هذا الحفظ الصريح، أحياناً يفشل الحفظ بصمت على Vercel Serverless،
      // وبالتالي عند العودة من Google → state_mismatch (فشل بدون سبب).
      req.session.save((saveErr) => {
        if (saveErr) {
          console.error("[auth/google] ❌ فشل حفظ state من OAuth في الجلسة (قبل إعادة التوجيه للـ Google):", saveErr);
          const m = saveErr?.message || String(saveErr);
          const hint = /relation|sessions|connect-pg|does not exist/i.test(m)
            ? " — السبب الأغلب: جدول user_sessions غير موجود! افتح /api/debug/db-sync?secret=<DB_SYNC_SECRET> لإنشائه فوراً."
            : "";
          return res.redirect(
            "/auth?error=state_save_failed&debug=" + encodeURIComponent(m + hint)
          );
        }
        console.log("[auth/google] ✅ passport.authenticate انتهى + session.save نجح — من المفترض الآن إعادة التوجيه إلى صفحة Google.");
      });
    });
  } catch (topLevelErr: any) {
    console.error("[auth/google] ❌ استثناء علوي فاشل في مسار Google:", topLevelErr);
    console.error("[auth/google] ❌ stack:", topLevelErr?.stack);
    const msg = topLevelErr?.message || String(topLevelErr || "خطأ علوي غير متوقع");
    return res.redirect(
      "/auth?error=google_crash&debug=" + encodeURIComponent(msg)
    );
  }
});

router.get(
  "/auth/google/callback",
  async (req, res, next) => {
    await diagLog("callback_enter", req, {
      query: { code: Boolean(req.query.code), state: Boolean(req.query.state), error: req.query.error || null },
      sessionKeys: req.session ? Object.keys(req.session) : null,
      sessionHasPassport: Boolean((req.session as any)?.passport),
      returnTo: (req.session as any)?.returnTo ?? null,
      ua: String(req.headers["user-agent"] || "").slice(0, 120),
    });
    passport.authenticate("google", async (err: Error | null, user: any, info: any) => {
      await diagLog("callback_result", req, {
        err: err ? (err.message || String(err)) : null,
        hasUser: Boolean(user),
        userId: user?.id ?? null,
        info: info ? JSON.stringify(info).slice(0, 300) : null,
      });
      if (err) {
        console.error("[auth/google/callback] خطأ في المصادقة (err):", err);
        console.error("[auth/google/callback] err.stack:", err?.stack);
        const debug = encodeURIComponent(err?.message || String(err));
        return res.redirect(`/auth?error=google_internal&debug=${debug}`);
      }
      if (!user) {
        console.warn("[auth/google/callback] فشل المصادقة — info:", info);
        const why = encodeURIComponent(info?.message || (typeof info === "string" ? info : "no-details"));
        return res.redirect(`/auth?error=google_failed&info=${why}`);
      }
      req.login(user, (loginErr) => {
        if (loginErr) {
          console.error("[auth/google/callback] فشل فتح الجلسة (req.login):", loginErr);
          console.error("[auth/google/callback] loginErr.stack:", loginErr?.stack);
          const debug = encodeURIComponent(loginErr?.message || String(loginErr));
          return res.redirect(`/auth?error=session_failed&debug=${debug}`);
        }
        const role = String((user as any)?.currentRole || "passenger").toLowerCase();
        const defaultDest = user?.isNew ? "/complete-profile" : role === "driver" ? "/driver" : "/passenger";
        const dest = (req as any).session?.returnTo || defaultDest;
        delete (req as any).session?.returnTo;

        // Save the authenticated session once, then redirect. Extra read/write
        // round trips here can exhaust the serverless database pool.
        req.session.save(async (saveErr) => {
          if (saveErr) {
            console.error("[auth/google/callback] ❌ فشل حفظ الجلسة في قاعدة البيانات بعد req.login:", saveErr);
            const m = saveErr?.message || String(saveErr);
            const hint =
              /relation|sessions|connect-pg|does not exist/i.test(m)
                ? " — السبب الأغلب: جدول user_sessions غير موجود! افتح /api/debug/db-sync?secret=<DB_SYNC_SECRET> لإنشائه فوراً."
                : "";
            const debug = encodeURIComponent(m + hint);
            return res.redirect(`/auth?error=session_save_failed&debug=${debug}`);
          }
          res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

          await diagLog("callback_success", req, {
            dest: dest,
            userId: (user as any)?.id ?? null,
            role: role,
            sessionKeysAfterLogin: req.session ? Object.keys(req.session) : null,
            sessionPassportUser: (req.session as any)?.passport?.user ?? null,
          });
          console.log(
            "[auth/google/callback] ✅ إعادة توجيه المستخدم المصادق → " +
            "dest=" + dest +
            " | user.id=" + (user as any)?.id +
            " | role=" + role +
            " | sessionID=" + (req as any).sessionID?.slice(0, 10) + "..." +
            " | secure=" + cookieSecure + " | sameSite=" + sameSite
          );
          // استخدام 303 بدلاً من 302 الافتراضي: يخبر المتصفح أن الطلب التالي
          // يجب أن يكون GET دائماً (حتى لو كان السابق POST) ويجب أن يرفق الكوكي
          // بالضبط كما هو في الموقع الحالي — حل قديم لكن فعال جداً لمنع بعض
          // مشاكل SameSite=None مع redirects المتتالية على Chrome/Safari.
          return res.status(303).redirect(dest);
        });
      });
    })(req, res, next);
  },
);

// --- Telegram Login Widget ---
router.post("/auth/telegram", async (req, res) => {
  const payload = req.body as TelegramLoginPayload;

  if (!verifyTelegramLogin(payload)) {
    return res.status(401).json({ error: "بيانات تلغرام غير صالحة" });
  }

  const telegramId = String(payload.id);
  const existing = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.telegramId, telegramId))
    .limit(1);

  let user = existing[0];
  let isNew = false;

  if (!user) {
    const [created] = await db
      .insert(usersTable)
      .values({
        telegramId,
        telegramUsername: payload.username,
        name: [payload.first_name, payload.last_name].filter(Boolean).join(" ") || "مستخدم جديد",
        photoUrl: payload.photo_url,
        currentRole: "passenger",
      })
      .returning();
    user = created;
    isNew = true;
  }

  req.login(user, (err) => {
    if (err) return res.status(500).json({ error: "تعذّر فتح الجلسة" });
    return res.json({ user, isNew });
  });
});

router.get("/auth/me", async (req, res) => {
  // ============================================================
  // 🔍 تشخيص شامل لـ auth/me — مكتوب خصيصاً للعثور على سبب
  //    "العودة للصفحة الهبوط بعد اختيار حساب Google".
  //    كل سطر من السطور التالية يطبع في Vercel → Runtime Logs.
  // ============================================================
  const incomingCookieHeader = req.headers.cookie || "";
  const hasConnectSidCookie = /(?:^|;\s*)connect\.sid\s*=/.test(String(incomingCookieHeader));
  const sid = (req as any).sessionID;
  const user = (req as any).user;
  const authed = Boolean((req as any).isAuthenticated?.());
  console.log(
    "[auth/me] ========== deep-dump ==========\n" +
    "  header.cookie present        = " + Boolean(incomingCookieHeader) +
      (incomingCookieHeader ? ` (len=${incomingCookieHeader.length})` : "") + "\n" +
    "  connect.sid in cookie header = " + hasConnectSidCookie + "\n" +
    "  req.sessionID                = " + (sid ? sid.slice(0, 12) + "..." : "UNDEFINED/NULL") + "\n" +
    "  req.session exists           = " + (typeof (req as any).session === "object" && (req as any).session !== null) + "\n" +
    "  req.isAuthenticated()        = " + authed + "\n" +
    "  req.user exists              = " + Boolean(user) + " | typeof id = " + typeof (user?.id) + " | id = " + (user?.id ?? "N/A") + "\n" +
    "  req.user.isBanned            = " + String(user?.isBanned ?? "N/A") + "\n" +
    "========================================"
  );
  // نسجّل فقط الحالات ذات الدلالة: مصادق، أو وصل كوكي لكنه لم يُصادَق (عطل حقيقي).
  // نتجاهل النداءات المجهولة بلا كوكي (الصفحة العامة) لتقليل الضجيج والضغط.
  if (authed || hasConnectSidCookie) {
    await diagLog("me", req, {
      authed,
      hasCookie: hasConnectSidCookie,
      sessionKeys: req.session ? Object.keys(req.session) : null,
      sessionPassportUser: (req.session as any)?.passport?.user ?? null,
      userId: (req.user as any)?.id ?? null,
      referer: String(req.headers.referer || "").slice(0, 120),
    });
  }
  if (!authed) {
    console.warn("[auth/me] ⚠️  المستخدم ليس مصادقاً (401). الأسباب الأكثر شيوعاً:\n" +
      "  1) لم يصل كوكي connect.sid في الطلب (تأكد من SameSite=None + Secure + trust proxy=true)\n" +
      "  2) كوكي وصل لكن الـ sessionID غير موجود في جدول user_sessions (فشل الحفظ بعد req.login)\n" +
      "  3) الـ session موجود لكن deserializeUser رجع null (id غير موجود في جدول users)\n" +
      "  4) SESSION_SECRET مختلف بين الـ Function التي حفظت والـ Function التي تقرأ (SESSION_SECRET غير ثابت!)");
  }
  if (!req.isAuthenticated?.()) return res.status(401).json({ error: "غير مسجّل الدخول" });
  const uid = (req.user as any)?.id;
  if (typeof uid !== "number" || isNaN(uid)) {
    req.session?.destroy?.(() => {});
    return res.status(401).json({ error: "جلسة غير صالحة، يرجى تسجيل الدخول مجدداً" });
  }
  if ((req.user as any)?.isBanned) {
    req.logout?.(() => {});
    req.session?.destroy?.(() => {});
    res.clearCookie("connect.sid");
    return res.status(403).json({ error: "هذا الحساب محظور، يرجى التواصل مع الإدارة" });
  }
  res.json({ user: req.user });
});

router.post("/auth/logout", (req, res, next) => {
  req.logout((err) => {
    if (err) return next(err);
    req.session.destroy((destroyErr) => {
      if (destroyErr) return next(destroyErr);
      res.clearCookie("connect.sid");
      res.json({ success: true });
    });
  });
});

export default router;
