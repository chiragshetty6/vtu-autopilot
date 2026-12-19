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

async function seal(secret, domain, obj) {
  const payload = toB64Url(enc.encode(JSON.stringify(obj)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(domain + payload));
  return payload + "." + toB64Url(sig);
}

async function unseal(secret, domain, token, maxLen, nowMs) {
  try {
    if (typeof token !== "string" || token.length > maxLen) return null;
    const [payload, sig, extra] = token.split(".");
    if (!payload || !sig || extra !== undefined) return null;
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), fromB64Url(sig), enc.encode(domain + payload));
    if (!ok) return null;
    const obj = JSON.parse(new TextDecoder().decode(fromB64Url(payload)));
    if (!Number.isFinite(obj.e) || obj.e * 1000 <= nowMs || !HEX32.test(obj.s)) return null;
    return obj;
  } catch {
    return null;
  }
}

const expiry = (nowMs) => Math.floor(nowMs / 1000) + TOKEN_TTL_SECONDS;

/**
 * Signed list of the lectures that were NOT complete on VTU when the student's run began.
 * A course is only credited if this run actually completed some of them.
 */
export async function issueBaseline(secret, student, course, pendingIds, nowMs = Date.now()) {
  const p = [...new Set(pendingIds.map(String))].slice(0, 1000);
  return seal(secret, "vtu-autopilot/baseline/v1:", { s: student, c: course, p, e: expiry(nowMs) });
}

/** Returns { student, pending:Set } for a valid baseline for this course, otherwise null. Never throws. */
export async function verifyBaseline(secret, token, course, nowMs = Date.now()) {
  const o = await unseal(secret, "vtu-autopilot/baseline/v1:", token, 30000, nowMs);
  if (!o || o.c !== course || !Array.isArray(o.p)) return null;
  return { student: o.s, pending: new Set(o.p.map(String)) };
}

/**
 * Signed lecture lengths read from VTU by the server. The browser carries them to the end of
 * the run but can't change them. entries: [[lectureId, seconds]], seconds 0 = VTU lists no video.
 */
export async function issueProof(secret, student, course, entries, nowMs = Date.now()) {
  const r = entries.slice(0, 1000).map(([id, secs]) => [String(id), Math.max(0, Math.floor(secs))]);
  return seal(secret, "vtu-autopilot/proof/v1:", { s: student, c: course, r, e: expiry(nowMs) });
}

/** Merges valid proofs for this student and course into Map(lectureId -> seconds). */
export async function readProofs(secret, tokens, student, course, nowMs = Date.now()) {
  const out = new Map();
  if (!Array.isArray(tokens)) return out;
  for (const t of tokens.slice(0, 120)) {
    const o = await unseal(secret, "vtu-autopilot/proof/v1:", t, 30000, nowMs);
    if (!o || o.s !== student || o.c !== course || !Array.isArray(o.r)) continue;
    for (const [id, secs] of o.r) if (Number.isInteger(secs) && secs >= 0) out.set(String(id), secs);
  }
  return out;
}

/* ---------- recording ---------- */

/**
 * Credit a finished course: every lecture's VTU length, once per student and course.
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
  const thisBatch = "SELECT 1 FROM lectures WHERE student = ?1 AND course = ?2 AND batch = ?3";
  // D1 allows 100 bound values per statement: 16 rows x 6 values stays under it.
  const inserts = [];
  for (let i = 0; i < valid.length; i += 16) {
    const part = valid.slice(i, i + 16);
    inserts.push(
      db
        .prepare(`INSERT OR IGNORE INTO lectures (student, course, lecture, seconds, batch, counted_at) VALUES ${part.map(() => "(?,?,?,?,?,?)").join(",")}`)
        .bind(...part.flatMap((r) => [student, course, String(r.lecture), r.seconds, batch, now]))
    );
  }

  // One transaction. Rows already counted earlier are ignored by the primary key,
  // so only genuinely new lectures reach the totals below.
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO totals (id, students, seconds, updated_at) VALUES (1, 0, 0, 0)"),
    ...inserts,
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
