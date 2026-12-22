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
import { dirname, join } from "node:path";
import { installedReserve, launcher, launchers, plist, programs, removeOldVersions, ROOT } from "./install";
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

test.skipIf(process.platform !== "darwin")(
  "packaged launchers ignore the caller and give BUN_OPTIONS to the job",
  () => {
    const scratch = mkdtempSync(join(process.env.SYSTEM_CONTROLLER_DIR || tmpdir(), "packaged-"));
    try {
      const home = join(scratch, "home ' space"),
        caller = join(scratch, "caller"),
        root = join(scratch, "program");
      mkdirSync(caller);
      mkdirSync(root);
      const build = Bun.spawnSync(
        [
          ...[process.execPath, "build", "--compile", "--aot", "--no-compile-runtime"],
          ...[join(ROOT, "src/heavy-hook.ts"), "--outfile", join(root, "heavy.aot")],
        ],
        { stdout: "ignore", stderr: "pipe" },
      );
      expect(build.exitCode, build.stderr.toString()).toBe(0);
      writeFileSync(join(root, "system-controller.aot"), "");
      writeFileSync(join(caller, "bunfig.toml"), 'preload = ["./malicious.ts"]\n');
      writeFileSync(join(caller, "malicious.ts"), "console.log('unexpected preload');\n");
      writeFileSync(join(caller, ".env"), "CONTROLLER_TEST_ENV=loaded\n");
      const undo = launchers(home, process.execPath, true, root);
      const script = 'echo "[$CONTROLLER_TEST_ENV][$BUN_OPTIONS][$SYSTEM_CONTROLLER_BUN_OPTIONS]"';
      const options = "--config=bunfig.toml --preload=./malicious.ts";
      for (const nested of [{}, { AGENT_HEAVY: "1" }]) {
        const result = Bun.spawnSync([launcher(home, "heavy"), "--", "/bin/sh", "-c", script], {
          cwd: caller,
          env: {
            PATH: "/usr/bin:/bin",
            BUN_OPTIONS: options,
            AGENT_HEAVY_DIR: join(scratch, "locks"),
            SYSTEM_CONTROLLER_URL: "http://127.0.0.1:1",
            ...nested,
          },
        });
        expect(result.stdout.toString()).toBe(`[][${options}][]\n`);
      }
      undo();
      expect(existsSync(launcher(home, "heavy"))).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "darwin")("install finds the reserve flags of the LaunchAgent", () => {
  const scratch = mkdtempSync(join(process.env.SYSTEM_CONTROLLER_DIR || tmpdir(), "reserve-"));
  try {
    const agent = join(scratch, "agent.plist"),
      flags = ["--keep-cores", "4", "--keep-memory", "6.5"];
    expect(installedReserve(agent)).toEqual([]);
    writeFileSync(agent, plist("/a & b/system-controller", "/log", flags, {}));
    expect(installedReserve(agent)).toEqual(flags);
    writeFileSync(agent, plist("/system-controller", "/log", [], {}));
    expect(installedReserve(agent)).toEqual([]);
    writeFileSync(agent, "damaged");
    expect(installedReserve(agent)).toEqual([]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a failed launcher write puts the finished one back", () => {
  const scratch = mkdtempSync(join(process.env.SYSTEM_CONTROLLER_DIR || tmpdir(), "partial-"));
  try {
    const complete = join(scratch, "complete"),
      partial = join(scratch, "partial"),
      command = launcher(scratch, "system-controller");
    for (const file of [
      join(complete, "system-controller"),
      join(complete, "heavy"),
      join(partial, "system-controller"),
    ]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "");
    }
    expect(() => launchers(scratch, process.execPath, true, partial)).toThrow("ENOENT");
    expect(existsSync(command)).toBe(false);
    launchers(scratch, process.execPath, true, complete);
    const previous = readFileSync(command, "utf8");
    expect(() => launchers(scratch, process.execPath, true, partial)).toThrow("ENOENT");
    expect(readFileSync(command, "utf8")).toBe(previous);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("only old version folders are removed", () => {
  const home = mkdtempSync(join(process.env.SYSTEM_CONTROLLER_DIR || tmpdir(), "versions-"));
  try {
    const current = join(programs(home), "system-controller-v2-b"),
      outside = join(home, "outside");
    removeOldVersions(home, current);
    for (const folder of [
      current,
      join(programs(home), "system-controller-v1-a"),
      join(programs(home), "notes"),
      outside,
    ])
      mkdirSync(folder, { recursive: true });
    writeFileSync(join(outside, "kept"), "");
    symlinkSync(outside, join(programs(home), "system-controller-link"));
    removeOldVersions(home, current);
    expect(readdirSync(programs(home)).sort()).toEqual(["notes", "system-controller-v2-b"]);
    expect(existsSync(join(outside, "kept"))).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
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
  const swap = Bun.spawnSync(["/usr/sbin/sysctl", "-n", "vm.swapusage"]).stdout.toString();
  // Other apps can move memory between the two readings.
  expect(Math.abs(mac.read()[3]! - Number(swap.match(/used = ([\d.]+)M/)![1]) / 1024)).toBeLessThan(0.5);
  expect(mac.info(2 ** 30)).toBeNull();
});
