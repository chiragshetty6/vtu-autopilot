/**
 * A tiny fake of the VTU API, for local development and tests only.
 * Any email works with the password "correct-password". Each login gets its own
 * progress per course, so several students can use it at once. Any course slug
 * that starts with a number (like 1-social-networks or 2-data-structures) exists.
 * It mimics a course with weeks, flaky "retry" responses (first attempt only) and a zero-length lecture.
 *
 * Lecture N lasts (10 + N % 40) minutes and 30 seconds.
 */
import http from "node:http";

export const lectureSeconds = (id) => (10 + (id % 40)) * 60 + 30;

export function startMockVtu({ port = 0, lectures = 36, flaky = 0.35, lag = 0, preDone = [1, 2, 3] } = {}) {
  const sessions = new Map(); // cookie value -> Map(slug -> { done:Set, tries:Map })
  const weekOf = (i) => `Week ${Math.floor((i - 1) / 9) + 1}`;
  const all = Array.from({ length: lectures }, (_, k) => k + 1);
  const log = { progressPosts: 0 };

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      const p = url.pathname.replace(/^\/api\/v1/, "");
      const body = raw ? JSON.parse(raw) : {};

      if (p === "/auth/login") {
        if (body.password !== "correct-password") return send(res, 401, { message: "Invalid credentials." });
        const id = Buffer.from(String(body.email)).toString("base64url");
        if (!sessions.has(id)) sessions.set(id, new Map());
        return send(res, 200, { success: true, data: { name: "Test Student" } }, { "set-cookie": `vtu_session=${id}; Path=/; HttpOnly` });
      }
      const m0 = String(req.headers.cookie || "").match(/vtu_session=([^;]+)/);
      const courses = m0 && sessions.get(m0[1]);
      if (!courses) return send(res, 401, { message: "Unauthenticated" });
      const slugMatch = p.match(/^\/student\/my-courses\/(\d+-[\w-]+)/);
      if (!slugMatch) return send(res, 404, { message: "Not found" });
      const slug = slugMatch[1];
      if (!courses.has(slug)) courses.set(slug, { done: new Set(preDone), tries: new Map() });
      const state = courses.get(slug);

      if (p === `/student/my-courses/${slug}`) {
        const lessons = [];
        for (const id of all) {
          const name = weekOf(id);
          let l = lessons.find((x) => x.name === name);
          if (!l) lessons.push((l = { name, lectures: [] }));
          l.lectures.push({ id, title: `Lecture ${id}`, is_completed: state.done.has(id) });
        }
        return send(res, 200, { data: { title: slug.replace(/^\d+-/, "").replace(/-/g, " "), lessons } });
      }
      const m = p.match(/^\/student\/my-courses\/[\w-]+\/lectures\/(\d+)(\/progress)?$/);
      if (m) {
        const id = Number(m[1]);
        if (!m[2]) {
          const mins = Math.floor(lectureSeconds(id) / 60), secs = lectureSeconds(id) % 60;
          return send(res, 200, { data: { duration: id === 7 ? "" : `${mins}:${String(secs).padStart(2, "0")} mins` } });
        }
        log.progressPosts++;
        const n = (state.tries.get(id) || 0) + 1;
        state.tries.set(id, n);
        if (n === 1 && Math.random() < flaky) return send(res, 200, { data: { percent: 40, is_completed: false } });
        // "lag": VTU records the lecture as complete but answers "not complete" on the first try.
        if (n === 1 && Math.random() < lag) { state.done.add(id); return send(res, 200, { data: { percent: 40, is_completed: false } }); }
        state.done.add(id);
        return send(res, 200, { data: { percent: 100, is_completed: true } });
      }
      send(res, 404, { message: "Not found" });
    });
  });

  return new Promise((resolve) =>
    server.listen(port, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/api/v1`, sessions, log }))
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { url } = await startMockVtu({ port: 4010 });
  console.log("Mock VTU API on", url);
}
