import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";

const entry = join(import.meta.dir, "../heavy");
const flags = ["--config=/dev/null", "--tsconfig-override=/dev/null", "--no-env-file", "--no-install"];
const absent = "http://127.0.0.1:1";
let folder: string;
let env: Record<string, string | undefined>;
let services: Bun.Server<undefined>[];
let jobs: Pick<Bun.Subprocess, "exitCode" | "signalCode" | "kill" | "exited">[];

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "heavy-test-")));
  env = { ...process.env, AGENT_HEAVY_DIR: folder, SYSTEM_CONTROLLER_URL: absent, SHELL: "/bin/sh" };
  for (const key of ["AGENT_HEAVY", "CODEX_THREAD_ID", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "T3CODE_THREAD_ID"])
    delete env[key];
  services = [];
  jobs = [];
  writeFileSync(
    join(folder, "run.ts"),
    `
    import { runHeavy } from ${JSON.stringify(join(import.meta.dir, "heavy.ts"))};
    import { existsSync, writeFileSync } from "node:fs";
    let checks = 0;
    process.exitCode = await runHeavy(process.argv.slice(2), {
      poll: 40,
      load: () => Number(process.env.TEST_LOAD || 1),
      cores: () => 8,
      memoryCritical: () => {
        if (!process.env.TEST_ALWAYS_CRITICAL && !(process.env.TEST_CRITICAL && existsSync("pid"))) return false;
        writeFileSync("checks", String(++checks));
        return true;
      },
    });
  `,
  );
});

afterEach(async () => {
  for (const job of jobs) if (job.exitCode === null && job.signalCode === null) job.kill();
  for (const service of services) await service.stop(true);
  await Promise.all(jobs.map((job) => job.exited));
  rmSync(folder, { recursive: true, force: true });
});

function service(reply: (path: string, earlier: number) => Response = () => Response.json({ state: "run" })) {
  const calls = new Map<string, Record<string, unknown>[]>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const bodies = calls.get(path) ?? [];
      calls.set(path, bodies);
      const count = bodies.length;
      bodies.push((await req.json()) as Record<string, unknown>);
      return reply(path, count);
    },
  });
  services.push(server);
  env.SYSTEM_CONTROLLER_URL = server.url.href;
  expect(server.port).not.toBe(47114);
  return (path = "/claim") => calls.get(path) ?? [];
}

function start(args: string[], options: { stdin?: string; direct?: boolean; cwd?: string } = {}) {
  const file = options.direct ? entry : join(folder, "run.ts");
  const child = Bun.spawn([process.execPath, ...flags, file, ...args], {
    cwd: options.cwd ?? folder,
    env,
    stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  jobs.push(child);
  return child;
}

async function finish(child: ReturnType<typeof start>) {
  const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  return { code, out, err };
}

const run = (args: string[], options?: Parameters<typeof start>[1]) => finish(start(args, options));
const digest = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

async function until(ready: () => boolean) {
  for (let deadline = performance.now() + 3000; performance.now() < deadline;) {
    if (ready()) return;
    await Bun.sleep(10);
  }
  expect(ready()).toBe(true);
}

function alive(pid: number) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

// Use Python's flock so this also checks the lock files across runtimes.
async function holdSlots(...slots: string[]) {
  const child = Bun.spawn(
    [
      "python3",
      "-c",
      "import fcntl,sys; files=[open(p,'a+') for p in sys.argv[1:]]; " +
        "[fcntl.flock(f,fcntl.LOCK_EX) for f in files]; print('ready',flush=True); sys.stdin.read()",
      ...slots,
    ],
    { cwd: folder, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  jobs.push(child);
  const reader = child.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n");
  reader.releaseLock();
  return () => child.stdin.end();
}

test("input forms, nice, exit status, option parsing and nesting", async () => {
  expect(await run(["sh", "-c", 'echo "$1"; exit 7', "x", "a b"])).toEqual({ code: 7, out: "a b\n", err: "" });
  expect((await run(["echo a; echo b"])).out).toBe("a\nb\n");
  const script = await run([], { stdin: 'echo "it\'s"; ps -o nice= -p $$\n' });
  const [word, nice] = script.out.split("\n");
  expect([word, Number(nice)]).toEqual(["it's", Math.min(19, getPriority() + 10)]);
  expect((await run(["no-such-program-x", "a"])).code).toBe(127);
  expect((await run(["--wait", "5", "--cpu", "2", "--", "sh", "-c", "echo $0 $1", "--wait", "x"])).out).toBe(
    "--wait x\n",
  );
  expect((await run(["printf", "%s ", "--cpu", "--", "y"])).out).toBe("--cpu -- y ");
  expect((await run(["--minutes", "3"], { stdin: "echo script; cat\n" })).out).toBe("script\n");
  for (const args of [
    ["--nope", "true"],
    ["--cpu", "0", "true"],
    ["--cpu", "1_000", "true"],
    ["--wait", "nan", "true"],
    ["--reservation", "x", "true"],
    [],
  ]) {
    expect(await run(args)).toMatchObject({ code: 2, out: "" });
  }
  const nested = `${entry} '${entry} echo deep'`;
  expect(await run([nested], { direct: true })).toEqual({ code: 0, out: "deep\n", err: "" });
  expect(await run(["cat", "-u"], { stdin: "piped\n", direct: true })).toEqual({ code: 0, out: "piped\n", err: "" });
});

test("slots follow load and memory", async () => {
  env.TEST_LOAD = "99";
  const line = 'cat "$AGENT_HEAVY_DIR/0"';
  expect((await run([line])).out).toEndWith(": sh");
  const release = await holdSlots("0");
  expect((await run(["--wait", "0.003", "true"])).code).toBe(75);
  env.TEST_LOAD = "1";
  expect((await run(['cat "$AGENT_HEAVY_DIR/1"'])).out).toEndWith(": sh");
  const second = await holdSlots("1");
  expect((await run(["--wait", "0.003", "true"])).code).toBe(75);
  await second();
  await release();
  env.TEST_ALWAYS_CRITICAL = "1";
  expect((await run(["--wait", "0.003", "true"])).code).toBe(75);
  delete env.TEST_ALWAYS_CRITICAL;
  expect((await run([line])).out).toEndWith(": sh");
});

test("the service grants the job and receives the same claim on every poll", async () => {
  const calls = service((path, earlier) =>
    Response.json(
      path === "/claim" && earlier < 3
        ? {
            state: "wait",
            ticket: 12,
            ahead: 2,
            why: "needs 4 cores, 1.5 free",
            next_free_s: 240,
            running: ["#9 claude bun test in ~/x. Note: release build"],
            waiting: ["#11 codex tsc in ~/y, high. Note: demo"],
          }
        : { state: "run" },
    ),
  );
  Object.assign(env, {
    http_proxy: absent,
    HTTP_PROXY: absent,
    T3CODE_THREAD_ID: "thread-1",
    CLAUDECODE: "1",
    CLAUDE_CODE_SESSION_ID: "claude-id",
    CODEX_THREAD_ID: "codex-id",
  });
  const script = 'cat "$AGENT_HEAVY_DIR/0"; echo secret-word >&2; exit 7\n';
  const job = start(
    ["--cpu", "2", "--memory", "1.5", "--minutes", "3", "--high", "--note", "- release build", "--reservation", "9"],
    { stdin: script },
  );
  const result = await finish(job);
  expect(result.code).toBe(7);
  expect(result.out).toStartWith(`pid ${job.pid} since `);
  expect(result.out).toEndWith(`in ${folder}: sh`);
  expect(result.err).toContain(
    "needs 4 cores, 1.5 free. Ahead of it: 2. Next running job should end in about 4m.\n" +
      "  Running:\n    #9 claude bun test in ~/x. Note: release build\n" +
      "  Waiting ahead of it:\n    #11 codex tsc in ~/y, high. Note: demo\n",
  );
  const [{ id }] = calls();
  expect(calls()).toEqual(
    Array(4).fill({
      id,
      pid: job.pid,
      folder,
      text: script.trim(),
      digest: digest(script.trim()),
      agent: "codex",
      thread: "thread-1",
      session: "codex-id",
      cpu: 2,
      memory_gb: 1.5,
      minutes: 3,
      high: true,
      note: "- release build",
      reservation: 9,
      running: false,
    }),
  );
  expect(calls("/end")).toEqual([{ id, code: 7 }]);
});

test("long commands are capped in characters and the entire text is hashed", async () => {
  const calls = service();
  const script = "true " + "🦜".repeat(30000);
  await run(["--note", "n".repeat(300000)], { stdin: script });
  expect(calls()[0]).toMatchObject({
    high: false,
    note: "n".repeat(1000),
    text: "true " + "🦜".repeat(9995),
    digest: digest(script),
  });
});

test("argv quoting and the digest are Python-compatible", async () => {
  const calls = service();
  env.CLAUDECODE = "1";
  env.CLAUDE_CODE_SESSION_ID = "claude-id";
  const result = await run(["/bin/echo", "", "a b", "a'b", "🚀", "a\n", "x@y/%+=:,.-"]);
  const text = `/bin/echo '' 'a b' 'a'"'"'b' '🚀' 'a\n' x@y/%+=:,.-`;
  expect(result.code).toBe(0);
  expect(calls()[0]).toMatchObject({ text, digest: digest(text), agent: "claude", session: "claude-id" });
});

test("jobs that never start report timeout, cancellation or refusal", async () => {
  for (const [response, code, phrase] of [
    [{ state: "wait", why: "full", next_free_s: -1 }, 75, "Your place is kept for 10 minutes"],
    [{ state: "cancelled" }, 75, "cancelled"],
    [{ error: "unknown reservation 9" }, 2, "unknown reservation 9"],
  ] as const) {
    const calls = service(() => Response.json(response, { status: code === 2 ? 400 : 200 }));
    const result = await run(["--wait", "0.003", "touch", "ran"]);
    expect(result).toMatchObject({ code, out: "" });
    expect(result.err).toContain(phrase);
    expect(result.err.includes("heavy: NOT RUN")).toBe(code === 75);
    expect(result.err).not.toContain("Next running job");
    expect(calls("/end")).toEqual([]);
  }
  env.SYSTEM_CONTROLLER_URL = absent;
  await holdSlots("0", "1");
  const result = await run(["--wait", "0.003", "touch", "ran"]);
  expect(result.code).toBe(75);
  expect(result.err).not.toContain("place is kept");
  expect(existsSync(join(folder, "ran"))).toBe(false);
});

test("fallback registers the running job with its original ID", async () => {
  const calls = service((path, earlier) =>
    path === "/claim" && earlier < 5 ? Response.json({}, { status: 500 }) : Response.json({ state: "run" }),
  );
  expect((await run(["sleep", "0.35"])).code).toBe(0);
  const claims = calls();
  expect(claims.map((claim) => claim.running)).toEqual([false, false, false, true, true, true]);
  expect(new Set(claims.map((claim) => claim.id))).toEqual(new Set([claims[0].id]));
  expect(calls("/end")).toEqual([{ id: claims[0].id, code: 0 }]);
});

test("two request timeouts do not trigger fallback", async () => {
  const calls = service((path, earlier) =>
    path === "/claim" && earlier < 2
      ? new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(new TextEncoder().encode("{"));
            },
          }),
        )
      : Response.json({ state: "run" }),
  );
  expect(await run(["echo", "job"])).toMatchObject({ code: 0, out: "job\n" });
  expect(calls().map((claim) => claim.running)).toEqual([false, false, false]);
}, 9000);

test("a hung request is bounded by the one wait deadline", async () => {
  service(() => new Response(new ReadableStream()));
  const start = performance.now();
  const result = await run(["--wait", "0.003", "touch", "ran"]);
  expect(result.code).toBe(75);
  expect(performance.now() - start).toBeLessThan(1000);
  expect(existsSync(join(folder, "ran"))).toBe(false);
});

test("malformed and oversized replies count as failed requests", async () => {
  for (const extra of [{ running: 1 }, { waiting: "text" }, { why: "x".repeat(300000) }]) {
    const calls = service(() => Response.json({ state: "wait", ...extra }));
    expect(await run(["echo", "job"])).toMatchObject({ code: 0, out: "job\n" });
    expect(calls()).toHaveLength(3);
  }
});

test("exit status 75 and 76 from a job are reported as 1", async () => {
  const calls = service();
  for (const code of [75, 76]) {
    const result = await run([`exit ${code}`]);
    expect(result.code).toBe(1);
    expect(result.err).toContain(`itself exited ${code}`);
    expect(result.err).not.toContain("NOT RUN");
  }
  expect(calls("/end").map((body) => body.code)).toEqual([1, 1]);
});

test("lock details hide old commands and replace controls in new paths", async () => {
  await holdSlots("0", "1");
  const good = "pid 1 since 12:00:00 in /x y: bun";
  for (const line of [
    good,
    "pid 1 since 12:00:00 in /x: bun test --token secret",
    "pid 1 since 12:00:00 in /x: sh -c 'curl -H Auth: secret",
    "pid 1 since 12:00:00 in /\x1b[2Jsecret: bun",
  ]) {
    writeFileSync(join(folder, "0"), line);
    const result = await run(["--wait", "0.003", "true"]);
    expect(result.code).toBe(75);
    expect(result.err).toContain(line === good ? good : "a job without readable details");
    expect(result.err).not.toContain("secret");
  }
  service();
  env.AGENT_HEAVY_DIR = join(folder, "free");
  const cwd = join(folder, "a\x1b\nb");
  mkdirSync(cwd);
  expect((await run(['cat "$AGENT_HEAVY_DIR/0"'], { cwd })).out).toEndWith("/a??b: sh");
});

test("while slots are held the service can recover and grant the job", async () => {
  await holdSlots("0", "1");
  const calls = service((_, earlier) =>
    earlier < 6 ? Response.json({}, { status: 500 }) : Response.json({ state: "run" }),
  );
  expect(await run(["echo", "job"])).toMatchObject({ code: 0, out: "job\n" });
  expect(calls()).toHaveLength(7);
});

for (const [signal, code] of [
  ["SIGTERM", 143],
  ["SIGINT", 130],
  ["SIGHUP", 129],
] as const) {
  test(`${signal} ends waiting immediately`, async () => {
    const calls = service(() => new Response(new ReadableStream()));
    const child = start(["touch", "ran"], { direct: true });
    await until(() => calls().length > 0);
    const sent = performance.now();
    child.kill(signal);
    expect((await finish(child)).code).toBe(code);
    expect(performance.now() - sent).toBeLessThan(750);
    expect(existsSync(join(folder, "ran"))).toBe(false);
  });
}

const groupJob = "sleep 30 & echo $! > pid; wait";
const readPid = (file = "pid") => Number(readFileSync(join(folder, file), "utf8"));
const hasPid = (file = "pid") => existsSync(join(folder, file)) && readPid(file) > 0;

for (const [signal, code] of [
  ["SIGTERM", 143],
  ["SIGINT", 130],
  ["SIGHUP", 129],
] as const) {
  test(`${signal} reaches the running process group`, async () => {
    const calls = service();
    const script = signal === "SIGINT" ? "trap 'exit 130' INT; " + groupJob : groupJob;
    const child = start([script], { direct: true });
    await until(() => hasPid());
    const inner = readPid();
    child.kill(signal);
    expect((await finish(child)).code).toBe(code);
    await until(() => !alive(inner));
    expect(calls("/end")[0].code).toBe(code);
  });
}

test("the direct child leads its own group and cannot keep a slot after SIGKILL", async () => {
  const child = start(["echo $$ > pid; exec sleep 30"], { direct: true });
  await until(() => hasPid());
  const leader = readPid();
  try {
    const { stdout } = Bun.spawnSync(["ps", "-o", "ppid=,pgid=,nice=", "-p", String(leader)]);
    expect(stdout.toString().trim().split(/\s+/).map(Number)).toEqual([
      child.pid,
      leader,
      Math.min(19, getPriority() + 10),
    ]);
    const busy = Bun.spawnSync(
      ["python3", "-c", "import fcntl; fcntl.flock(open('0'), fcntl.LOCK_EX | fcntl.LOCK_NB)"],
      { cwd: folder },
    );
    expect(busy.exitCode).not.toBe(0);
    child.kill("SIGKILL");
    await child.exited;
    expect(alive(leader)).toBe(true);
    const release = await holdSlots("0");
    await release();
  } finally {
    if (alive(leader)) process.kill(leader, "SIGKILL");
  }
});

test("stdout is complete across large writes and downstream pipe closure", async () => {
  const bytes = 512 * 1024;
  const filled = await run(["/bin/sh", "-c", `head -c ${bytes} /dev/zero`], { direct: true });
  expect(filled).toEqual({ code: 0, out: "\0".repeat(bytes), err: "" });
  // A macOS Bun stdio socket suppresses SIGPIPE. Use a real pipe as a shell does.
  const pipe = Bun.spawnSync(
    [
      "python3",
      "-c",
      `
import subprocess, sys
with subprocess.Popen(sys.argv[1:] + ["/usr/bin/yes", "line"], stdout=subprocess.PIPE) as job:
    assert job.stdout.readline() == b"line\\n"
    job.stdout.close()
    assert job.wait(timeout=3) == 141
`,
      process.execPath,
      ...flags,
      entry,
    ],
    { cwd: folder, env },
  );
  expect([pipe.exitCode, pipe.stderr.toString()]).toEqual([0, ""]);
});

async function stoppedAfter(expected: number) {
  env.TEST_CRITICAL = "1";
  const result = await run([groupJob]);
  expect(result).toMatchObject({ code: 76 });
  expect(result.err).toContain("exit 76");
  await until(() => !alive(readPid()));
  expect(Number(readFileSync(join(folder, "checks"), "utf8"))).toBe(expected);
}

test("lasting critical memory stops the group after eight checks", async () => {
  await stoppedAfter(8);
});

test("the unregistered second slot gives way after three checks", async () => {
  await holdSlots("0");
  await stoppedAfter(3);
});

test("the service can keep a job alive past eight checks", async () => {
  const calls = service((path, earlier) =>
    Response.json(path === "/yield" ? { stop: earlier >= 12 } : { state: "run" }),
  );
  await stoppedAfter(15);
  expect(calls("/end")[0].code).toBe(76);
});

test("a 404 on yield triggers registration with running true", async () => {
  const calls = service((path, earlier) =>
    path !== "/yield"
      ? Response.json({ state: "run" })
      : earlier === 0
        ? new Response(null, { status: 404 })
        : Response.json({ stop: true }),
  );
  await stoppedAfter(4);
  expect(calls().map((claim) => claim.running)).toEqual([false, true]);
  expect(calls("/end")[0].code).toBe(76);
});

test("failed yield replies do not keep a job alive", async () => {
  service((path) => (path === "/yield" ? Response.json({}, { status: 500 }) : Response.json({ state: "run" })));
  await stoppedAfter(8);
});
