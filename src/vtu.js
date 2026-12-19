/**
 * VTU client — small, dependency-free and fetch-based, so the exact same code
 * runs inside a Cloudflare Worker, in Node 18+ (CLI) and in tests.
 *
 * By Chirag Shetty.
 */

export const DEFAULT_API = "https://online.vtu.ac.in/api/v1";

/**
 * Lectures handled by one markBatch() call. Each lecture costs at most two
 * upstream requests (duration lookup + progress), and the Workers Free plan
 * allows 50 external subrequests per invocation, so 16 * 2 = 32 stays safe.
 */
export const MAX_BATCH = 16;

const USER_AGENT = "VTU-Autopilot/4.0 (+https://github.com/chiragshetty6/vtu-autopilot)";

export class VtuError extends Error {
  /**
   * @param {string} message  Safe to show to the user.
   * @param {{code?: string, status?: number}} [opts]
   *   code: bad_credentials | session_expired | not_found | upstream_busy |
   *         upstream_error | bad_request
   */
  constructor(message, { code = "upstream_error", status = 0 } = {}) {
    super(message);
    this.name = "VtuError";
    this.code = code;
    this.status = status;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** "01:02:03 mins" | "12:30" -> seconds. Unknown formats -> 0. */
export function parseDuration(value) {
  if (!value || typeof value !== "string") return 0;
  const parts = value.replace(/mins?/i, "").trim().split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

/**
 * Merge Set-Cookie headers into a single `Cookie` header value. VTU is one
 * host, so name=value pairs are all we need; cookies VTU expires are dropped.
 */
export function mergeCookies(existing, setCookies) {
  const jar = new Map();
  for (const part of String(existing || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) jar.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  for (const raw of setCookies || []) {
    const [pair, ...attrs] = String(raw).split(";");
    const i = pair.indexOf("=");
    if (i < 1) continue;
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    const maxAge = attrs.find((a) => /^\s*max-age=/i.test(a));
    const expires = attrs.find((a) => /^\s*expires=/i.test(a));
    const expired =
      value === "" ||
      (maxAge && Number(maxAge.split("=")[1]) <= 0) ||
      (expires && Date.parse(expires.slice(expires.indexOf("=") + 1)) < Date.now());
    if (expired) jar.delete(name);
    else jar.set(name, value);
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

function messageFrom(data) {
  const m = data?.message ?? data?.errors?.[0];
  return typeof m === "string" && m.length < 300 ? m : null;
}

async function call(base, path, { method = "GET", session = "", body, auth = false, timeoutMs = 15000 } = {}) {
  let res;
  try {
    res = await fetch(base + path, {
      method,
      redirect: "manual",
      headers: {
        accept: "application/json",
        "user-agent": USER_AGENT,
        ...(body ? { "content-type": "application/json" } : {}),
        ...(session ? { cookie: session } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new VtuError("Could not reach VTU. Try again in a moment.", { code: "upstream_busy" });
  }

  const data = await res.json().catch(() => null);
  if (res.ok) return { res, data };

  const s = res.status;
  const msg = messageFrom(data);
  if (auth && (s === 400 || s === 401 || s === 403 || s === 422)) {
    throw new VtuError(msg || "VTU rejected that email and password.", { code: "bad_credentials", status: s });
  }
  if (s === 401 || s === 419 || s === 403 || (s >= 300 && s < 400)) {
    throw new VtuError("Your VTU session expired.", { code: "session_expired", status: s });
  }
  if (s === 404) throw new VtuError(msg || "VTU could not find that.", { code: "not_found", status: s });
  if (s === 429 || s >= 500) {
    throw new VtuError("VTU is busy right now.", { code: "upstream_busy", status: s });
  }
  throw new VtuError(msg || `VTU answered with an unexpected error (${s}).`, { code: "upstream_error", status: s });
}

/** Sign in. Returns the display name and an opaque session (cookie string). */
export async function login({ email, password }, { base = DEFAULT_API } = {}) {
  const { res, data } = await call(base, "/auth/login", { method: "POST", body: { email, password }, auth: true });
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  return {
    name: typeof data?.data?.name === "string" ? data.data.name : "student",
    session: mergeCookies("", cookies),
  };
}

/** Course title plus every lecture, flattened and tagged with its week. */
export async function getCourse(session, slug, { base = DEFAULT_API } = {}) {
  let result;
  try {
    result = await call(base, `/student/my-courses/${encodeURIComponent(slug)}`, { session });
  } catch (e) {
    if (e instanceof VtuError && e.code === "not_found") {
      throw new VtuError("Course not found. Check the course slug.", { code: "not_found", status: 404 });
    }
    throw e;
  }
  const d = result.data?.data;
  if (!d || typeof d !== "object") {
    throw new VtuError("VTU sent a course we could not read.", { code: "upstream_error" });
  }
  const lectures = [];
  for (const lesson of d.lessons || []) {
    for (const lec of lesson.lectures || []) {
      lectures.push({
        id: lec.id,
        title: String(lec.title ?? "Untitled lecture"),
        week: String(lesson.name ?? "Lessons"),
        done: lec.is_completed === true,
      });
    }
  }
  return { title: String(d.title ?? slug), lectures };
}

/** A lecture's length in seconds, as VTU reports it (0 when VTU lists none). */
export async function lectureSeconds(session, slug, id, { base = DEFAULT_API } = {}) {
  const { data } = await call(base, `/student/my-courses/${encodeURIComponent(slug)}/lectures/${encodeURIComponent(id)}`, { session });
  return parseDuration(data?.data?.duration);
}

async function markLecture(session, slug, lec, base) {
  const id = lec.id;
  const lectureUrl = `/student/my-courses/${encodeURIComponent(slug)}/lectures/${encodeURIComponent(id)}`;
  try {
    // The duration always comes from VTU itself. A duration sent by the browser is
    // ignored, so it can't change what is sent to VTU or counted in the stats.
    const { data: detail } = await call(base, lectureUrl, { session });
    const secs = parseDuration(detail?.data?.duration);
    if (!secs) {
      return { id, status: "skip", duration: 0, reason: "VTU lists no video time for this lecture" };
    }
    const { data } = await call(base, `${lectureUrl}/progress`, {
      method: "POST",
      session,
      body: { current_time_seconds: secs, total_duration_seconds: secs, seconds_just_watched: secs },
    });
    const { percent, is_completed } = data?.data ?? {};
    return percent === 100 && is_completed
      ? { id, status: "done", duration: secs }
      : { id, status: "retry", duration: secs };
  } catch (e) {
    if (e instanceof VtuError && e.code === "session_expired") return { id, status: "reauth" };
    return { id, status: "retry" };
  }
}

/**
 * Send one progress update for up to MAX_BATCH lectures.
 * Statuses: done | skip | retry. `reauth: true` means the session expired and
 * the caller should sign in again before the next call.
 */
export async function markBatch(session, slug, lectures, { base = DEFAULT_API, stagger = 120 } = {}) {
  if (lectures.length > MAX_BATCH) {
    throw new VtuError(`At most ${MAX_BATCH} lectures per call.`, { code: "bad_request" });
  }
  let reauth = false;
  const results = await Promise.all(
    lectures.map(async (lec, i) => {
      if (i > 0 && stagger > 0) await sleep(i * stagger);
      const r = await markLecture(session, slug, lec, base);
      if (r.status === "reauth") {
        reauth = true;
        return { id: lec.id, status: "retry" };
      }
      return r;
    })
  );
  return { results, reauth };
}
