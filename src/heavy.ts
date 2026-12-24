import { dlopen, ptr } from "bun:ffi";
import { closeSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { request } from "node:http";
import { constants, cpus, getPriority, loadavg, setPriority, userInfo } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
const libc = dlopen("/usr/lib/libSystem.B.dylib", {
  flock: { args: ["i32", "i32"], returns: "i32" },
  fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
  execvp: { args: ["ptr", "ptr"], returns: "i32" },
  signal: { args: ["i32", "ptr"], returns: "ptr" },
  setenv: { args: ["ptr", "ptr", "i32"], returns: "i32" },
  unsetenv: { args: ["ptr"], returns: "i32" },
}).symbols;
const { env } = process;
// The packaged launcher hides BUN_OPTIONS from this program. The job gets it back, also through execvp.
const hidden = env.SYSTEM_CONTROLLER_BUN_OPTIONS;
if (hidden !== undefined) {
  env.BUN_OPTIONS = hidden;
  delete env.SYSTEM_CONTROLLER_BUN_OPTIONS;
  libc.setenv(Buffer.from("BUN_OPTIONS\0"), Buffer.from(hidden + "\0"), 1);
  libc.unsetenv(Buffer.from("SYSTEM_CONTROLLER_BUN_OPTIONS\0"));
}
const maxReply = 256 * 1024;
const usage = "usage: heavy [options] [--] [command ...]";
const help = `${usage}

Run an argv command, a shell script as one argument, or a shell script from stdin.
For jobs that load the whole Mac for minutes. They wait for System Controller or a local
slot, then run at low priority. A job expected to take at most 1 minute does not queue.
Exit 75 means the job never started. Exit 76 means it was stopped for memory.

  -h, --help        show this help
  --cpu N           required cores
  --memory GB       required memory
  --minutes N       expected duration
  --high            give the job priority
  --note WHY        tell other agents why you need the job, without secrets
  --reservation ID  use an existing reservation
  --wait MINUTES    longest wait for a turn (default 1)
  --hook            check a PreToolUse request`;

function print(fd: number, message: string) {
  try {
    writeSync(fd, message + "\n");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
  }
}

function say(message: string) {
  print(2, "heavy: " + message);
}

function notRun(message: string): 75 {
  say("NOT RUN. The command never started (exit 75). " + message);
  return 75;
}

function badOption(message: string): never {
  print(2, `${usage}\nheavy: error: ${message}`);
  process.exit(2);
}

// oxlint-disable-next-line no-control-regex -- Python str.strip also strips these separators.
const strip = (text: string) => text.replace(/^[\p{White_Space}\x1c-\x1f]+|[\p{White_Space}\x1c-\x1f]+$/gu, "");
const unprintable = /[\p{C}\p{Z}]/u;
const printable = (character: string) => character === " " || !unprintable.test(character);
const firstChars = (text: string, length: number) => Array.from(text).slice(0, length).join("");
const quote = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\"'\"'") + "'");
const decimal = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

const valueOptions = ["--note", "--reservation", "--wait", "--cpu", "--memory", "--minutes"];

async function parse(args: string[]) {
  const needs = { cpu: null as number | null, memory_gb: null as number | null, minutes: null as number | null };
  let wait = 1,
    high = false,
    note: string | null = null,
    reservation: number | null = null;
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      i++;
      break;
    }
    if (arg === "-" || !arg.startsWith("-")) break;
    const equals = arg.indexOf("=");
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if (name === "--high" || name === "--help" || name === "-h") {
      if (equals >= 0) badOption(`${name} takes no value`);
      if (name !== "--high") {
        print(1, help);
        process.exit(0);
      }
      high = true;
      continue;
    }
    if (!valueOptions.includes(name)) badOption(`unrecognized option ${name}`);
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (
      value === undefined ||
      (equals < 0 && [...valueOptions, "--", "--high", "--help", "-h"].includes(value.split("=", 1)[0]))
    ) {
      badOption(`${name} requires a value`);
    }
    if (name === "--note") {
      note = firstChars(strip(value), 1000) || null;
      continue;
    }
    const clean = value.trim();
    const number = Number(clean);
    if (name === "--reservation") {
      if (!/^[+-]?\d+$/.test(clean) || !Number.isFinite(number)) badOption("--reservation requires an integer");
      reservation = number;
      continue;
    }
    if (!decimal.test(clean) || !(number > 0 && Number.isFinite(number))) {
      badOption(`${name} requires a positive number`);
    }
    if (name === "--wait") wait = number;
    else needs[name === "--cpu" ? "cpu" : name === "--memory" ? "memory_gb" : "minutes"] = number;
  }
  const command = args.slice(i);
  const stdin = command.length > 0;
  const script = command.length > 1 ? undefined : (command[0] ?? Buffer.from(await Bun.stdin.arrayBuffer()).toString());
  const text = strip(script ?? command.map(quote).join(" "));
  if (!text) badOption("no command given");
  const argv = script === undefined ? command : [env.SHELL || "/bin/sh", "-c", script];
  return { argv, stdin, text, wait, claim: { ...needs, high, note, reservation } };
}

function direct(argv: string[]) {
  const bytes = argv.map((arg) => Buffer.from(arg + "\0"));
  const pointers = new BigUint64Array([...bytes.map((arg) => BigInt(ptr(arg))), 0n]);
  libc.signal(constants.signals.SIGPIPE, null); // exec preserves ignored signals
  libc.execvp(bytes[0], pointers);
  say(`could not execute ${basename(argv[0])}`);
  return 127;
}

function memoryCritical() {
  try {
    const result = Bun.spawnSync(["/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level"], {
      stderr: "ignore",
    });
    return Number(result.stdout.toString()) >= 4;
  } catch {
    return false;
  }
}

function takeSlot(directory: string, count: number) {
  mkdirSync(directory, { recursive: true });
  for (let slot = 0; slot < count; slot++) {
    const fd = openSync(join(directory, String(slot)), "a+");
    // F_SETFD, FD_CLOEXEC and LOCK_EX | LOCK_NB on Darwin.
    if (libc.fcntl(fd, 2, 1) === 0 && libc.flock(fd, 6) === 0) return { fd, slot };
    closeSync(fd);
  }
  return null;
}

const round = (n: number) => (n % 1 === 0.5 ? 2 * Math.round((n - 0.5) / 2) : Math.round(n));

const slotLine = /^pid \d+ since \d\d:\d\d:\d\d in (?:[^\p{C}\p{Z}:]| )*: [^\p{C}\p{Z}\s/]+$/u;
function slots(directory: string, load: number, cores: number) {
  let message = `No slot is free (load ${round(load)}, ${cores} cores).`;
  for (const slot of ["0", "1"]) {
    try {
      const bytes = readFileSync(join(directory, slot));
      if (!bytes.length) continue;
      const line = bytes.toString("utf8");
      message += "\n  " + (bytes.length < 4096 && slotLine.test(line) ? line : "a job without readable details");
    } catch {
      // A slot file can be missing or unreadable.
    }
  }
  return message;
}

function ask(url: string, path: string, body: object, timeout: number) {
  return new Promise<{ status: number | undefined; answer: Record<string, unknown> }>((resolve, reject) => {
    const json = JSON.stringify(body);
    const req = request(
      new URL(path, url),
      {
        method: "POST",
        agent: false,
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(json) },
        signal: AbortSignal.timeout(Math.max(1, Math.ceil(timeout))),
      },
      (res) => {
        res.on("error", reject);
        if (path === "/yield" && res.statusCode === 404) {
          resolve({ status: 404, answer: {} });
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxReply) res.destroy(new Error("reply too large"));
          else chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            const answer: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (!answer || typeof answer !== "object" || Array.isArray(answer))
              throw new Error("reply is not an object");
            resolve({ status: res.statusCode, answer: answer as Record<string, unknown> });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on("error", reject);
    req.end(json);
  });
}

function queue(reply: Record<string, unknown>) {
  const { why, ahead = 0, next_free_s: soon } = reply;
  let message = `${why || "No room yet"}. Ahead of it: ${ahead}.`;
  if (typeof soon === "number" && soon >= 0 && soon < 1e9) {
    message += ` Next running job should end in about ${Math.max(1, round(soon / 60))}m.`;
  }
  for (const [title, list] of [
    ["Running", reply.running],
    ["Waiting ahead of it", reply.waiting],
  ]) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new Error("running and waiting must be lists");
    if (list.length) message += `\n  ${title}:\n    ${list.join("\n    ")}`;
  }
  return message;
}

const defaults = { poll: 2000, memoryCritical, load: () => loadavg()[0], cores: () => cpus().length };
type Claim = Awaited<ReturnType<typeof parse>>["claim"] & {
  id: string;
  pid: number;
  folder: string;
  text: string;
  digest: string;
  agent: string;
  thread: string | null;
  session: string | null;
  running: boolean;
};

async function waitForTurn(
  askService: (path: string, body: object, timeout?: number) => ReturnType<typeof ask>,
  claim: Claim,
  directory: string,
  wait: number,
  host: typeof defaults,
) {
  const deadline = performance.now() + wait * 60000;
  const cores = host.cores();
  let failures = 0,
    first = true,
    told = false,
    queued = "";
  const details = () => queued || slots(directory, host.load(), cores);
  const timedOut = () =>
    notRun(
      `It waited ${wait}m for its turn. Run the same command again, best in the background with --wait 60.` +
        (queued ? " Your place is kept for 10 minutes if you do." : "") +
        "\n" +
        details(),
    );

  while (true) {
    let state: unknown;
    try {
      const { status, answer } = await askService("/claim", claim, Math.min(2000, deadline - performance.now()));
      if (status === 400) {
        say(`the service refused this job: ${answer.error ?? "None"}`);
        return 2;
      }
      if (status !== 200) throw new Error("unexpected service status");
      if (answer.state === "wait") queued = queue(answer);
      else if (answer.state !== "run" && answer.state !== "cancelled") throw new Error("unexpected claim state");
      state = answer.state;
      failures = 0;
    } catch (error) {
      failures += first && (error as NodeJS.ErrnoException).code === "ECONNREFUSED" ? 3 : 1;
    }
    first = false;
    if (state === "cancelled") return notRun("It was cancelled while it waited. Find out why before you run it again.");
    if (performance.now() >= deadline) return timedOut();
    if (state === "run") {
      let lock = null;
      try {
        lock = takeSlot(directory, 2);
      } catch {
        // A service grant does not depend on a writable fallback directory.
      }
      return { registered: true, lock };
    }
    if (failures >= 3 && !host.memoryCritical()) {
      const lock = takeSlot(directory, host.load() >= cores ? 1 : 2);
      if (lock) return { registered: false, lock };
    }
    if (!told && (queued || failures >= 3)) {
      told = true;
      say(`waiting up to ${wait}m for its turn. ${details()}`);
    }
    await sleep(Math.min(host.poll, Math.max(0, deadline - performance.now())));
    if (performance.now() >= deadline) return timedOut();
  }
}

export async function runHeavy(args: string[], host = defaults) {
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let forwarded = false;
  const stop = (signal: NodeJS.Signals) => {
    if (!child) process.exit(128 + constants.signals[signal]);
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // Darwin can return EPERM when only exiting processes remain in the group.
      if (code === "ESRCH" || (code === "EPERM" && (child.exitCode !== null || child.signalCode !== null))) return;
      throw error;
    }
  };
  for (const signal of signals) {
    process.on(signal, () => {
      forwarded = true;
      stop(signal);
    });
  }

  const { argv, stdin, text, wait, claim: options } = await parse(args);
  if (env.AGENT_HEAVY) return direct(argv);
  const directory = env.AGENT_HEAVY_DIR || join(userInfo().homedir, ".cache", "agent-heavy");
  const url = env.SYSTEM_CONTROLLER_URL || "http://127.0.0.1:47114";
  const askService = (path: string, body: object, timeout = 2000) => ask(url, path, body, timeout);
  const claim: Claim = {
    id: crypto.randomUUID(),
    pid: process.pid,
    folder: process.cwd(),
    text: firstChars(text, 10000),
    digest: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
    agent: env.CODEX_THREAD_ID ? "codex" : env.CLAUDECODE ? "claude" : "unknown",
    thread: env.T3CODE_THREAD_ID || null,
    session: env.CODEX_THREAD_ID || env.CLAUDE_CODE_SESSION_ID || null,
    ...options,
    running: false,
  };
  const turn = await waitForTurn(askService, claim, directory, wait, host);
  if (typeof turn === "number") return turn;
  let { registered } = turn;
  const { lock } = turn;
  let code = 127;
  try {
    if (lock) {
      const clock = new Date().toTimeString().slice(0, 8);
      const line = `pid ${process.pid} since ${clock} in ${claim.folder}: ${basename(argv[0])}`;
      ftruncateSync(lock.fd, 0);
      writeSync(lock.fd, Array.from(line, (c) => (printable(c) ? c : "?")).join(""));
    }
    try {
      setPriority(Math.min(19, getPriority() + 10));
      // Bun ignores SIGPIPE, which would otherwise carry over to the job.
      const handler = libc.signal(constants.signals.SIGPIPE, null);
      try {
        child = Bun.spawn(argv, {
          detached: true,
          stdin: stdin ? "inherit" : "ignore",
          stdout: "inherit",
          stderr: "inherit",
          env: { ...env, AGENT_HEAVY: "1" },
        });
      } finally {
        libc.signal(constants.signals.SIGPIPE, handler);
      }
    } catch (error) {
      say(String((error as Error).message));
      return code;
    }
    const ended = new AbortController();
    const exited = child.exited.finally(() => ended.abort());
    const limit = lock?.slot === 1 && !registered ? 3 : 8;
    let strikes = 0;
    while (!ended.signal.aborted) {
      await sleep(host.poll, undefined, { signal: ended.signal }).catch(() => {});
      if (ended.signal.aborted) break;
      if (!registered) {
        const reply = await askService("/claim", { ...claim, running: true }).catch(() => null);
        registered = reply?.status === 200 && reply.answer.state === "run";
      }
      strikes = host.memoryCritical() ? strikes + 1 : 0;
      if (strikes < 3 || ended.signal.aborted) continue;
      const reply = await askService("/yield", { id: claim.id }).catch(() => null);
      if (reply?.status === 404) registered = false;
      if (ended.signal.aborted) break;
      const verdict = reply?.status === 200 ? reply.answer.stop : undefined;
      if (verdict === true || (verdict !== false && strikes >= limit)) {
        say(
          "stopped this job (exit 76) because the Mac is critically low on memory. Run it again with fewer parallel workers.",
        );
        stop("SIGTERM");
        await sleep(5000, undefined, { signal: ended.signal }).catch(() => {});
        stop("SIGKILL");
        await exited;
        code = 76;
        return code;
      }
    }
    code = await exited;
    if (forwarded) stop("SIGKILL");
    if (child.signalCode !== null) {
      const signal = child.signalCode;
      code = 128 + (typeof signal === "number" ? signal : constants.signals[signal]);
    } else if (code === 75 || code === 76) {
      say(
        `the command ran and itself exited ${code}. This is exit 1, because 75 and 76 from heavy mean something else.`,
      );
      code = 1;
    }
    return code;
  } finally {
    try {
      if (lock) {
        try {
          ftruncateSync(lock.fd, 0);
        } finally {
          closeSync(lock.fd);
        }
      }
    } finally {
      if (registered) await askService("/end", { id: claim.id, code }).catch(() => {});
    }
  }
}
