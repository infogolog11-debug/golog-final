import { Router } from "express";
import { z } from "zod";
import { db, citiesTable, crossingsTable, usersTable } from "@golog/db";
import { eq } from "drizzle-orm";
import { requireAuth } from "../middlewares/requireAuth";

const router = Router();

// كاش بسيط في الذاكرة للكتالوج شبه الثابت (المدن والمعابر).
// يُقرأ في كل تحميل صفحة لملء الفلاتر، لكنه يتغيّر نادراً جداً — فتخزينه
// لثانِية واحدة يوفّر استعلامات متكررة كثيرة بلا أي أثر ملحوظ على الحداثة.
type CacheEntry<T> = { data: T; at: number };
const CACHE_TTL_MS = 60_000;
let citiesCache: CacheEntry<unknown[]> | null = null;
let crossingsCache: CacheEntry<unknown[]> | null = null;

// كتالوج عام — يستخدمه الجميع لملء فلاتر البحث ونماذج النشر
router.get("/cities", async (_req, res) => {
  if (citiesCache && Date.now() - citiesCache.at < CACHE_TTL_MS) {
    return res.json({ cities: citiesCache.data });
  }
  const cities = await db.select().from(citiesTable);
  citiesCache = { data: cities, at: Date.now() };
  res.json({ cities });
});
router.get("/crossings", async (_req, res) => {
  if (crossingsCache && Date.now() - crossingsCache.at < CACHE_TTL_MS) {
    return res.json({ crossings: crossingsCache.data });
  }
  const crossings = await db.select().from(crossingsTable);
  crossingsCache = { data: crossings, at: Date.now() };
  res.json({ crossings });
});

// مخطط التحقق من جسم طلب تحديث الملف الشخصي.
// كل الحقول اختيارية (الواجهة ترسل جزءاً منها فقط في كل خطوة)، لكن نُجبر
// الأنواع ونحوّل الأرقام النصية تلقائياً لمنع أي حقن/تشويه للنوع.
const updateProfileSchema = z
  .object({
    name: z.coerce.string().max(120).optional(),
    gender: z.enum(["male", "female", ""]).optional(),
    phone: z.coerce.string().max(40).optional(),
    carType: z.coerce.string().max(60).optional(),
    carModel: z.coerce.string().max(60).optional(),
    carColor: z.coerce.string().max(60).optional(),
    carPlate: z.coerce.string().max(40).optional(),
    confirmAge: z.boolean().optional(),
  })
  .passthrough();

// إكمال/تعديل الملف الشخصي بعد أول تسجيل دخول
router.patch("/users/me", requireAuth, async (req, res) => {
  const userId = (req.user as any).id;
  const parsed = updateProfileSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "بيانات غير صالحة", issues: parsed.error.issues.map((i) => i.path.join(".")) });
  }
  const { name, gender, phone, carType, carModel, carColor, carPlate, confirmAge } = parsed.data;

  const [updated] = await db
    .update(usersTable)
    .set({
      name,
      gender: gender as any,
      phone,
      carType,
      carModel,
      carColor,
      carPlate,
      ...(confirmAge ? { ageConfirmedAt: new Date() } : {}),
    })
    .where(eq(usersTable.id, userId))
    .returning();

  res.json({ user: updated });
});

// تبديل الدور الحالي (سائق/راكب) — نفس الحساب، بدون تسجيل دخول منفصل
const switchRoleSchema = z.object({ role: z.enum(["driver", "passenger"]) });
router.post("/users/me/switch-role", requireAuth, async (req, res) => {
  const userId = (req.user as any).id;
  const parsed = switchRoleSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "دور غير صالح" });
  const { role } = parsed.data;

  let updated: any = null;
  try {
    const [row] = await db
      .update(usersTable)
      .set({ currentRole: role })
      .where(eq(usersTable.id, userId))
      .returning();
    updated = row;
  } catch (dbErr: any) {
    console.error("[switch-role] DB UPDATE FAILED:", dbErr?.message || dbErr);
    return res.status(500).json({
      error: "فشل تحديث الدور في قاعدة البيانات",
      detail: process.env.NODE_ENV === "production" ? undefined : (dbErr?.message || String(dbErr)),
    });
  }

  // خطوة مهمة جداً: تحديث كائن req.user في الذاكرة فوراً
  if (req.user && updated) {
    (req.user as any) = updated;
  }

  // حفظ الجلسة في PostgreSQL — محاط بـ try/catch لأنه
  // إضافة غير قاتلة: لو فشل (جدول sessions غير مُنشأ، أو أي خطأ من connect-pg-simple)
  // لا يعني أن تبديل الدور نفسه فشل! نجيب النجاح ونظهر تحذيراً في الـ log فقط.
  // يعيد تنشيط الصفحة يحدّث الجلسة من خلال deserializeUser تلقائياً.
  try {
    if ((req.session as any)?.passport?.user !== undefined) {
      (req.session as any).passport.user = updated.id;
    }
    await new Promise<void>((resolve, reject) => {
      req.session.save((sessionErr?: any) => (sessionErr ? reject(sessionErr) : resolve()));
    });
  } catch (saveErr: any) {
    console.warn(
      "[switch-role] ⚠️  session.save() فشل لكن الدور تُحدّث بنجاح في قاعدة البيانات — المتصفح سيُحدّث عند أول استعلام /auth/me." +
      "\n           السبب:",
      saveErr?.message || String(saveErr),
      "\n           الحل المقترح: شغّل نقطة النهاية /api/debug/db-sync لإنشاء جداول الجلسات."
    );
  }

  res.json({ user: updated });
});

// حذف الحساب الذاتي — تجهيل نهائي للبيانات الشخصية بدل حذف صفّي فعلي، حتى
// لا ينكسر سجل الرحلات والتقييمات الإحصائي للأطراف الأخرى (انظر سياسة الخصوصية)
router.delete("/users/me", requireAuth, async (req, res) => {
  const userId = (req.user as any).id;

  await db
    .update(usersTable)
    .set({
      name: "مستخدم محذوف",
      email: null,
      phone: null,
      photoUrl: null,
      googleId: null,
      telegramId: null,
      telegramUsername: null,
      telegramChatId: null,
      carType: null,
      carModel: null,
      carColor: null,
      carPlate: null,
      isBanned: true, // يمنع تسجيل الدخول لاحقاً بنفس الحساب
    })
    .where(eq(usersTable.id, userId));

  req.logout(() => res.json({ success: true }));
});

export default router;
