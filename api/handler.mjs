import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { handleWeb } = require("../src/server.js");

async function route(request) {
  try {
    return await handleWeb(request);
  } catch {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      const fs = require("node:fs");
      const path = require("node:path");
      const file = path.join(process.cwd(), "public", "index.html");
      if (fs.existsSync(file)) {
        return new Response(fs.readFileSync(file), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
    }
    return Response.json({ error: "試用版出錯" }, { status: 500 });
  }
}

export const GET = route;
export const POST = route;
export const PUT = route;
export const PATCH = route;
export const DELETE = route;
export const OPTIONS = route;
