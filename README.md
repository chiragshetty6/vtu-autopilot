# VTU AUTOPILOT

[![Open deployed app on Cloudflare](https://img.shields.io/badge/Cloudflare-Open_live_app-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)](https://vtu-autopilot.chirag-shetty.workers.dev/)

A redesigned VTU course dashboard by **Chirag Shetty**. Sign in, enter a course
slug, and watch each lecture fill in on a bubble sheet as it is marked complete.

It has a light and a dark theme: it follows your device setting, and the button in the header switches and remembers your choice.

It runs entirely on the **Cloudflare Workers free plan**: no server, no Docker, no
database, no paid add-ons.

## Deploy to Cloudflare (free)

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up) and Node.js 18 or newer.

```bash
git clone https://github.com/chiragshetty6/vtu-autopilot
cd vtu-autopilot
npm install
npx wrangler login
npm run deploy
```

Wrangler prints your address, like `https://vtu-navigator.<your-subdomain>.workers.dev`.
That's it. There are no secrets or environment variables to set.

### Deploy from GitHub Actions (optional)

The workflow always runs the tests. It deploys only if the two secrets below exist, so you can skip this if Cloudflare already deploys the repo for you.

1. In Cloudflare, create an API token from the **Edit Cloudflare Workers** template.
2. In this repository, open **Settings → Secrets and variables → Actions** and add
   `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
3. Push to `main`, or run **Actions → Test and deploy**.

### Or connect the repo in the Cloudflare dashboard

**Workers & Pages → Create → Import a repository**, pick this repo, and keep the
defaults (build command empty, deploy command `npx wrangler deploy`).

## Run it locally

```bash
npm install
npm run dev          # real Worker runtime via Wrangler
npm run dev:local    # no Wrangler needed
node scripts/dev.mjs --mock   # fake VTU server: password "correct-password", course "1-social-networks"
npm test
```

## How it fits the free plan

The free plan allows 50 outbound requests, and 10 ms of CPU time, per Worker request. So the
Worker is stateless and does a small amount of work per call:

| Endpoint | What it does |
| --- | --- |
| `POST /api/login` | Signs in with VTU and returns a session |
| `POST /api/course` | Returns the course title and every lecture |
| `POST /api/mark` | Marks up to 16 lectures (about 32 outbound requests at most) |
| `GET /api/health` | Health check |

The browser runs the loop: it sends batches, retries what VTU didn't accept, renews the session
if it expires, and updates the sheet. Closing the tab stops the job, and starting again resumes
where it left off because finished lectures stay finished on VTU's side.

Static files are served as Workers Static Assets. The free plan allows 100,000 Worker requests
per day, and a 166-lecture course takes roughly 30 to 60 of them.

## Privacy

- Your password is sent once, over HTTPS, to sign in. It isn't stored or logged. The Worker has
  no database or storage.
- The browser keeps your VTU session in memory only. It is gone when you close the tab.
- `/api/*` calls are accepted only from this site's own pages.

## Limits

- Jobs need the page to stay open. There's no background queue.
- VTU can change or rate-limit its service, which may stop this from working.
- Independent community tool. Not affiliated with VTU. Use it only with your own account and
  follow your institution's rules.

## Project layout

```
public/index.html    The interface (one file)
src/worker.js        Worker: routing, validation, same-site check
src/vtu.js           VTU client (fetch only, runs anywhere)
scripts/             Local dev server and a fake VTU API
test/                node:test suite
wrangler.jsonc       Cloudflare config
```

MIT license. See [LICENSE](LICENSE).
