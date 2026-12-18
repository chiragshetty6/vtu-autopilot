# VTU AUTOPILOT

A web application for managing VTU course lecture progress through a simple dashboard. Built with JavaScript and Cloudflare Workers.

[![Open Live App](https://img.shields.io/badge/Cloudflare-Open_Live_App-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)](https://vtu-autopilot.chirag-shetty.workers.dev/)

## Features

- Sign in with your VTU account
- View course lectures and completion status
- Submit lecture progress updates in batches
- Track progress on a visual dashboard
- Switch between light and dark mode
- Run on Cloudflare Workers without a database

## Tech Stack

- JavaScript, HTML, CSS
- Cloudflare Workers
- Wrangler
- Node.js

## Run Locally

Requires Node.js 18 or later.

```bash
git clone https://github.com/chiragshetty6/vtu-autopilot.git
cd vtu-autopilot
npm install
npm run dev
```

Open the local URL shown in your terminal (normally `http://localhost:8787`).

To run the local development server without Wrangler, use `npm run dev:local`.

## Deploy to Cloudflare

Log in to your Cloudflare account and deploy with Wrangler:

```bash
npx wrangler login
npm run deploy
```

The deployment address will be shown in your terminal. If you use your own Cloudflare account, your URL may differ from the live demo above.

## Project Structure

```text
public/index.html       Web interface
src/worker.js           API endpoints and request handling
src/vtu.js              VTU API integration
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

Licensed under the MIT License.
