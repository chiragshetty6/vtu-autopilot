import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { studentId, issueToken, verifyToken, issueProof, recordImpact, readStats, MAX_LECTURE_SECONDS } from "../src/stats.js";
import { startMockVtu, lectureSeconds } from "../scripts/mock-vtu.mjs";
import { createD1Shim } from "../scripts/d1-shim.mjs";

const SECRET = "test-secret-at-least-16-chars";
const SLUG = "1-social-networks";
const ASSETS = { fetch: () => new Response("asset") };
const PRE_DONE = [1, 2, 3]; // the mock marks these complete before anything runs
const SKIPPED = 7; // the mock lists no duration for this lecture

/** A fresh world: mock VTU, in-memory D1, and helpers that behave like the browser. */
async function world({ flaky = 0, lag = 0, lectures = 36, secret = SECRET, db, preDone } = {}) {
  const mock = await startMockVtu({ lectures, flaky, lag, ...(preDone ? { preDone } : {}) });
  const stats = db === undefined ? await createD1Shim() : db;
  const env = { ASSETS, VTU_API_BASE_URL: mock.url, STATS_DB: stats || undefined, STATS_HMAC_SECRET: secret };
  const call = async (path, body, method = "POST") => {
    const res = await worker.fetch(
      new Request("https://site.test" + path, { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body) }),
      env,
      { waitUntil() {} }
    );
    return { status: res.status, body: await res.json() };
  };
  const login = async (email = "student@example.com") => {
    const r = await call("/api/login", { email, password: "correct-password" });
    assert.equal(r.status, 200);
    return r.body;
  };
  const course = async (session, slug = SLUG, token) => (await call("/api/course", { session, slug, statsToken: token })).body;
  const mark = (session, baseline, ids, slug = SLUG, extra = {}) =>
    call("/api/mark", { session, slug, statsBaseline: baseline, lectures: ids.map((id) => ({ id, ...extra })) });
  const finish = (session, baseline, proofs, slug = SLUG) => call("/api/finish", { session, slug, statsBaseline: baseline, proofs });
  /** Like the page: mark everything pending in batches of 16 with retries, then report the finished course. */
  const runCourse = async (user, slug = SLUG, { stopAfterRound = 99, report = true } = {}) => {
    const c = await course(user.session, slug, user.statsToken);
    let pend = c.lectures.filter((l) => !l.done).map((l) => l.id);
    const done = [];
    const proofs = [];
    let left = 0;
    for (let round = 1; round <= Math.min(6, stopAfterRound) && pend.length; round++) {
      const next = [];
      await Promise.all(
        Array.from({ length: Math.ceil(pend.length / 16) }, async (_, k) => {
          const r = await mark(user.session, c.statsBaseline, pend.slice(k * 16, k * 16 + 16), slug);
          if (r.body.statsProof) proofs.push(r.body.statsProof);
          for (const x of r.body.results) (x.status === "done" ? done : x.status === "skip" ? [] : next).push(x.id);
        })
      );
      pend = next;
    }
    left = pend.length;
    let result = null;
    if (!left && report) {
      for (let i = 0; i < 6; i++) {
        result = (await finish(user.session, c.statsBaseline, proofs, slug)).body;
        if (result.statsProof) proofs.push(result.statsProof);
        if (result.counted || result.reason !== "more_needed") break;
      }
    }
    return { done, left, result, proofs, baseline: c.statsBaseline, total: c.lectures.length };
  };
  const stats_ = async () => (await call("/api/stats", null, "GET")).body;
  const close = () => mock.server.close();
  return { env, mock, db: stats, call, login, course, mark, finish, runCourse, stats: stats_, close };
}

const lengthOf = (ids) => ids.reduce((sum, id) => sum + lectureSeconds(id), 0);
const allIds = (n) => Array.from({ length: n }, (_, k) => k + 1);
/** The whole course as VTU lists it: every lecture that has video time, finished earlier or not. */
const courseSeconds = (n) => lengthOf(allIds(n).filter((id) => id !== SKIPPED));

test("starts at a genuine zero", async () => {
  const w = await world();
  try {
    const s = await w.stats();
    assert.deepEqual({ available: s.available, students: s.students, seconds: s.seconds, hours: s.hours }, { available: true, students: 0, seconds: 0, hours: 0 });
  } finally { w.close(); }
});

test("first-time student: the whole course is counted once, with VTU's durations", async () => {
  const w = await world();
  try {
    const user = await w.login();
    const run = await w.runCourse(user);
    assert.equal(run.result.counted, true);
    const s = await w.stats();
    assert.equal(s.students, 1);
    assert.equal(s.seconds, courseSeconds(36));
    assert.equal(s.hours, courseSeconds(36) / 3600);
    assert.equal(run.result.seconds, courseSeconds(36));
  } finally { w.close(); }
});

test("a 34-lecture course adds up completely, even when VTU hesitates on every lecture", async () => {
  for (const cfg of [{ lag: 1 }, { flaky: 1 }, { lag: 0.5, flaky: 0.5 }]) {
    const w = await world({ ...cfg, lectures: 34 });
    try {
      const user = await w.login();
      const run = await w.runCourse(user);
      assert.equal(run.left, 0);
      assert.equal((await w.stats()).seconds, courseSeconds(34), JSON.stringify(cfg));
    } finally { w.close(); }
  }
});

test("a single new lecture is counted", async () => {
  const w = await world({ lag: 1, lectures: 4 }); // lectures 1-3 are already done; only lecture 4 is new
  try {
    const user = await w.login();
    const run = await w.runCourse(user);
    assert.deepEqual(run.done, [4]);
    assert.equal((await w.stats()).seconds, courseSeconds(4));
  } finally { w.close(); }
});

test("large courses finish too: lengths of lectures finished earlier are read over several calls", async () => {
  const early = Array.from({ length: 100 }, (_, k) => k + 1); // the student had already finished 100 lectures themselves
  const w = await world({ lectures: 150, preDone: early });
  try {
    const run = await w.runCourse(await w.login());
    assert.equal(run.result.counted, true);
    assert.equal((await w.stats()).seconds, courseSeconds(150));
  } finally { w.close(); }
});

test("returning student running the same course again adds nothing", async () => {
  const w = await world();
  try {
    const first = await w.login();
    await w.runCourse(first);
    const before = await w.stats();
    const again = await w.login("STUDENT@Example.com "); // same student, different spelling, new session
    const rerun = await w.runCourse(again);
    assert.ok(rerun.result); // the mock gives every login a fresh course, so it reports a finish; the database dedups it
    assert.deepEqual(await w.stats(), before);
    // Even the same finished run reported twice is credited once.
    await w.finish(first.session, first.statsToken && (await w.course(first.session, SLUG, first.statsToken)).statsBaseline, []);
    assert.deepEqual(await w.stats(), before);
  } finally { w.close(); }
});

test("finishing the same run repeatedly or concurrently counts it once", async () => {
  const w = await world();
  try {
    const user = await w.login();
    const run = await w.runCourse(user);
    await Promise.all(Array.from({ length: 8 }, () => w.finish(user.session, run.baseline, run.proofs)));
    await w.finish(user.session, run.baseline, run.proofs);
    const s = await w.stats();
    assert.equal(s.students, 1);
    assert.equal(s.seconds, courseSeconds(36));
    assert.equal(w.db.raw.prepare("SELECT COUNT(*) n FROM lectures").get().n, allIds(36).length - 1);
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
    assert.equal(s.seconds, 2 * courseSeconds(36));
  } finally { w.close(); }
});

test("many students at once: each counted once, hours add up", async () => {
  const w = await world({ flaky: 0.5, lag: 0.5 });
  try {
    const users = await Promise.all(["a", "b", "c", "d", "e"].map((n) => w.login(`${n}@example.com`)));
    await Promise.all(users.map((u) => w.runCourse(u)));
    const s = await w.stats();
    assert.equal(s.students, 5);
    assert.equal(s.seconds, 5 * courseSeconds(36));
    assert.equal(w.db.raw.prepare("SELECT COUNT(*) n FROM students").get().n, 5);
  } finally { w.close(); }
});

test("unfinished courses add nothing: stopped, still incomplete, or only failed attempts", async () => {
  const w = await world({ flaky: 1 }); // VTU answers "not complete yet" the first time for every lecture
  try {
    const user = await w.login();
    const c = await w.course(user.session, SLUG, user.statsToken);
    const first = await w.mark(user.session, c.statsBaseline, [5, 6]); // fails: retry
    assert.ok(first.body.results.every((r) => r.status === "retry"));
    assert.equal(first.body.statsProof, undefined);
    assert.equal((await w.finish(user.session, c.statsBaseline, [])).body.counted, false);

    // Marking only part of the course, then asking to finish: refused, nothing counted.
    const part = await w.mark(user.session, c.statsBaseline, [5, 6]); // second try succeeds
    assert.ok(part.body.statsProof);
    const early = (await w.finish(user.session, c.statsBaseline, [part.body.statsProof])).body;
    assert.equal(early.counted, false);
    assert.equal(early.reason, "incomplete");
    const s = await w.stats();
    assert.deepEqual([s.students, s.seconds], [0, 0]);

    // A run stopped before the end never reports a finish.
    const stopped = await w.runCourse(await w.login("other@example.com"), SLUG, { stopAfterRound: 0 });
    assert.equal(stopped.result?.counted ?? false, false);
  } finally { w.close(); }
});

test("a student who completed nothing in this run is not counted", async () => {
  const w = await world();
  try {
    const user = await w.login();
    const c = await w.course(user.session, SLUG, user.statsToken);
    // Lectures 1-3 were finished before; marking them again is not new work.
    const r = await w.mark(user.session, c.statsBaseline, PRE_DONE);
    assert.equal(r.body.statsProof, undefined);
    assert.equal((await w.finish(user.session, c.statsBaseline, [])).body.reason, "nothing_new");
    assert.equal((await w.stats()).students, 0);
  } finally { w.close(); }
});

test("a lecture with no video time is skipped and never added", async () => {
  const w = await world();
  try {
    const user = await w.login();
    const c = await w.course(user.session, SLUG, user.statsToken);
    const r = await w.mark(user.session, c.statsBaseline, [SKIPPED]);
    assert.equal(r.body.results[0].status, "skip");
    const run = await w.runCourse(user);
    assert.equal(run.result.counted, true);
    assert.equal((await w.stats()).seconds, courseSeconds(36)); // lecture 7 contributes nothing
  } finally { w.close(); }
});

test("durations come from VTU: a duration sent by the browser changes nothing", async () => {
  const w = await world();
  try {
    const user = await w.login();
    const c = await w.course(user.session, SLUG, user.statsToken);
    const r = await w.mark(user.session, c.statsBaseline, [4], SLUG, { duration: 999999 });
    assert.equal(r.body.results[0].duration, lectureSeconds(4));
    const run = await w.runCourse(user);
    assert.equal((await w.stats()).seconds, courseSeconds(36));
    assert.ok(run.result.counted);
  } finally { w.close(); }
});

test("fabricated requests cannot inflate the counters", async () => {
  const w = await world();
  try {
    const user = await w.login();
    // A complete, genuine run whose finish has not been reported yet: the best material an attacker could have.
    const run = await w.runCourse(user, SLUG, { report: false });
    assert.equal(run.left, 0);
    const { baseline: base, proofs } = run;
    const fin = async (token, p = proofs, session = user.session, slug = SLUG) => (await w.finish(session, token, p, slug)).body;
    const untouched = async () => { const s = await w.stats(); assert.deepEqual([s.students, s.seconds], [0, 0]); };

    assert.equal((await fin(undefined)).counted, false); // no baseline
    assert.equal((await fin("garbage")).counted, false);
    assert.equal((await fin(base.slice(0, -2) + "xx")).counted, false); // tampered signature
    const forged = Buffer.from(JSON.stringify({ s: "0".repeat(32), c: SLUG, p: ["4"], e: 9999999999 })).toString("base64url");
    assert.equal((await fin(forged + "." + base.split(".")[1])).counted, false); // changed identity, old signature
    const [payload] = base.split(".");
    assert.equal((await fin(payload + "." + payload)).counted, false); // made-up signature
    assert.equal((await fin(await issueToken("some-other-secret-1234567", "x@y.z"))).counted, false); // wrong key and wrong kind
    assert.equal((await fin(base, proofs, "vtu_session=made-up")).counted, false); // not a real VTU session
    const otherCourse = (await w.course(user.session, "2-other-course", user.statsToken)).statsBaseline;
    assert.equal((await fin(otherCourse)).counted, false); // baseline of another course
    assert.equal((await fin(base, proofs, user.session, "2-other-course")).counted, false); // right baseline, wrong course
    await untouched();

    // Proofs: made-up, tampered or inflated ones are ignored; the server reads real lengths from VTU instead.
    const me = await studentId(SECRET, "student@example.com");
    const fake = await issueProof("some-other-secret-1234567", me, SLUG, [["4", 99999], ["5", 99999]]);
    const tampered = proofs.map((p) => p.slice(0, -2) + "xx");
    const r = await fin(base, [fake, ...tampered, "x", 5, null]);
    assert.equal(r.counted, false); // no valid proof of work in this run
    await untouched();

    // The genuine run still counts, once, at the real total.
    assert.equal((await fin(base)).counted, true);
    assert.equal((await fin(base)).counted, true);
    assert.equal((await w.stats()).seconds, courseSeconds(36));
  } finally { w.close(); }
});

test("one student's proofs don't count for another student", async () => {
  const w = await world();
  try {
    const a = await w.login("a@example.com");
    const b = await w.login("b@example.com");
    const runA = await w.runCourse(a);
    assert.equal(runA.result.counted, true);
    const cb = await w.course(b.session, SLUG, b.statsToken);
    const res = (await w.finish(b.session, cb.statsBaseline, runA.proofs)).body; // A's proofs used by B
    assert.equal(res.counted, false);
    assert.equal((await w.stats()).students, 1);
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
    const run = await w.runCourse(user);
    assert.equal(run.left, 0); // every lecture was still marked
    assert.deepEqual([run.result.counted, run.result.reason], [false, "stats_unavailable"]);
    const s = await w.call("/api/stats", null, "GET");
    assert.equal(s.status, 503);
    assert.deepEqual(s.body, { available: false });
  } finally { w.close(); }
});

test("a database hiccup is retried once and then the course is counted", async () => {
  const real = await createD1Shim();
  let calls = 0;
  const hiccup = { prepare: (q) => real.prepare(q), batch: async (b) => { if (calls++ === 0) throw new Error("D1 timeout"); return real.batch(b); } };
  const w = await world({ db: hiccup });
  try {
    const run = await w.runCourse(await w.login());
    assert.equal(run.result.counted, true);
    assert.equal(calls, 2);
    assert.equal((await w.stats()).seconds, courseSeconds(36));
  } finally { w.close(); }
});

test("no database or secret configured: the app works exactly as before", async () => {
  for (const cfg of [{ db: null }, { secret: "short" }]) {
    const w = await world(cfg);
    try {
      const user = await w.login();
      assert.equal(user.statsToken, undefined);
      const run = await w.runCourse(user);
      assert.equal(run.left, 0);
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
    const run = await w.runCourse(await w.login());
    assert.equal(run.left, 0);
    assert.equal(run.result.counted, false);
    assert.equal((await w.call("/api/stats", null, "GET")).status, 503);
  } finally { w.close(); }
});

test("subrequest budget stays under the free plan's 50 per request", async () => {
  const w = await world({ lectures: 150 });
  try {
    const user = await w.login();
    const c = await w.course(user.session, SLUG, user.statsToken);
    const count = async (fn) => {
      let hits = 0;
      const realFetch = globalThis.fetch;
      globalThis.fetch = (...a) => { hits++; return realFetch(...a); };
      try { await fn(); } finally { globalThis.fetch = realFetch; }
      return hits;
    };
    const mark = await count(() => w.mark(user.session, c.statsBaseline, allIds(150).slice(3, 19)));
    assert.ok(mark <= 34, `mark used ${mark} outbound requests`);
    const proofs = [];
    const finish = await count(async () => { const r = await w.finish(user.session, c.statsBaseline, proofs); return r; });
    assert.ok(finish <= 32, `finish used ${finish} outbound requests`); // 1 course + at most 30 lecture reads (+1 database call)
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

test("a big course is written in one transaction without exceeding the 100-value limit", async () => {
  const db = await createD1Shim();
  const student = await studentId(SECRET, "a@b.c");
  const rows = Array.from({ length: 200 }, (_, k) => ({ lecture: k + 1, seconds: 60 }));
  const sizes = [];
  const spy = { prepare: (q) => { const st = db.prepare(q); const bind = st.bind.bind(st); st.bind = (...v) => { sizes.push(v.length); return bind(...v); }; return st; }, batch: (b) => db.batch(b) };
  assert.equal(await recordImpact(spy, { student, course: SLUG, rows }), true);
  assert.ok(Math.max(...sizes) <= 100, `a statement bound ${Math.max(...sizes)} values`);
  assert.equal((await readStats(db)).seconds, 200 * 60);
  assert.equal(await recordImpact(db, { student, course: SLUG, rows }), true); // again: nothing added
  assert.equal((await readStats(db, Date.now() + 99999)).seconds, 200 * 60);
});

test("a failed write rolls back completely", async () => {
  const db = await createD1Shim();
  const student = await studentId(SECRET, "a@b.c");
  await assert.rejects(recordImpact(db, { student, course: SLUG, rows: [{ lecture: 1, seconds: 100 }, { lecture: 2, seconds: 100 }] }).then(() =>
    db.batch([db.prepare("INSERT INTO lectures (student,course,lecture,seconds,batch,counted_at) VALUES ('x','c','1',0,'b',0)")])
  ));
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM lectures WHERE student='x'").get().n, 0);
});
