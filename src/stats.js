/**
 * Community Impact counters, stored in Cloudflare D1.
 *
 * - Students are identified by a keyed HMAC of their email (secret:
 *   STATS_HMAC_SECRET). Emails, passwords and sessions are never stored.
 * - Durations always come from VTU on the server. Nothing the browser sends
 *   can change the hours.
 * - Counting is idempotent: the primary key on (student, course, lecture)
 *   makes repeats, retries and concurrent requests count a lecture once.
 * - Every database call is best effort. A failure here never affects marking.
 *
 * By Chirag Shetty.
 */

const enc = new TextEncoder();

/** Signed tokens last this long. Long enough for a big course. */
export const TOKEN_TTL_SECONDS = 12 * 60 * 60;
/** A single lecture longer than this is treated as bad data and not counted. */
export const MAX_LECTURE_SECONDS = 8 * 60 * 60;
/** How long /api/stats may reuse one database read inside the same Worker. */
const READ_CACHE_MS = 5000;

const HEX32 = /^[0-9a-f]{32}$/;

export function statsEnabled(env) {
  return !!env?.STATS_DB && typeof env.STATS_HMAC_SECRET === "string" && env.STATS_HMAC_SECRET.length >= 16;
}

/* ---------- HMAC helpers (Web Crypto: same code on Workers and Node) ---------- */

const keys = new Map();
function hmacKey(secret) {
  if (!keys.has(secret)) {
    keys.set(secret, crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]));
  }
  return keys.get(secret);
}

const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const toB64Url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function fromB64Url(text) {
  const pad = "=".repeat((4 - (text.length % 4)) % 4);
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** Stable, anonymous student id. Domain-separated so it can't be reused as a token signature. */
export async function studentId(secret, email) {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode("vtu-autopilot/student/v1:" + String(email).trim().toLowerCase()));
  return toHex(sig).slice(0, 32);
}

/** Signed proof that VTU accepted this student's login. Only the server can create one. */
export async function issueToken(secret, email, nowMs = Date.now()) {
  const payload = toB64Url(enc.encode(JSON.stringify({ s: await studentId(secret, email), e: Math.floor(nowMs / 1000) + TOKEN_TTL_SECONDS })));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode("vtu-autopilot/token/v1:" + payload));
  return payload + "." + toB64Url(sig);
}

/** Returns the student id for a valid, unexpired token, otherwise null. Never throws. */
export async function verifyToken(secret, token, nowMs = Date.now()) {
  try {
    if (typeof token !== "string" || token.length > 400) return null;
    const [payload, sig, extra] = token.split(".");
    if (!payload || !sig || extra !== undefined) return null;
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), fromB64Url(sig), enc.encode("vtu-autopilot/token/v1:" + payload));
    if (!ok) return null;
    const { s, e } = JSON.parse(new TextDecoder().decode(fromB64Url(payload)));
    if (!HEX32.test(s) || !Number.isFinite(e) || e * 1000 <= nowMs) return null;
    return s;
  } catch {
    return null;
  }
}

/**
 * Signed list of the lectures that were NOT complete on VTU when the student's run began.
 * Only lectures on this list can be counted, so lectures finished earlier are never counted,
 * while a lecture VTU accepts but only confirms on a retry still is.
 */
export async function issueBaseline(secret, student, course, pendingIds, nowMs = Date.now()) {
  const ids = [...new Set(pendingIds.map(String))].slice(0, 1000);
  const payload = toB64Url(enc.encode(JSON.stringify({ s: student, c: course, p: ids, e: Math.floor(nowMs / 1000) + TOKEN_TTL_SECONDS })));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode("vtu-autopilot/baseline/v1:" + payload));
  return payload + "." + toB64Url(sig);
}

/** Returns { student, pending:Set } for a valid baseline for this course, otherwise null. Never throws. */
export async function verifyBaseline(secret, token, course, nowMs = Date.now()) {
  try {
    if (typeof token !== "string" || token.length > 30000) return null;
    const [payload, sig, extra] = token.split(".");
    if (!payload || !sig || extra !== undefined) return null;
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), fromB64Url(sig), enc.encode("vtu-autopilot/baseline/v1:" + payload));
    if (!ok) return null;
    const { s, c, p, e } = JSON.parse(new TextDecoder().decode(fromB64Url(payload)));
    if (!HEX32.test(s) || c !== course || !Array.isArray(p) || !Number.isFinite(e) || e * 1000 <= nowMs) return null;
    return { student: s, pending: new Set(p.map(String)) };
  } catch {
    return null;
  }
}

/* ---------- recording ---------- */

/**
 * Count lectures that this request just completed.
 * rows: [{ lecture, seconds }] with seconds taken from VTU.
 * Returns true when the write was sent, false when there was nothing to write.
 * Throws on database errors; callers must catch.
 */
export async function recordImpact(db, { student, course, rows, now = Math.floor(Date.now() / 1000) }) {
  const valid = rows.filter(
    (r) => r && r.lecture !== undefined && r.lecture !== null && Number.isInteger(r.seconds) && r.seconds > 0 && r.seconds <= MAX_LECTURE_SECONDS
  );
  if (!HEX32.test(student) || !course || valid.length === 0) return false;

  const batch = crypto.randomUUID();
  const placeholders = valid.map(() => "(?,?,?,?,?,?)").join(",");
  const binds = valid.flatMap((r) => [student, course, String(r.lecture), r.seconds, batch, now]);
  const thisBatch = "SELECT 1 FROM lectures WHERE student = ?1 AND course = ?2 AND batch = ?3";

  // One transaction. Rows already counted earlier are ignored by the primary key,
  // so only genuinely new lectures reach the totals below.
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO totals (id, students, seconds, updated_at) VALUES (1, 0, 0, 0)"),
    db
      .prepare(`INSERT OR IGNORE INTO lectures (student, course, lecture, seconds, batch, counted_at) VALUES ${placeholders}`)
      .bind(...binds),
    db
      .prepare(
        `UPDATE totals SET
           students   = students + CASE WHEN EXISTS (SELECT 1 FROM students WHERE id = ?1) THEN 0 ELSE 1 END,
           seconds    = seconds + COALESCE((SELECT SUM(seconds) FROM lectures WHERE student = ?1 AND course = ?2 AND batch = ?3), 0),
           updated_at = ?4
         WHERE id = 1 AND EXISTS (${thisBatch})`
      )
      .bind(student, course, batch, now),
    db
      .prepare(`INSERT OR IGNORE INTO students (id, first_counted_at) SELECT ?1, ?4 WHERE EXISTS (${thisBatch})`)
      .bind(student, course, batch, now),
  ]);
  cache.delete(db);
  return true;
}

/* ---------- reading ---------- */

const cache = new WeakMap(); // db -> { at, data }

/** Aggregate totals. Throws if the database can't be read. */
export async function readStats(db, nowMs = Date.now()) {
  const hit = cache.get(db);
  if (hit && nowMs - hit.at < READ_CACHE_MS) return hit.data;
  const row = await db.prepare("SELECT students, seconds, updated_at FROM totals WHERE id = 1").first();
  const students = Number(row?.students) || 0;
  const seconds = Number(row?.seconds) || 0;
  const data = { students, seconds, hours: seconds / 3600, updatedAt: Number(row?.updated_at) || null };
  cache.set(db, { at: nowMs, data });
  return data;
}
