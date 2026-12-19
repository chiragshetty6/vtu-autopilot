/**
 * A small stand-in for Cloudflare D1 built on Node's SQLite, for tests and the
 * local preview only. It follows D1's API (prepare/bind/first/run/all/batch) and
 * runs the real migration SQL. Needs Node 22.5 or newer.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const migration = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations/0001_create_stats.sql");

export async function createD1Shim({ migrate = true } = {}) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  if (migrate) db.exec(fs.readFileSync(migration, "utf8"));

  const statement = (sql, params = []) => ({
    bind: (...values) => statement(sql, values),
    first: async () => db.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    run: async () => {
      const r = db.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(r.changes) } };
    },
    _run: () => db.prepare(sql).run(...params),
  });

  return {
    raw: db,
    prepare: (sql) => statement(sql),
    // Like D1: statements run in order inside one transaction; any error rolls everything back.
    batch: async (statements) => {
      db.exec("BEGIN");
      try {
        const out = statements.map((s) => ({ success: true, meta: { changes: Number(s._run().changes) } }));
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    exec: async (sql) => db.exec(sql),
  };
}
