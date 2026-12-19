import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/worker.js";
import { parseDuration, mergeCookies, MAX_BATCH } from "../src/vtu.js";
import { startMockVtu } from "../scripts/mock-vtu.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const ASSETS = { fetch: () => new Response("asset") };

const post = (env, p, body, headers = {}) =>
  worker.fetch(
    new Request("https://site.test" + p, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }),
    env
  );

test("parseDuration handles VTU formats", () => {
  assert.equal(parseDuration("12:30 mins"), 750);
  assert.equal(parseDuration("01:02:03"), 3723);
  assert.equal(parseDuration(""), 0);
  assert.equal(parseDuration("abc"), 0);
  assert.equal(parseDuration(undefined), 0);
});

test("mergeCookies keeps, updates and expires cookies", () => {
  assert.equal(mergeCookies("", ["a=1; Path=/; HttpOnly", "b=2"]), "a=1; b=2");
  assert.equal(mergeCookies("a=1; b=2", ["a=9"]), "a=9; b=2");
  assert.equal(mergeCookies("a=1; b=2", ["a=; Max-Age=0"]), "b=2");
});

test("non-API paths are served from static assets", async () => {
  const res = await worker.fetch(new Request("https://site.test/"), { ASSETS });
  assert.equal(await res.text(), "asset");
});

test("health endpoint and method/origin guards", async () => {
  const env = { ASSETS };
  const ok = await worker.fetch(new Request("https://site.test/api/health"), env);
  assert.deepEqual(await ok.json(), { ok: true, service: "vtu-autopilot" });
  const get = await worker.fetch(new Request("https://site.test/api/login"), env);
  assert.equal(get.status, 405);
  const cross = await post(env, "/api/login", { email: "a@b.c", password: "x" }, { origin: "https://evil.test" });
  assert.equal(cross.status, 403);
});

test("input validation", async () => {
  const env = { ASSETS };
  assert.equal((await post(env, "/api/login", { email: "nope", password: "x" })).status, 400);
  assert.equal((await post(env, "/api/login", {})).status, 400);
  assert.equal((await post(env, "/api/course", { session: "s", slug: "../etc" })).status, 400);
  assert.equal((await post(env, "/api/course", { slug: "ok" })).status, 401);
  const tooMany = Array.from({ length: MAX_BATCH + 1 }, (_, i) => ({ id: i }));
  assert.equal((await post(env, "/api/mark", { session: "s", slug: "ok", lectures: tooMany })).status, 400);
  const bad = await worker.fetch(new Request("https://site.test/api/login", { method: "POST", body: "{nope" }), env);
  assert.equal(bad.status, 400);
});

test("full flow against a mock VTU: login, course, mark with retries", async () => {
  const mock = await startMockVtu({ lectures: 20, flaky: 1 });
  try {
    const env = { ASSETS, VTU_API_BASE_URL: mock.url };

    const wrong = await post(env, "/api/login", { email: "a@b.c", password: "bad" });
    assert.equal(wrong.status, 401);
    assert.equal((await wrong.json()).code, "bad_credentials");

    const { name, session } = await (await post(env, "/api/login", { email: "a@b.c", password: "correct-password" })).json();
    assert.equal(name, "Test Student");
    assert.match(session, /vtu_session=/);

    const missing = await post(env, "/api/course", { session, slug: "no-such-course" });
    assert.equal(missing.status, 404);

    const course = await (await post(env, "/api/course", { session, slug: "1-social-networks" })).json();
    assert.equal(course.title, "social networks");
    assert.equal(course.lectures.length, 20);
    assert.equal(course.lectures.filter((l) => l.done).length, 3);

    const ids = course.lectures.filter((l) => !l.done).map((l) => ({ id: l.id }));
    let pending = ids.slice(0, MAX_BATCH);
    const first = await (await post(env, "/api/mark", { session, slug: "1-social-networks", lectures: pending })).json();
    // flaky=1 means every first attempt is answered "not complete yet"
    assert.ok(first.results.every((r) => r.status === "retry" || r.status === "skip"));
    const second = await (await post(env, "/api/mark", {
      session, slug: "1-social-networks",
      lectures: first.results.filter((r) => r.status === "retry").map((r) => ({ id: r.id, duration: r.duration })),
    })).json();
    assert.ok(second.results.every((r) => r.status === "done"));

    const expired = await post(env, "/api/course", { session: "vtu_session=wrong", slug: "1-social-networks" });
    assert.equal(expired.status, 401);
    assert.equal((await expired.json()).code, "session_expired");
  } finally {
    mock.server.close();
  }
});

test("zero-length lectures are skipped, not retried forever", async () => {
  const mock = await startMockVtu({ lectures: 10, flaky: 0 });
  try {
    const env = { ASSETS, VTU_API_BASE_URL: mock.url };
    const { session } = await (await post(env, "/api/login", { email: "a@b.c", password: "correct-password" })).json();
    const r = await (await post(env, "/api/mark", { session, slug: "1-social-networks", lectures: [{ id: 7 }] })).json();
    assert.equal(r.results[0].status, "skip");
  } finally {
    mock.server.close();
  }
});

test("project is free-plan friendly: only D1 is used, no containers or paid bindings", () => {
  const cfg = read("wrangler.jsonc");
  for (const word of ["containers", "durable_objects", "kv_namespaces", "queues", "r2_buckets"]) {
    assert.ok(!cfg.includes(word), word);
  }
  assert.match(cfg, /"main": "src\/worker\.js"/);
  assert.match(cfg, /"name": "vtu-autopilot"/);
  assert.match(cfg, /"binding": "STATS_DB"/);
  assert.match(cfg, /"database_name": "vtu-autopilot-stats"/);
  assert.match(cfg, /"database_id": "20996d7e-a35f-47f4-9087-251a04c0e2cf"/);
  assert.ok(!fs.existsSync(path.join(root, "Dockerfile")));
});

test("branding and attribution", () => {
  for (const p of ["public/index.html", "README.md", "package.json", "src/worker.js", "src/vtu.js"]) {
    assert.match(read(p), /Chirag Shetty/, p);
  }
  assert.ok(!fs.existsSync(path.join(root, "NOTICE.md")));
});

test("UI uses safe text insertion and no eval", () => {
  const html = read("public/index.html");
  assert.ok(!/eval\(|document\.write|new Function/.test(html));
  assert.match(html, /textContent/);
  for (const id of ["form", "email", "password", "slug", "start", "stop", "weeks", "log", "status"]) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
});

test("dark mode: follows the system, has a saved toggle, and no stray hard-coded colours", () => {
  const html = read("public/index.html");
  assert.match(html, /prefers-color-scheme:\s*dark/);
  assert.match(html, /:root\[data-theme="dark"\]/);
  assert.match(html, /name="color-scheme" content="light dark"/);
  assert.match(html, /id="theme"/);
  const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
  const outsideTokens = css.split("\n").filter((l) => !/^\s*--|^\s*:root|^\s*@media\(prefers-color-scheme|^\s*\}/.test(l));
  assert.ok(!outsideTokens.join("\n").match(/#[0-9a-f]{3,8}\b/i), "colours belong in theme variables");
});

test("page explains what to do when lectures are skipped or not marked", () => {
  const html = read("public/index.html");
  assert.match(html, /If some lectures are skipped or not marked/);
  assert.match(html, /Run it again 2 or 3 times/);
  assert.match(html, /bug on the VTU website/);
  assert.match(html, /watch the missed lectures manually/);
});

test("page tells people to keep the tab open and shows who is logged in", () => {
  const html = read("public/index.html");
  assert.match(html, /Don't close this tab or the browser until the work is done/);
  assert.match(html, /Logged in as <strong id="whoname">/);
  assert.match(html, /beforeunload/);
  assert.ok(html.indexOf('id="whoami"') > html.indexOf('id="start"'), "login line sits after the start button");
});

test("page shows the live Impact counters with a fallback and the Search Console tag", () => {
  const html = read("public/index.html");
  assert.match(html, /The AUTOPILOT Impact/);
  assert.match(html, /Less clicking\. More living\./);
  assert.match(html, /Students Relieved/);
  assert.match(html, /Hours Saved/);
  assert.match(html, /independently verified personal time saved/);
  assert.match(html, /Live stats are temporarily unavailable/);
  assert.match(html, /\/api\/stats/);
  assert.match(html, /prefers-reduced-motion/);
  assert.match(html, /name="google-site-verification"/);
  assert.ok(html.indexOf("The AUTOPILOT Impact") > html.indexOf("<h1"), "counters sit below the main heading");
  assert.ok(!/duration/.test(html.slice(html.indexOf("/api/mark"), html.indexOf("/api/mark") + 400)), "client never sends durations");
});
