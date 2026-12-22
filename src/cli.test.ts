import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launcher, launchers, plist, ROOT } from "./install";
import { Mac } from "./mac";

const entry = join(ROOT, "system-controller");
function closedPort() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port!;
  return server.stop(true).then(() => String(port));
}

test("status explains the fallback when the service is down", async () => {
  const env = { ...process.env, SYSTEM_CONTROLLER_PORT: await closedPort() };
  const child = Bun.spawn([entry, "status"], { env, stdout: "pipe", stderr: "pipe" });
  expect(await child.exited).toBe(1);
  expect(await child.stderr.text()).toContain("the service is not running");
});

test("launchers isolate Bun from the caller's project and protect unrelated commands", async () => {
  const scratch = mkdtempSync(join(process.env.SYSTEM_CONTROLLER_DIR || tmpdir(), "launch-"));
  try {
    const home = join(scratch, "home ' space"),
      caller = join(scratch, "caller"),
      repository = join(scratch, "repo ' space");
    mkdirSync(caller);
    mkdirSync(repository);
    // Keep the repository-relative import usable while exercising shell quoting in the launcher path.
    writeFileSync(
      join(repository, "system-controller"),
      'if (process.env.CONTROLLER_TEST_ENV) throw Error("unexpected .env");\nawait import(' +
        JSON.stringify(entry) +
        ");\n",
    );
    writeFileSync(join(repository, "heavy"), "console.log('heavy')\n");
    writeFileSync(join(caller, "bunfig.toml"), 'preload = ["./malicious.ts"]\n');
    writeFileSync(join(caller, "malicious.ts"), "throw Error('unexpected preload');\n");
    writeFileSync(join(caller, ".env"), "CONTROLLER_TEST_ENV=loaded\n");
    launchers(home, process.execPath, true, repository);
    const command = join(home, ".local/bin/system-controller"),
      heavy = join(home, ".local/bin/heavy");
    const child = Bun.spawn([command, "status"], {
      cwd: caller,
      env: { PATH: "/usr/bin:/bin", SYSTEM_CONTROLLER_PORT: await closedPort() },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await child.exited).toBe(1);
    const output = await child.stderr.text();
    expect(output).toContain("the service is not running");
    expect(output).not.toContain("unexpected preload");
    expect(output).not.toContain("unexpected .env");
    expect(readFileSync(heavy, "utf8")).toContain("\x22$@\x22");
    const agent = plist(launcher(home, "system-controller"), "/log", ["--keep-cores", "3"], {});
    expect(agent).toContain(
      "&apos; space/.local/bin/system-controller</string><string>serve</string><string>--keep-cores</string><string>3</string>",
    );
    launchers(home, process.execPath, false);
    expect(existsSync(command)).toBe(false);
    expect(existsSync(heavy)).toBe(false);
    writeFileSync(heavy, "foreign");
    expect(() => launchers(home, process.execPath, true, repository)).toThrow("belongs to another installation");
    expect(existsSync(command)).toBe(false);
    launchers(home, process.execPath, false);
    expect(readFileSync(heavy, "utf8")).toBe("foreign");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("launcher replacement uses the stable Homebrew path and falls back to PATH", async () => {
  const scratch = mkdtempSync(join(process.env.SYSTEM_CONTROLLER_DIR || tmpdir(), "replacement-"));
  try {
    const command = launcher(scratch, "heavy"),
      root = join(scratch, "repo"),
      prefix = join(scratch, "brew");
    const stable = join(prefix, "bin/bun"),
      fallback = join(scratch, "fallback");
    mkdirSync(join(prefix, "bin"), { recursive: true });
    mkdirSync(root);
    writeFileSync(join(root, "heavy"), 'console.log("launched")');
    writeFileSync(join(root, "system-controller"), "");
    launchers(scratch, process.execPath, true, root);
    const previous = statSync(command).ino;
    symlinkSync(process.execPath, stable);
    launchers(scratch, join(prefix, "Cellar/bun/1.5.0/bin/bun"), true, root);
    expect(statSync(command).ino).not.toBe(previous);
    expect(readdirSync(join(scratch, ".local/bin")).sort()).toEqual(["heavy", "system-controller"]);
    const run = (PATH: string) => Bun.spawnSync([command], { env: { PATH } });
    expect(run("").stdout.toString()).toBe("launched\n");
    rmSync(stable);
    mkdirSync(fallback);
    symlinkSync(process.execPath, join(fallback, "bun"));
    expect(run(fallback).stdout.toString()).toBe("launched\n");
    const missing = run("");
    expect(missing.exitCode).toBe(127);
    expect(missing.stderr.toString()).toContain("install again");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin")("Mac readings match the live process", () => {
  const mac = new Mac(),
    info = mac.info(process.pid),
    use = mac.usage(process.pid);
  expect(info?.[0]).toBe(process.ppid);
  const group = Number(
    Bun.spawnSync(["/bin/ps", "-p", String(process.pid), "-o", "pgid="])
      .stdout.toString()
      .trim(),
  );
  expect(info?.[1]).toBe(group);
  expect(Math.abs(Date.now() / 1000 - Number(info?.[2]))).toBeLessThan(600);
  const usage = process.cpuUsage();
  expect(Math.abs(Number(use![0]) * mac.tick - (usage.user + usage.system) / 1e6)).toBeLessThan(0.05);
  expect(use?.[2]).toBeGreaterThan(0.001);
  expect(mac.read()[2]).toBeGreaterThan(1);
  expect(mac.read()[2]).toBeLessThan(mac.total[1]);
  expect(mac.info(2 ** 30)).toBeNull();
});
