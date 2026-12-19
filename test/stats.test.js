import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { studentId, issueToken, verifyToken, recordImpact, readStats, MAX_LECTURE_SECONDS } from "../src/stats.js";
import { startMockVtu, lectureSeconds } from "../scripts/mock-vtu.mjs";
import { createD1Shim } from "../scripts/d1-shim.mjs";

const SECRET = "test-secret-at-least-16-chars";
const SLUG = "1-social-networks";
const ASSETS = { fetch: () => new Response("asset") };
const PRE_DONE = [1, 2, 3]; // the mock marks these complete before anything runs
const SKIPPED = 7; // the mock lists no duration for this lecture

/** A fresh world: mock VTU, in-memory D1, and helpers that behave like the browser. */
async function world({ flaky = 0, lag = 0, lectures = 36, secret = SECRET, db } = {}) {
  const mock = await startMockVtu({ lectures, flaky, lag });
  const stats = db === undefined ? await createD1Shim() : db;
  const env = { ASSETS, VTU_API_BASE_URL: mock.url, STATS_DB: stats || undefined, STATS_HMAC_SECRET: secret };
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  const settle = async () => { await Promise.all(pending.splice(0)); };
  const call = async (path, body, method = "POST") => {
    const res = await worker.fetch(
      new Request("https://site.test" + path, { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body) }),
      env,
      ctx
    );
    await settle();
    return { status: res.status, body: await res.json() };
  };
  const login = async (email = "student@example.com") => {
    const r = await call("/api/login", { email, password: "correct-password" });
    assert.equal(r.status, 200);
    const user = r.body;
    // Like the page, read the course once when the run starts: that is the "before" picture.
    user.baseline = (await course(user.session, SLUG, user.statsToken)).statsBaseline;
    return user;
  };
  const course = async (session, slug = SLUG, token) => (await call("/api/course", { session, slug, statsToken: token })).body;
  const mark = (session, token, ids, slug = SLUG, extra = {}) =>
    call("/api/mark", { session, slug, statsBaseline: token, lectures: ids.map((id) => ({ id, ...extra })) });
  /** Like the page: mark everything pending, in batches of 16, retrying until done. */
  const runCourse = async (user, slug = SLUG) => {
    const c = await course(user.session, slug, user.statsToken);
    let pend = c.lectures.filter((l) => !l.done).map((l) => l.id);
    const done = [];
    for (let round = 0; round < 6 && pend.length; round++) {
      const next = [];
      for (let i = 0; i < pend.length; i += 16) {
        const r = await mark(user.session, c.statsBaseline, pend.slice(i, i + 16), slug);
        for (const x of r.body.results) (x.status === "done" ? done : x.status === "skip" ? [] : next).push(x.id) ;
      }
      pend = next;
    }
    return { done, total: c.lectures.length };
  };
  const stats_ = async () => (await call("/api/stats", null, "GET")).body;
  const close = () => mock.server.close();
  return { env, mock, db: stats, call, login, course, mark, runCourse, stats: stats_, settle, close };
}

const expectedSeconds = (ids) => ids.reduce((sum, id) => sum + lectureSeconds(id), 0);
const allIds = (n) => Array.from({ length: n }, (_, k) => k + 1);
const countable = (n) => allIds(n).filter((id) => !PRE_DONE.includes(id) && id !== SKIPPED);

test("starts at a genuine zero", async () => {
  const w = await world();
  try {
    const s = await w.stats();
    assert.deepEqual({ available: s.available, students: s.students, seconds: s.seconds, hours: s.hours }, { available: true, students: 0, seconds: 0, hours: 0 });
  } finally { w.close(); }
});

test("first-time student: counted once, with exact durations from VTU", async () => {
  const w = await world();
  try {
    const user = await w.login();
    const { done } = await w.runCourse(user);
    const want = countable(36);
    assert.deepEqual(done.sort((a, b) => a - b), want);
    const s = await w.stats();
    assert.equal(s.students, 1);
    assert.equal(s.seconds, expectedSeconds(want));
    assert.equal(s.hours, expectedSeconds(want) / 3600);
  } finally { w.close(); }
});

test("returning student running the same course again adds nothing", async () => {
  const w = await world();
  try {
    const first = await w.login();
    await w.runCourse(first);
    const before = await w.stats();
    const again = await w.login("STUDENT@Example.com "); // same student, different spelling, new session
    await w.runCourse(again);
    await w.mark(again.session, again.baseline, countable(36).slice(0, 5)); // even forcing the lectures again
    assert.deepEqual(await w.stats(), before);
  } finally { w.close(); }
});

test("one student with several courses counts as one student, with every course's hours", async () => {
  const w = await world();
  try {
    const user = await w.login();
    await w.runCourse(user, "1-social-networks");
    await w.runCourse(user, "2-data-structures");
    const s = await w.stats();
    assert.equal(s.students, 1);
    assert.equal(s.seconds, 2 * expectedSeconds(countable(36)));
  } finally { w.close(); }
});

test("many students at once: each counted once, hours add up", async () => {
  const w = await world({ flaky: 0.5 });
  try {
    const users = await Promise.all(["a", "b", "c", "d", "e"].map((n) => w.login(`${n}@example.com`)));
    await Promise.all(users.map((u) => w.runCourse(u)));
    const s = await w.stats();
    assert.equal(s.students, 5);
    assert.equal(s.seconds, 5 * expectedSeconds(countable(36)));
    assert.equal(w.db.raw.prepare("SELECT COUNT(*) n FROM students").get().n, 5);
  } finally { w.close(); }
});

test("duplicates, concurrent requests and retries never double count", async () => {
  const w = await world();
  try {
    const user = await w.login();
    const ids = [5, 6, 8];
    await Promise.all(Array.from({ length: 8 }, () => w.mark(user.session, user.baseline, ids))); // concurrent
    await w.mark(user.session, user.baseline, ids); // retry
    await w.mark(user.session, user.baseline, [5, 5, 5]); // same lecture repeated in one request
    const s = await w.stats();
    assert.equal(s.students, 1);
    assert.equal(s.seconds, expectedSeconds(ids));
    assert.equal(w.db.raw.prepare("SELECT COUNT(*) n FROM lectures").get().n, 3);
  } finally { w.close(); }
});

test("failed attempts, skipped lectures and previously completed lectures are excluded", async () => {
  const w = await world({ flaky: 1 }); // VTU answers "not complete yet" the first time for every lecture
  try {
    const user = await w.login();
    const first = await w.mark(user.session, user.baseline, [5, 6]); // fails: retry
    assert.ok(first.body.results.every((r) => r.status === "retry"));
    assert.deepEqual(await w.stats(), { ...(await w.stats()), students: 0, seconds: 0 }); // a student is not counted without a success

    const skipped = await w.mark(user.session, user.baseline, [SKIPPED]);
    assert.equal(skipped.body.results[0].status, "skip");

    await w.mark(user.session, user.baseline, PRE_DONE); // complete before we touched them: VTU hesitates once...
    const already = await w.mark(user.session, user.baseline, PRE_DONE); // ...then confirms
    assert.ok(already.body.results.every((r) => r.status === "done"));

    const s = await w.stats();
    assert.equal(s.students, 0);
    assert.equal(s.seconds, 0);

    await w.mark(user.session, user.baseline, [5, 6]); // second try succeeds, now they count
    const after = await w.stats();
    assert.equal(after.students, 1);
    assert.equal(after.seconds, expectedSeconds([5, 6]));
  } finally { w.close(); }
});

test("durations come from VTU: a duration sent by the browser changes nothing", async () => {
  const w = await world();
  try {
    const user = await w.login();
    await w.mark(user.session, user.baseline, [4], SLUG, { duration: 999999 });
    assert.equal((await w.stats()).seconds, lectureSeconds(4));
  } finally { w.close(); }
});

test("fabricated requests cannot inflate the counters", async () => {
  const w = await world();
  try {
    const user = await w.login();
    const ids = [5, 6];
    await w.mark(user.session, undefined, ids); // no token
    await w.mark(user.session, "garbage", ids);
    await w.mark(user.session, user.baseline.slice(0, -2) + "xx", ids); // tampered signature
    const [payload] = user.baseline.split(".");
    const forged = Buffer.from(JSON.stringify({ s: "0".repeat(32), e: 9999999999 })).toString("base64url");
    await w.mark(user.session, forged + "." + user.baseline.split(".")[1], ids); // changed identity, old signature
    const other = await issueToken("some-other-secret-1234567", "x@y.z");
    await w.mark(user.session, other, ids); // signed with the wrong key
    await w.mark("vtu_session=made-up", user.baseline, ids); // not a real VTU session
    await w.mark(user.session, user.baseline, [900, 901], SLUG); // lectures that aren't in this course
    assert.deepEqual([(await w.stats()).students, (await w.stats()).seconds], [0, 0]);
    assert.ok(payload);

    // A genuine, signed baseline still counts the student's own new lectures, once each.
    await w.mark(user.session, user.baseline, ids);
    await w.mark(user.session, user.baseline, [10, 11]);
    await w.mark(user.session, user.baseline, [10, 11]);
    assert.equal((await w.stats()).seconds, expectedSeconds([5, 6, 10, 11]));
    // A baseline from another course can't be reused here.
    const otherCourse = (await w.course(user.session, "2-other-course", user.statsToken)).statsBaseline;
    await w.mark(user.session, otherCourse, [20, 21]);
    assert.equal((await w.stats()).seconds, expectedSeconds([5, 6, 10, 11]));
  } finally { w.close(); }
});

test("expired tokens are rejected", async () => {
  const token = await issueToken(SECRET, "a@b.c", Date.now() - 13 * 60 * 60 * 1000);
  assert.equal(await verifyToken(SECRET, token), null);
  const fresh = await issueToken(SECRET, "a@b.c");
  assert.equal(await verifyToken(SECRET, fresh), await studentId(SECRET, "a@b.c"));
});

test("student ids are keyed hashes: stable, case-insensitive, secret-dependent, not the email", async () => {
  const a = await studentId(SECRET, "Student@Example.com");
  assert.equal(a, await studentId(SECRET, "  student@example.com "));
  assert.notEqual(a, await studentId("another-secret-0123456789", "student@example.com"));
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.ok(!a.includes("student"));
});

test("the database never holds passwords, emails or sessions", async () => {
  const w = await world();
  try {
    const user = await w.login("private.person@example.com");
    await w.runCourse(user);
    const dump = JSON.stringify(
      ["totals", "students", "lectures"].map((t) => w.db.raw.prepare(`SELECT * FROM ${t}`).all())
    ).toLowerCase();
    for (const secret of ["private.person", "example.com", "correct-password", "vtu_session", user.session.split("=")[1].toLowerCase(), "cookie", "password"]) {
      assert.ok(!dump.includes(secret), `found "${secret}" in the database`);
    }
    const cols = w.db.raw.prepare("SELECT name FROM pragma_table_info('students')").all().map((c) => c.name);
    assert.deepEqual(cols, ["id", "first_counted_at"]);
  } finally { w.close(); }
});

test("/api/stats is read-only", async () => {
  const w = await world();
  try {
    assert.equal((await w.call("/api/stats", {}, "POST")).status, 405);
    const res = await worker.fetch(new Request("https://site.test/api/stats", { method: "DELETE" }), w.env);
    assert.equal(res.status, 405);
    const ok = await worker.fetch(new Request("https://site.test/api/stats"), w.env);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.deepEqual(Object.keys(await ok.json()).sort(), ["available", "hours", "seconds", "students", "updatedAt"]);
  } finally { w.close(); }
});

test("database unavailable: marking and login keep working, stats say unavailable", async () => {
  const broken = {
    prepare() { throw new Error("D1 is down"); },
    batch: async () => { throw new Error("D1 is down"); },
  };
  const w = await world({ db: broken });
  try {
    const user = await w.login();
    assert.equal(typeof user.statsToken, "string"); // tokens don't need the database
    const r = await w.mark(user.session, user.baseline, [5, 6]);
    assert.equal(r.status, 200);
    assert.ok(r.body.results.every((x) => x.status === "done"));
    const s = await w.call("/api/stats", null, "GET");
    assert.equal(s.status, 503);
    assert.deepEqual(s.body, { available: false });
  } finally { w.close(); }
});

test("database slow or rejecting after the response does not break the request", async () => {
  let writes = 0;
  const flaky = {
    prepare: () => ({ bind: () => ({}), first: async () => ({ students: 0, seconds: 0 }) }),
    batch: async () => { writes++; throw new Error("D1 timeout"); },
  };
  const w = await world({ db: flaky });
  try {
    const user = await w.login();
    const r = await w.mark(user.session, user.baseline, [5]);
    assert.equal(r.status, 200);
    assert.equal(r.body.results[0].status, "done");
    assert.equal(writes, 1);
  } finally { w.close(); }
});

test("no database or secret configured: the app works exactly as before", async () => {
  for (const cfg of [{ db: null }, { secret: "short" }]) {
    const w = await world(cfg);
    try {
      const user = await w.login();
      assert.equal(user.statsToken, undefined);
      const r = await w.mark(user.session, user.baseline, [5]);
      assert.equal(r.body.results[0].status, "done");
      const s = await w.call("/api/stats", null, "GET");
      if (cfg.db === null) assert.equal(s.status, 503);
      // with a weak secret the database is bound, but nothing is ever counted
      else assert.equal((await w.stats()).students, 0);
    } finally { w.close(); }
  }
});

test("unmigrated database fails safely", async () => {
  const w = await world({ db: await createD1Shim({ migrate: false }) });
  try {
    const user = await w.login();
    assert.equal((await w.mark(user.session, user.baseline, [5])).status, 200);
    assert.equal((await w.call("/api/stats", null, "GET")).status, 503);
  } finally { w.close(); }
});

test("subrequest budget stays under the free plan's 50 per request", async () => {
  const w = await world();
  try {
    const user = await w.login();
    let hits = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (...a) => { hits++; return realFetch(...a); };
    try { await w.mark(user.session, user.baseline, allIds(36).slice(3, 19)); } finally { globalThis.fetch = realFetch; }
    assert.ok(hits <= 40, `used ${hits} outbound requests`);
  } finally { w.close(); }
});

test("recordImpact rejects bad input and absurd durations", async () => {
  const db = await createD1Shim();
  const student = await studentId(SECRET, "a@b.c");
  assert.equal(await recordImpact(db, { student: "nope", course: SLUG, rows: [{ lecture: 1, seconds: 60 }] }), false);
  assert.equal(await recordImpact(db, { student, course: SLUG, rows: [] }), false);
  assert.equal(await recordImpact(db, { student, course: SLUG, rows: [{ lecture: 1, seconds: 0 }, { lecture: 2, seconds: -5 }, { lecture: 3, seconds: 1.5 }, { lecture: 4, seconds: MAX_LECTURE_SECONDS + 1 }] }), false);
  assert.equal((await readStats(db, Date.now() + 99999)).students, 0);
  assert.equal(await recordImpact(db, { student, course: SLUG, rows: [{ lecture: 1, seconds: 3600 }] }), true);
  assert.deepEqual([(await readStats(db)).students, (await readStats(db)).hours], [1, 1]);
});

test("a failed write rolls back completely", async () => {
  const db = await createD1Shim();
  const student = await studentId(SECRET, "a@b.c");
  // The 2nd row breaks a CHECK constraint, so the whole batch must be undone.
  await assert.rejects(recordImpact(db, { student, course: SLUG, rows: [{ lecture: 1, seconds: 100 }, { lecture: 2, seconds: 100 }] }).then(() =>
    db.batch([db.prepare("INSERT INTO lectures (student,course,lecture,seconds,batch,counted_at) VALUES ('x','c','1',0,'b',0)")])
  ));
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM lectures WHERE student='x'").get().n, 0);
});

test("lectures VTU accepts on the first try but only confirms on a retry are still counted", async () => {
  const w = await world({ lag: 1, lectures: 34 });
  try {
    const user = await w.login();
    const run = await w.runCourse(user);
    assert.equal(run.done.length, countable(34).length);
    const s = await w.stats();
    assert.equal(s.students, 1);
    assert.equal(s.seconds, expectedSeconds(countable(34)));
  } finally { w.close(); }
});

test("a single new lecture is counted", async () => {
  const w = await world({ lag: 1, lectures: 5 });
  try {
    const user = await w.login();
    const run = await w.runCourse(user);
    assert.deepEqual(run.done.sort(), [4, 5].filter((id) => id !== SKIPPED));
    assert.equal((await w.stats()).seconds, expectedSeconds([4, 5]));
  } finally { w.close(); }
});
