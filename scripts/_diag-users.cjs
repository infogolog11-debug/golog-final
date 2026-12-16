// سكربت تشخيصي مؤقت (نسخة دقيقة): يقتبس أسماء الأعمدة المحجوزة ويقارن كل الحقول المهمة بين المستخدمين
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const envPath = path.resolve(__dirname, "..", "packages", "api-server", ".env");
const env = fs.readFileSync(envPath, "utf8");
const m = env.match(/^DATABASE_URL=(.+)$/m);
const url = m[1].trim().replace(/^["']|["']$/g, "");

const pool = new Pool({
  connectionString: url,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 15000,
  statement_timeout: 15000,
});

(async () => {
  try {
    const rows = await pool.query(
      `select id, google_id, telegram_id, email, name, "current_role"::text as current_role,
              is_admin, is_banned, is_verified, loyalty_points,
              (photo_url is null) as photo_null, trusted_for_sensitive_trips,
              (created_at is null) as created_null, created_at
       from users order by id`
    );
    console.log("=== USERS (detailed) ===");
    console.log(JSON.stringify(rows.rows, null, 2));

    // اطبع قيم الـ enum المستخدمة في current_role
    const t = await pool.query(
      `select t.typname, e.enumlabel
       from pg_attribute a
       join pg_type t on t.oid = a.atttypid
       join pg_enum e on e.enumtypid = t.oid
       where a.attrelid = 'public.users'::regclass and a.attname = 'current_role'
       order by e.enumsortorder`
    );
    console.log("\n=== ENUM VALUES for public.users.current_role ===");
    console.log(t.rows.map((r) => r.enumlabel).join(", "));

    const col = await pool.query(
      `select column_name, data_type, is_nullable, column_default
       from information_schema.columns
       where table_schema='public' and table_name='users'
       order by ordinal_position`
    );
    console.log("\n=== COLUMNS of public.users (real) ===");
    for (const r of col.rows) console.log(r.column_name + " | " + r.data_type + " | null=" + r.is_nullable + " | def=" + (r.column_default || "-"));
  } catch (e) {
    console.error("QUERY ERROR:", e.message);
  } finally {
    await pool.end();
  }
})();
