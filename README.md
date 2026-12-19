# VTU AUTOPILOT

A web application for managing VTU course lecture progress through a simple dashboard. Built with JavaScript and Cloudflare Workers.

[![Open Live App](https://img.shields.io/badge/Cloudflare-Open_Live_App-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)](https://vtu-autopilot.chirag-shetty.workers.dev/)

## Features

- Sign in with your VTU account
- View course lectures and completion status
- Submit lecture progress updates in batches
- Track progress on a visual dashboard
- Switch between light and dark mode
- Live community counters: **Students Relieved** and **Hours Saved** ("Less clicking. More living.")
- Runs on the Cloudflare free plan (Workers + one D1 database for the counters)

## Tech Stack

- JavaScript, HTML, CSS
- Cloudflare Workers
- Cloudflare D1 (counters only)
- Wrangler
- Node.js

## Run Locally

Requires Node.js 18 or later (Node.js 22 or later to run the tests, which use `node:sqlite`).

```bash
git clone https://github.com/chiragshetty6/vtu-autopilot.git
cd vtu-autopilot
npm install
npm run dev
```

Open the local URL shown in your terminal (normally `http://localhost:8787`).

To run the local development server without Wrangler, use `npm run dev:local`.
To try everything offline with a fake VTU and an in-memory stats database, use `node scripts/dev.mjs --mock` (any email, password `correct-password`).

Run the tests with `npm test`.

## Deploy to Cloudflare

Log in to your Cloudflare account and deploy with Wrangler:

```bash
npx wrangler login
npm run deploy
```

The deployment address will be shown in your terminal. If you use your own Cloudflare account, your URL may differ from the live demo above.

### One-time setup for the impact counters

The counters need a free D1 database and one secret. Until both exist, the app works normally and the counters show "Unavailable".

1. **Create the database** (Cloudflare dashboard → Storage & Databases → D1 → Create database) named `vtu-autopilot-stats`, then put its ID in the `d1_databases` block of `wrangler.jsonc`.
2. **Create the tables** (pick one):
   - Terminal: `npm install`, `npx wrangler login`, then `npm run db:migrate`.
   - Dashboard: open the database → Console, and run the statements from `migrations/0001_create_stats.sql` one at a time.
3. **Add the secret**: Workers & Pages → your Worker → Settings → Variables and Secrets → Add. Choose type **Secret**, name `STATS_HMAC_SECRET`, and paste a long random value (generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`). Or run `npx wrangler secret put STATS_HMAC_SECRET`.
4. **Deploy** (push to `main`, or `npm run deploy`) and open `/api/stats`. You should see `{"available":true,"students":0,...}`.

Never change `STATS_HMAC_SECRET` after launch: every student would look new and be counted again.

## How the impact counters work

- **Students Relieved**: students who finished at least one course with the tool. Each student counts once.
- **Hours Saved**: the full length of each finished course, added once per student and course when every lecture is complete. It is an estimate of lecture-hours automated, not independently verified personal time saved.
- A course is credited only when VTU shows every lecture complete (lectures with no video time are ignored) and the run completed at least one lecture. Stopped, failed or unfinished runs add nothing. Running the same course again adds nothing.
- Lecture lengths come from VTU on the server and are stored in seconds. The browser never supplies them: it only carries signed notes from the server and cannot change them. The total is the sum of the lecture lengths VTU lists for the course.
- A student is identified only by a keyed hash (HMAC) of their email. Passwords, emails and session cookies are never stored.
- The server signs a token at login, a list of the incomplete lectures when the course loads, and the lecture lengths it confirms while marking. `/api/finish` checks all of them and the course on VTU before one database write, which is retried once.
- If the database is down or missing, marking still works and the page shows a fallback message.
- Counters start at zero when the database is created. Nothing is back-filled.

`GET /api/stats` is read-only and returns `{ available, students, seconds, hours, updatedAt }`.

Free-plan usage: about one row write per lecture of each newly finished course, well inside D1's free daily limits.

## Project Structure

```text
public/index.html       Web interface
src/worker.js           API endpoints and request handling
src/vtu.js              VTU API integration
src/stats.js            Impact counters (D1)
migrations/             D1 schema
scripts/                Local development and mock API
test/                   Automated tests
wrangler.jsonc          Cloudflare Workers configuration
```

## Notes

- The app relies on VTU's online services, so availability and behavior may change.
- Keep the page open while progress updates are running.
- Use only your own account and follow your institution's rules.
- This is an independent project and is not affiliated with VTU.

**Developed by Chirag Shetty**
