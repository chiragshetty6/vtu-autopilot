/**
 * VTU Navigator — Cloudflare Worker (Free plan compatible).
 *
 * Stateless by design: no Containers, Durable Objects, KV or queues. The browser
 * drives the job loop and every API call does a small, bounded amount of work:
 *
 *   POST /api/login   { email, password }                 -> { name, session }
 *   POST /api/course  { session, slug }                   -> { title, lectures[] }
 *   POST /api/mark    { session, slug, lectures[] }       -> { results[], reauth }
 *   GET  /api/health                                      -> { ok: true }
 *
 * Passwords are used for the single login call and are never stored or logged.
 *
 * Original VTU Autopilot by Vikas Bhat D (MIT). Redesign and Workers port by
 * Chirag Shetty.
 */
import { login, getCourse, markBatch, VtuError, MAX_BATCH, DEFAULT_API } from "./vtu.js";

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

async function handle(request, env, path) {
  const base = env.VTU_API_BASE_URL || DEFAULT_API;

  if (path === "/api/health") return json({ ok: true, service: "vtu-navigator" });
  if (request.method !== "POST") return fail("Use POST.", 405, "method_not_allowed");
  if (!sameOrigin(request)) return fail("Cross-site calls are blocked.", 403, "forbidden");

  const body = await readJson(request);

  if (path === "/api/login") {
    const { email, password } = body;
    if (!isText(email, 100) || !isText(password, 128)) return fail("Enter your VTU email and password.");
    if (!email.includes("@") || email.startsWith("@")) return fail("That doesn't look like an email address.");
    const { name, session } = await login({ email, password }, { base });
    if (!session) throw new VtuError("VTU signed you in but sent no session.", { code: "upstream_error" });
    return json({ name, session });
  }

  const { session, slug } = body;
  if (!isText(session, 4096)) return fail("Sign in again.", 401, "session_expired");
  if (!isText(slug, 100) || !SLUG.test(slug)) {
    return fail("Course slug can only use letters, numbers, hyphens and underscores.");
  }

  if (path === "/api/course") {
    return json(await getCourse(session, slug, { base }));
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
    return json(await markBatch(session, slug, clean, { base }));
  }

  return fail("Not found.", 404, "not_found");
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (!(path === "/api" || path.startsWith("/api/"))) return env.ASSETS.fetch(request);
    try {
      return await handle(request, env, path);
    } catch (e) {
      if (e instanceof VtuError) return fail(e.message, statusFor(e), e.code);
      return fail("Something went wrong on our side. Try again.", 500, "internal");
    }
  },
};
