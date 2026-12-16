/**
 * A tiny fake of the VTU API, for local development and tests only.
 * It mimics the login cookie, a course with weeks, flaky "retry" responses and
 * a zero-length lecture, so the UI can be exercised without a real account.
 */
import http from "node:http";

export function startMockVtu({ port = 0, lectures = 36, flaky = 0.35 } = {}) {
  const done = new Set([1, 2, 3]);
  const tries = new Map();
  const weekOf = (i) => `Week ${Math.floor((i - 1) / 9) + 1}`;
  const all = Array.from({ length: lectures }, (_, k) => k + 1);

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
        return send(res, 200, { success: true, data: { name: "Test Student" } }, { "set-cookie": "vtu_session=abc123; Path=/; HttpOnly" });
      }
      if (!String(req.headers.cookie || "").includes("vtu_session=abc123")) return send(res, 401, { message: "Unauthenticated" });

      if (p === "/student/my-courses/1-social-networks") {
        const lessons = [];
        for (const id of all) {
          const name = weekOf(id);
          let l = lessons.find((x) => x.name === name);
          if (!l) lessons.push((l = { name, lectures: [] }));
          l.lectures.push({ id, title: `Lecture ${id}`, is_completed: done.has(id) });
        }
        return send(res, 200, { data: { title: "Social Networks", lessons } });
      }
      const m = p.match(/^\/student\/my-courses\/1-social-networks\/lectures\/(\d+)(\/progress)?$/);
      if (m) {
        const id = Number(m[1]);
        if (!m[2]) return send(res, 200, { data: { duration: id === 7 ? "" : `00:${String(10 + (id % 40)).padStart(2, "0")} mins` } });
        const n = (tries.get(id) || 0) + 1;
        tries.set(id, n);
        if (n === 1 && Math.random() < flaky) return send(res, 200, { data: { percent: 40, is_completed: false } });
        done.add(id);
        return send(res, 200, { data: { percent: 100, is_completed: true } });
      }
      send(res, 404, { message: "Not found" });
    });
  });

  return new Promise((resolve) =>
    server.listen(port, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/api/v1`, done }))
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { url } = await startMockVtu({ port: 4010 });
  console.log("Mock VTU API on", url);
}
