import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Controller } from "./controller";
import { serve } from "./server";
import { Fake } from "./test-machine";

let folder: string, mac: Fake, controller: Controller, server: ReturnType<typeof serve>;
let title: ConstructorParameters<typeof Controller>[4];
beforeEach(() => {
  folder = mkdtempSync(join(process.env.SYSTEM_CONTROLLER_DIR || tmpdir(), "http-"));
  mac = new Fake();
  title = async (name) => ({ title: name, parent: null });
  server = serve(0, () => {
    controller = new Controller(
      mac,
      folder,
      () => mac.now,
      async () => mac.advance(0.25),
      (name) => title!(name),
    );
    return controller;
  });
});
afterEach(async () => {
  await server.close();
  rmSync(folder, { recursive: true, force: true });
});

function request(path: string, body?: unknown, overrides: RequestInit = {}) {
  return fetch("http://127.0.0.1:" + server.port + path, {
    proxy: "",
    method: body === undefined ? "GET" : "POST",
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
    ...overrides,
  });
}

const json = async <T>(response: Response | Promise<Response>) => (await (await response).json()) as T;
function claim(id: string, pid: number, fields = {}) {
  mac.add(pid);
  return { id, pid, folder: "/x", text: "bun test", digest: "0".repeat(64), cpu: 6, ...fields };
}

test("two simultaneous claims cannot get the same capacity", async () => {
  for (let i = 0; i < 20; i++) {
    const bodies = [claim("a", 50, { minutes: 5 }), claim("b", 51, { minutes: 5 })];
    const replies = await Promise.all(
      bodies.map(async (body) => (await json<{ state: string }>(request("/claim", body))).state),
    );
    expect(replies.sort()).toEqual(["run", "wait"]);
    for (const { id } of bodies) expect(await (await request("/end", { id, code: 0 })).json()).toEqual({ ended: true });
  }
});

test("only local JSON with valid fields and a bounded body is accepted", async () => {
  expect((await request("/status")).status).toBe(200);
  expect((await request("/status", undefined, { headers: { Host: "localhost:" + server.port } })).status).toBe(200);
  expect((await request("/status", undefined, { headers: { Host: "foreign.test:" + server.port } })).status).toBe(403);
  expect((await request("/mcp", {}, { headers: { Origin: "" } })).status).toBe(403);
  expect((await request("/cancel", {}, { headers: { "Content-Type": "text/plain" } })).status).toBe(415);
  await request("/claim", claim("runs", 60, { cpu: 10 }));
  await request("/claim", claim("waits", 61));
  const start = (origin: string) =>
    request("/start", { ticket: 2 }, { headers: { "Content-Type": "application/json", Origin: origin } });
  for (const foreign of ["null", "https://evil.test", "http://127.0.0.1:1", "http://localhost:" + server.port])
    expect((await start(foreign)).status).toBe(403);
  expect((await start("http://127.0.0.1:" + server.port)).status).toBe(200);
  expect((await request("/claim", " ".repeat(256 * 1024 + 1))).status).toBe(413);
  for (const invalid of [
    "{",
    [],
    {},
    { ...claim("x", 10), cpu: "nan" },
    { ...claim("y", 11), pid: 2 ** 40 },
    { ticket: true },
  ]) {
    const response = await request("/claim", invalid);
    expect(response.status).toBe(400);
    expect(Object.keys(await json<object>(response))).toEqual(["error"]);
  }
});

test("the dashboard has hashes for its inline code and displays notes as text", async () => {
  const response = await request("/"),
    page = await response.text(),
    policy = response.headers.get("Content-Security-Policy");
  expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
  expect(policy).toContain("default-src 'none'");
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).not.toContain("unsafe");
  for (const tag of ["style", "script"]) {
    const raw = page.split("<" + tag + ">")[1].split("</" + tag + ">")[0];
    expect(policy).toContain(tag + "-src 'sha256-" + createHash("sha256").update(raw).digest("base64") + "'");
  }
  expect(page).not.toMatch(
    /innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment|DOMParser|setHTML/,
  );
  expect((await request("/", undefined, { headers: { Host: "evil.test" } })).status).toBe(403);
  const note = "<img src=x onerror=alert(1)>";
  await request("/claim", claim("html", 50, { note }));
  expect((await json<Awaited<ReturnType<Controller["status"]>>>(request("/status"))).running[0].note).toBe(note);
});

test("slow thread and parent titles do not delay claims and are cached", async () => {
  const pending = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>(),
    calls: string[] = [];
  title = async (thread) => {
    calls.push(thread);
    if (thread === "child") {
      entered.resolve();
      await pending.promise;
      return { title: "Fix tests", parent: "parent" };
    }
    return { title: "Release", parent: null };
  };
  await request("/claim", claim("a", 50, { cpu: 1, thread: "child" }));
  const view = request("/status");
  await entered.promise;
  try {
    expect(await (await request("/claim", claim("b", 51, { cpu: 1 }))).json()).toEqual({ state: "run" });
  } finally {
    pending.resolve();
  }
  expect((await json<Awaited<ReturnType<Controller["status"]>>>(view)).running[0].title).toBe(
    "Fix tests (sub-agent of Release)",
  );
  await request("/status");
  expect(calls).toEqual(["child", "parent"]);
});

test("MCP handshake and tools round trip", async () => {
  const call = async <T extends object>(method: string, params = {}): Promise<T> => {
    const response = await request("/mcp", { jsonrpc: "2.0", id: 7, method, params });
    expect(response.status).toBe(200);
    const body = await json<{ id: number; result?: T; error?: T }>(response);
    expect(body.id).toBe(7);
    return (body.result ?? body.error)!;
  };
  const tool = async (name: string, args = {}) => {
    const result = await call<{ content: { text: string }[]; isError: boolean }>("tools/call", {
      name,
      arguments: args,
    });
    return { text: result.content[0].text, failed: result.isError };
  };
  expect(await call("initialize", { protocolVersion: "2025-06-18" })).toMatchObject({ protocolVersion: "2025-06-18" });
  expect(await call("initialize", { protocolVersion: "2099-01-01" })).toMatchObject({ protocolVersion: "2025-11-25" });
  const notification = await request("/mcp", { jsonrpc: "2.0", method: "notifications/initialized" });
  expect(notification.status).toBe(202);
  expect(await notification.text()).toBe("");
  expect(await call("ping")).toEqual({});
  expect((await call<{ tools: { name: string }[] }>("tools/list")).tools.map((t) => t.name)).toEqual([
    "usage",
    "check_fit",
    "reserve",
    "cancel_reservation",
    "set_note",
    "set_minutes",
  ]);
  expect(await call("unknown")).toMatchObject({ code: -32601 });
  for (const method of ["GET", "DELETE"]) expect((await request("/mcp", undefined, { method })).status).toBe(405);
  expect(
    (
      await request(
        "/mcp",
        {},
        { headers: { "Content-Type": "application/json", "MCP-Protocol-Version": "2026-07-28" } },
      )
    ).status,
  ).toBe(400);
  expect((await tool("check_fit", { cpu: 8 })).text).toContain("would start now");
  expect(
    (await tool("reserve", { cpu: 8, memory_gb: 4, minutes: 30, note: "load test", agent: "codex" })).text,
  ).toContain("Ticket 1");
  expect((await tool("check_fit", { cpu: 8 })).text).toContain("would wait: needs 8 cores, 2 free");
  await tool("set_note", { ticket: 1, note: "second try" });
  expect((await tool("usage")).text).toContain("Note: second try");
  expect(await tool("set_minutes", { ticket: 1, minutes: 5 })).toEqual({
    text: "ticket 1 is not a waiting or running job; the end of a reservation is fixed",
    failed: true,
  });
  expect(await tool("cancel_reservation", { ticket: 1 })).toEqual({
    text: "Reservation 1 is cancelled.",
    failed: false,
  });
  expect((await tool("cancel_reservation", { ticket: 1 })).failed).toBe(true);
  expect((await tool("reserve", { cpu: 1 })).failed).toBe(true);
});

test("unknown yield is 404 and failed writes return a generic JSON 500", async () => {
  expect((await request("/yield", { id: "gone" })).status).toBe(404);
  await request("/claim", claim("running", 50));
  controller.db.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON entries BEGIN SELECT RAISE(ABORT, 'should stay private'); END",
  );
  const response = await request("/end", { id: "running", code: 0 });
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: "internal error, see the log of system-controller" });
  expect((await json<Awaited<ReturnType<Controller["status"]>>>(request("/status"))).running).toHaveLength(1);
});
