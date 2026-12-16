/**
 * Local preview without Wrangler: serves ./public and runs the real Worker
 * code for /api/*. Pass --mock to use a fake VTU API (password: correct-password,
 * course slug: 1-social-networks).
 *
 *   node scripts/dev.mjs --mock
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/worker.js";
import { startMockVtu } from "./mock-vtu.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public");
const port = Number(process.env.PORT) || 8787;
const env = {};

if (process.argv.includes("--mock")) {
  const mock = await startMockVtu({ port: 4010 });
  env.VTU_API_BASE_URL = mock.url;
  console.log("Using mock VTU at", mock.url);
}

env.ASSETS = {
  fetch(request) {
    const { pathname } = new URL(request.url);
    const file = path.join(root, pathname === "/" ? "index.html" : pathname);
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      return new Response("Not found", { status: 404 });
    }
    const type = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript" }[path.extname(file)] || "application/octet-stream";
    return new Response(fs.readFileSync(file), { headers: { "content-type": type } });
  },
};

http
  .createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const origin = `http://${req.headers.host}`;
    const request = new Request(origin + req.url, {
      method: req.method,
      headers: req.headers,
      body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks),
    });
    const response = await worker.fetch(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  })
  .listen(port, () => console.log(`VTU AUTOPILOT on http://localhost:${port}`));
