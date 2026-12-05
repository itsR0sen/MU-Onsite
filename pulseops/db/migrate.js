import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INIT_SQL_PATH = path.resolve(__dirname, "./init.sql");
const MIGRATIONS_DIR = path.resolve(__dirname, "./migrations");

/**
 * Apply baseline `init.sql` and any unapplied `db/migrations/*.sql` files
 * inside per-migration transactions, tracked in `schema_migrations`.
 * Uses pure SQL DDL only (no PL/pgSQL DO blocks) for maximum portability.
 */
export async function runMigrations(pool) {
  const initSql = fs.readFileSync(INIT_SQL_PATH, "utf8");
  await pool.query(initSql);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const { rows: appliedRows } = await pool.query(`SELECT version FROM schema_migrations`);
  const applied = new Set(appliedRows.map((r) => r.version));
  const newlyApplied = [];

  for (const fname of files) {
    if (applied.has(fname)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, fname), "utf8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query(
        `INSERT INTO schema_migrations (version, applied_at) VALUES ($1, NOW()) ON CONFLICT (version) DO NOTHING`,
        [fname]
      );
      await client.query("COMMIT");
      newlyApplied.push(fname);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  return newlyApplied;
}
