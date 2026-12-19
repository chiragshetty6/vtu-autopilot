/**
 * VTU AUTOPILOT — Cloudflare Worker (Free plan compatible).
 *
 * Stateless by design: no Containers, Durable Objects, KV or queues. The browser
 * drives the job loop and every API call does a small, bounded amount of work:
 *
 *   POST /api/login   { email, password }                 -> { name, session, statsToken? }
 *   POST /api/course  { session, slug }                   -> { title, lectures[], statsBaseline? }
 *   POST /api/mark    { session, slug, lectures[], statsBaseline? } -> { results[], reauth, statsProof? }
 *   POST /api/finish  { session, slug, statsBaseline, proofs[] }     -> { counted }
 *   GET  /api/stats                                       -> { students, seconds, hours }
 *   GET  /api/health                                      -> { ok: true }
 *
 * Passwords are used for the single login call and are never stored or logged.
 * The optional Impact counters live in Cloudflare D1 (see src/stats.js). They are
 * best effort: if the database is missing or failing, everything else still works.
 *
 * By Chirag Shetty.
 */
import { login, getCourse, markBatch, lectureSeconds, VtuError, MAX_BATCH, DEFAULT_API } from "./vtu.js";
import { statsEnabled, issueToken, verifyToken, issueBaseline, verifyBaseline, issueProof, readProofs, recordImpact, readStats } from "./stats.js";

const MAX_BODY = 64 * 1024;
const SLUG = /^[\w-]{1,100}$/;

const json = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });

const fail = (message, status = 400, code = "bad_request") => json({ error: message, code }, status);

async function readJson(request) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_BODY) throw new VtuError("Request is too large.", { code: "bad_request" });
  const text = await request.text();
  if (text.length > MAX_BODY) throw new VtuError("Request is too large.", { code: "bad_request" });
  try {
    const body = JSON.parse(text || "{}");
    if (!body || typeof body !== "object") throw new Error();
    return body;
  } catch {
    throw new VtuError("Send a JSON body.", { code: "bad_request" });
  }
}

const isText = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max;

function statusFor(e) {
  switch (e.code) {
    case "bad_request": return 400;
    case "bad_credentials": return 401;
    case "session_expired": return 401;
    case "not_found": return 404;
    case "upstream_busy": return 503;
    default: return 502;
  }
}

/** Only allow calls made by this site's own pages (blocks cross-site abuse). */
function sameOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return true; // curl, server-to-server
  return origin === new URL(request.url).origin;
}

async function handle(request, env, path, ctx) {
  const base = env.VTU_API_BASE_URL || DEFAULT_API;

  if (path === "/api/health") return json({ ok: true, service: "vtu-autopilot" });
  if (path === "/api/stats") return stats(request, env);
  if (request.method !== "POST") return fail("Use POST.", 405, "method_not_allowed");
  if (!sameOrigin(request)) return fail("Cross-site calls are blocked.", 403, "forbidden");

  const body = await readJson(request);

  if (path === "/api/login") {
    const { email, password } = body;
    if (!isText(email, 100) || !isText(password, 128)) return fail("Enter your VTU email and password.");
    if (!email.includes("@") || email.startsWith("@")) return fail("That doesn't look like an email address.");
    const { name, session } = await login({ email, password }, { base });
    if (!session) throw new VtuError("VTU signed you in but sent no session.", { code: "upstream_error" });
    return json({ name, session, statsToken: await statsToken(env, email) });
  }

  const { session, slug } = body;
  if (!isText(session, 4096)) return fail("Sign in again.", 401, "session_expired");
  if (!isText(slug, 100) || !SLUG.test(slug)) {
    return fail("Course slug can only use letters, numbers, hyphens and underscores.");
  }

  if (path === "/api/course") {
    const course = await getCourse(session, slug, { base });
    // Optional: a signed note of which lectures are not yet complete, used later to count only new work.
    const student = statsEnabled(env) ? await verifyToken(env.STATS_HMAC_SECRET, body.statsToken) : null;
    if (student) {
      try {
        const pending = course.lectures.filter((l) => !l.done).map((l) => l.id);
        course.statsBaseline = await issueBaseline(env.STATS_HMAC_SECRET, student, slug, pending);
      } catch {}
    }
    return json(course);
  }

  if (path === "/api/mark") {
    const { lectures } = body;
    if (!Array.isArray(lectures) || lectures.length === 0 || lectures.length > MAX_BATCH) {
      return fail(`Send between 1 and ${MAX_BATCH} lectures.`);
    }
    const clean = lectures.map((l) => ({
      id: typeof l?.id === "number" || typeof l?.id === "string" ? l.id : null,
      duration: Number.isFinite(l?.duration) ? l.duration : undefined,
    }));
    if (clean.some((l) => l.id === null)) return fail("Each lecture needs an id.");

    // Impact counting is optional and never changes how marking works. Here we only hand back
    // a signed note of the lecture lengths VTU just confirmed; the course is credited at the end.
    const out = await markBatch(session, slug, clean, { base });
    const baseline = statsEnabled(env) ? await verifyBaseline(env.STATS_HMAC_SECRET, body.statsBaseline, slug) : null;
    if (baseline) {
      try {
        const entries = out.results
          .filter((r) => baseline.pending.has(String(r.id)) && ((r.status === "done" && r.duration > 0) || (r.status === "skip" && !r.duration)))
          .map((r) => [r.id, r.status === "done" ? r.duration : 0]);
        if (entries.length) out.statsProof = await issueProof(env.STATS_HMAC_SECRET, baseline.student, slug, entries);
      } catch {}
    }
    return json(out);
  }

  if (path === "/api/finish") return json(await finish(env, session, slug, body, base));

  return fail("Not found.", 404, "not_found");
}

/** Signed proof of a successful login, used later to count this student once. */
async function statsToken(env, email) {
  if (!statsEnabled(env)) return undefined;
  try {
    return await issueToken(env.STATS_HMAC_SECRET, email);
  } catch {
    return undefined;
  }
}

/** Lecture details fetched per /api/finish call, so the call stays under the 50 subrequest limit. */
const FINISH_FETCHES = 30;

/**
 * Credit a finished course, once per student. Counts only when every lecture on VTU is
 * complete and this run completed at least one of them. The total is the sum of lecture
 * lengths read from VTU by the server (the browser only carries signed notes of them).
 * Always answers 200; { counted:false } never blocks the person's work.
 */
async function finish(env, session, slug, body, base) {
  const no = (reason, extra = {}) => ({ counted: false, reason, ...extra });
  if (!statsEnabled(env)) return no("disabled");
  const baseline = await verifyBaseline(env.STATS_HMAC_SECRET, body.statsBaseline, slug);
  if (!baseline) return no("no_baseline");

  const known = await readProofs(env.STATS_HMAC_SECRET, body.proofs, baseline.student, slug);
  let course;
  try {
    course = await getCourse(session, slug, { base });
  } catch (e) {
    return no(e instanceof VtuError && e.code === "session_expired" ? "session_expired" : "vtu_unavailable");
  }
  // This run must have completed something, and nothing may be left incomplete (unless VTU lists no video for it).
  const touched = [...known].filter(([id, secs]) => secs > 0 && baseline.pending.has(id)).length;
  if (!touched) return no("nothing_new");
  const open = course.lectures.filter((l) => !l.done && !known.has(String(l.id)));
  if (open.length) return no("incomplete", { left: open.length });

  // Lectures finished before this run have no note yet: read their lengths from VTU now.
  const missing = course.lectures.filter((l) => !known.has(String(l.id)));
  const batch = missing.slice(0, FINISH_FETCHES);
  const fetched = [];
  const got = await Promise.all(
    batch.map(async (l, i) => {
      if (i > 0) await new Promise((r) => setTimeout(r, i * 60));
      try {
        return [l.id, await lectureSeconds(session, slug, l.id, { base })];
      } catch {
        return null;
      }
    })
  );
  for (const g of got) if (g) { fetched.push(g); known.set(String(g[0]), g[1]); }
  if (missing.length > batch.length || fetched.length < batch.length) {
    const proof = fetched.length ? await issueProof(env.STATS_HMAC_SECRET, baseline.student, slug, fetched) : undefined;
    return no("more_needed", { need: course.lectures.filter((l) => !known.has(String(l.id))).length, statsProof: proof });
  }

  const rows = course.lectures.map((l) => ({ lecture: l.id, seconds: known.get(String(l.id)) })).filter((r) => r.seconds > 0);
  // One attempt plus one retry. This is awaited, not left to run after the response, so a failure is visible.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await recordImpact(env.STATS_DB, { student: baseline.student, course: slug, rows });
      return { counted: true, seconds: rows.reduce((n, r) => n + r.seconds, 0) };
    } catch (e) {
      console.error("impact_record_failed", e?.message || "unknown");
    }
  }
  return no("stats_unavailable");
}

async function stats(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") return fail("Use GET.", 405, "method_not_allowed");
  if (!env.STATS_DB) return json({ available: false }, 503);
  try {
    const { students, seconds, hours, updatedAt } = await readStats(env.STATS_DB);
    return json({ available: true, students, seconds, hours, updatedAt });
  } catch (e) {
    console.error("impact_read_failed", e?.message || "unknown");
    return json({ available: false }, 503);
  }
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (!(path === "/api" || path.startsWith("/api/"))) return env.ASSETS.fetch(request);
    try {
      return await handle(request, env, path, ctx);
    } catch (e) {
      if (e instanceof VtuError) return fail(e.message, statusFor(e), e.code);
      return fail("Something went wrong on our side. Try again.", 500, "internal");
    }
  },
};
