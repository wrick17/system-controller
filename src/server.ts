import { createHash } from "node:crypto";
import { fstatSync, ftruncateSync } from "node:fs";
import html from "../dashboard.html" with { type: "text" };
import { Controller, INTERVAL } from "./controller";
import { object, Refused } from "./input";
import { mcp, rpcError, VERSIONS } from "./mcp";

const MAX_BODY = 256 * 1024,
  MAX_LOG = 1024 * 1024;
const internal = "internal error, see the log of system-controller";
const headers = { "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
const errorReply = (error: string, status: number) => json({ error }, status);
const posts = new Map([
  ["/claim", "claim"],
  ["/end", "end"],
  ["/yield", "yield"],
  ["/front", "front"],
  ["/start", "start"],
  ["/cancel", "cancel"],
] as const);

export function logError(where?: string, error?: unknown) {
  const stat = fstatSync(2);
  if (stat.isFile() && stat.size > MAX_LOG) ftruncateSync(2, 0);
  if (where) console.error(new Date().toISOString(), where, error instanceof Error ? error.name : "Error");
}

const page = html as unknown as string; // The types of Bun describe every .html import as a bundle.
const hash = (tag: string) =>
  createHash("sha256")
    .update(page.split("<" + tag + ">")[1].split("</" + tag + ">")[0])
    .digest("base64");
const policy =
  "default-src 'none'; style-src 'sha256-" +
  hash("style") +
  "'; script-src 'sha256-" +
  hash("script") +
  "'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function serve(port: number, open: () => Controller) {
  let controller: Controller;
  let timer: ReturnType<typeof setTimeout> | undefined,
    stopped = false;
  const schedule = () => {
    if (stopped || !controller.busy) {
      clearTimeout(timer);
      timer = undefined;
    } else
      timer ??= setTimeout(() => {
        timer = undefined;
        void controller
          .watch()
          .catch((error) => logError("sample", error))
          .finally(schedule);
      }, INTERVAL);
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    development: false,
    idleTimeout: 5,
    // Allow the handler to give a JSON 413 for ordinary oversized requests. Bun caps transport buffering too.
    maxRequestBodySize: 4 * MAX_BODY,
    error(error) {
      logError("HTTP", error);
      return errorReply(internal, 500);
    },
    async fetch(req, server) {
      try {
        const { headers: incoming, method } = req,
          url = new URL(req.url),
          path = url.pathname + url.search;
        const host = incoming.get("host"),
          origin = incoming.get("origin");
        // A browser sends an Origin with the POST of the dashboard. Pages from anywhere else stay refused.
        if (
          (host !== "127.0.0.1:" + server.port && host !== "localhost:" + server.port) ||
          (origin !== null && origin !== "http://" + host)
        )
          return errorReply("only local programs may ask", 403);
        if (method !== "POST") {
          if (path === "/mcp")
            return Response.json({ error: "use POST" }, { status: 405, headers: { ...headers, Allow: "POST" } });
          if (method === "GET" && path === "/")
            return new Response(page, {
              headers: {
                ...headers,
                "Content-Type": "text/html; charset=utf-8",
                "Content-Security-Policy": policy,
              },
            });
          if (method === "GET" && path === "/status") return json(await controller.status());
          return errorReply("not found", 404);
        }
        const action = posts.get(path as Parameters<typeof posts.get>[0]);
        if (!action && path !== "/mcp") return errorReply("not found", 404);
        if (incoming.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json")
          return errorReply("Content-Type must be application/json", 415);
        const length = incoming.get("content-length");
        if (!length || !/^[0-9]{1,15}$/.test(length)) return errorReply("Content-Length is missing", 411);
        if (Number(length) > MAX_BODY) return errorReply("the body is larger than 256 KB", 413);
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return path === "/mcp"
            ? json(rpcError(null, -32700, "Parse error"), 400)
            : errorReply("the body is not JSON", 400);
        }
        if (path === "/mcp") {
          const version = incoming.get("mcp-protocol-version") ?? VERSIONS[0];
          if (![...VERSIONS, "2025-03-26"].includes(version))
            return errorReply("unsupported MCP-Protocol-Version", 400);
          const result = await mcp(controller, body);
          return result === null
            ? new Response(null, { status: 202 })
            : json(result, result.id === null && "error" in result ? 400 : 200);
        }
        if (!object(body)) return errorReply("the body must be a JSON object", 400);
        return json(await controller[action!](body));
      } catch (error) {
        if (error instanceof Refused) return errorReply(error.message, error.status);
        logError("request", error);
        return errorReply(internal, 500);
      } finally {
        schedule();
      }
    },
  });
  try {
    controller = open();
    schedule();
  } catch (error) {
    void server.stop(true);
    throw error;
  }
  return {
    port: server.port!,
    async close() {
      stopped = true;
      clearTimeout(timer);
      await server.stop(true);
      controller.db.close();
    },
  };
}
