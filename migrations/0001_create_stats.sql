-- Migration 0001: tables for the live "AUTOPILOT Impact" counters.
--
-- Privacy: nothing here can identify a person. Students are stored only as a
-- keyed HMAC hash (the key lives in a Worker secret). Passwords, email
-- addresses and session cookies are never stored.
--
-- Free-plan friendly: /api/stats reads one row (totals); recording a batch of
-- lectures writes one row per newly counted lecture plus one totals update.

-- One row of running totals, so reading the counters is a single-row read.
CREATE TABLE IF NOT EXISTS totals (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  students   INTEGER NOT NULL DEFAULT 0 CHECK (students >= 0),
  seconds    INTEGER NOT NULL DEFAULT 0 CHECK (seconds >= 0),
  updated_at INTEGER NOT NULL DEFAULT 0
);

-- Every unique student, counted once. id is a truncated HMAC-SHA256 hex string.
CREATE TABLE IF NOT EXISTS students (
  id               TEXT PRIMARY KEY,
  first_counted_at INTEGER NOT NULL
) WITHOUT ROWID;

-- Every lecture that was counted, once per student and course. The primary key
-- is what stops repeated runs, retries and concurrent requests from counting
-- the same lecture twice. seconds is the duration VTU reported.
CREATE TABLE IF NOT EXISTS lectures (
  student    TEXT    NOT NULL,
  course     TEXT    NOT NULL,
  lecture    TEXT    NOT NULL,
  seconds    INTEGER NOT NULL CHECK (seconds > 0 AND seconds <= 28800),
  batch      TEXT    NOT NULL,
  counted_at INTEGER NOT NULL,
  PRIMARY KEY (student, course, lecture)
) WITHOUT ROWID;

-- Counting starts at zero from the moment this runs. Nothing is back-filled.
INSERT OR IGNORE INTO totals (id, students, seconds, updated_at) VALUES (1, 0, 0, 0);
