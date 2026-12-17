import { pool } from "@golog/db";

/**
 * مخزن محدِّد المعدل (Rate Limit) مخصّص معتمد على PostgreSQL.
 * ------------------------------------------------------------
 * السبب: المخزن الافتراضي في express-rate-limit هو ذاكرة العملية (MemoryStore)،
 * وهو **منفصل لكل instance** على Vercel Serverless ويعود للصفر مع كل Cold Start،
 * أي أن الحماية الفعلية ضد تخمين/إغراق مسارات الدخول شبه معدومة في الإنتاج.
 *
 * هذا المخزن يشارك العدّ عبر كل الـ functions باستخدام نفس جدول قاعدة البيانات،
 * فيصبح الحد فعّالاً حقيقةً. يُستخدم حصراً على مسارات الدخول الحسّاسة منخفضة
 * الحجم (auth) — وليس على كل /api — لتفادي كتابة صف لكل طلب.
 *
 * عند تعذّر الوصول لقاعدة البيانات نُعيد fail-open (نسمح بالطلب) حتى لا نُقفل
 * المستخدمين بسبب عطل قاعدة بيانات عابر.
 */
type RateLimitInfo = { totalHits: number; resetTime: Date | undefined };

export class PgRateLimitStore {
  localKeys = false;
  prefix: string;
  private windowMs = 0;
  private tableReady: Promise<void> | null = null;

  constructor(prefix = "rl") {
    this.prefix = prefix;
  }

  /** يستدعيه express-rate-limit تلقائياً عند التهيئة */
  init(options: { windowMs: number }) {
    this.windowMs = options.windowMs || 0;
    this.ensureTable();
  }

  private ensureTable(): Promise<void> {
    if (!this.tableReady) {
      this.tableReady = pool
        .query(
          `CREATE TABLE IF NOT EXISTS rate_limit_hits (
             key text PRIMARY KEY,
             hits integer NOT NULL DEFAULT 0,
             reset_at timestamptz NOT NULL
           )`,
        )
        .then(() => undefined)
        .catch(() => {
          // نُعيد تعيينه ليُعاد المحاولة لاحقاً (قد تكون قاعدة البيانات غير جاهزة الآن)
          this.tableReady = null;
        });
    }
    return this.tableReady;
  }

  private tableKey(key: string) {
    return this.prefix + ":" + key;
  }

  async increment(key: string): Promise<RateLimitInfo> {
    try {
      await this.ensureTable();
      const seconds = Math.ceil((this.windowMs || 60000) / 1000) + " seconds";
      const res = await pool.query(
        `INSERT INTO rate_limit_hits (key, hits, reset_at)
         VALUES ($1, 1, NOW() + ($2)::interval)
         ON CONFLICT (key) DO UPDATE SET
           hits = CASE WHEN rate_limit_hits.reset_at <= NOW() THEN 1 ELSE rate_limit_hits.hits + 1 END,
           reset_at = CASE WHEN rate_limit_hits.reset_at <= NOW() THEN NOW() + ($2)::interval ELSE rate_limit_hits.reset_at END
         RETURNING hits, reset_at`,
        [this.tableKey(key), seconds],
      );
      const row = res.rows[0];
      return {
        totalHits: Number(row.hits),
        resetTime: row.reset_at ? new Date(row.reset_at) : undefined,
      };
    } catch {
      // fail-open: لا نُقفل المستخدم بسبب عطل قاعدة بيانات عابر
      return {
        totalHits: 1,
        resetTime: new Date(Date.now() + (this.windowMs || 60000)),
      };
    }
  }

  async decrement(key: string): Promise<void> {
    try {
      await pool.query(
        "UPDATE rate_limit_hits SET hits = GREATEST(hits - 1, 0) WHERE key = $1",
        [this.tableKey(key)],
      );
    } catch {
      /* تجاهل */
    }
  }

  async resetKey(key: string): Promise<void> {
    try {
      await pool.query("DELETE FROM rate_limit_hits WHERE key = $1", [this.tableKey(key)]);
    } catch {
      /* تجاهل */
    }
  }
}
