import { expect, test } from "bun:test";
import { chmodSync, closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const entry = join(import.meta.dir, "../heavy");
const flags = ["--config=/dev/null", "--tsconfig-override=/dev/null", "--no-env-file", "--no-install"];
const wrap = (command: string) => JSON.stringify({ tool_name: "Bash", tool_input: { command } });

test("short-PATH launcher ignores caller configuration, and the hook recognizes commands and fails open", () => {
  const cwd = mkdtempSync(join(tmpdir(), "heavy-hook-test-"));
  try {
    const launcher = join(cwd, "launcher");
    writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" ${flags.join(" ")} "${entry}" "$@"\n`);
    chmodSync(launcher, 0o755);
    writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./missing-preload.ts"]\n');
    writeFileSync(join(cwd, "package.json"), '{"type":"commonjs","scripts":{"heavy":"exit 19"}}');
    writeFileSync(join(cwd, "tsconfig.json"), '{"compilerOptions":{"paths":{"*":["./missing.ts"]}}}');
    writeFileSync(join(cwd, ".env"), "HEAVY_TEST_LEAK=bad\nAGENT_HEAVY=1\n");
    writeFileSync(join(cwd, ".env.local"), "HEAVY_TEST_LEAK=also-bad\n");
    const env = {
      PATH: "/usr/bin:/bin",
      SHELL: "/bin/sh",
      HOME: cwd,
      AGENT_HEAVY_DIR: join(cwd, "locks"),
      SYSTEM_CONTROLLER_URL: "http://127.0.0.1:1",
    };
    const hook = (value: string) => {
      const result = Bun.spawnSync([launcher, "--hook"], { cwd, env, stdin: Buffer.from(value) });
      expect([result.exitCode, result.stderr.toString()]).toEqual([0, ""]);
      return result.stdout.toString();
    };
    const snippet = 'test -z "$HEAVY_TEST_LEAK" && test "$AGENT_HEAVY" = 1 && cat "$AGENT_HEAVY_DIR/0"';
    for (const launch of [[launcher], [process.execPath, ...flags, entry]]) {
      const job = Bun.spawnSync([...launch, snippet], { cwd, env, stdin: "ignore" });
      expect(job.exitCode).toBe(0);
      expect(job.stdout.toString()).toEndWith(": sh");
    }
    for (const command of [
      "bun test a.test.js",
      "cd x && rtk proxy timeout 300 bunx tsc -p .",
      "HOME=\"$d\" TMPDIR='/t' npm run test:unit",
      "rtk proxy sh -c 'for n in a b; do bun test \"$n\"; done'",
      "node node_modules/typescript/bin/tsc --noEmit",
      "for i in 1 2 3; do (bun test a.test.js > $i.log 2>&1) & done; wait",
      "for s in 1 2; do bun fuzz.mjs $s & done\nwait",
      "bun fuzz.mjs 1 & bun fuzz.mjs 2 &\nwait",
      "printf '%s\\n' a b | xargs -P 4 -I {} sh -c 'node {}'",
      "xargs -n 1 bun test",
      "cat ~/.local/bin/heavy; bun test",
      "~/dotfiles/ai/common/heavy true",
      "common/heavy true",
      'exec "$HOME/dotfiles/ai/common/heavy" --hook',
      "/bin/sh ./dotfiles/ai/common/heavy true",
    ]) {
      const value = JSON.parse(hook(wrap(command))).hookSpecificOutput;
      expect(value).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
      expect(value.permissionDecisionReason).toContain("~/.local/bin/heavy --wait 60 --note");
      expect(value.permissionDecisionReason).toContain("~/.local/bin/system-controller status");
      expect(value.permissionDecisionReason).toContain("Exit 75");
    }
    for (const command of [
      "git status && git log --oneline",
      "rg 'vitest|jest' package.json; cat rstest.config.ts",
      "grep -n 'a\\|rstest' x",
      "git commit -m 'Fix bun test, run `bun test a.test.js`'",
      "tsc --version",
      "bun run dev & P=$!; sleep 1; kill $P; wait $P",
      "curl a 2>&1 | tail; wait",
      "heavy <<'HEAVY'\nbun test a.test.js\nHEAVY",
      "~/.local/bin/heavy <<'HEAVY'\nbun test a.test.js\nHEAVY",
      'exec "$HOME/.local/bin/heavy" bun test',
      "cat ~/dotfiles/ai/common/heavy",
      "rg load ~/dotfiles/ai/common/heavy",
      "xargs -n 1 ~/.local/bin/heavy bun test",
      ...["if", "while", "until", "!", "printf x |", "T=$(mktemp -d)"].map(
        (before) => `${before} ~/.local/bin/heavy <<'HEAVY'\nbun test a.test.js\nHEAVY`,
      ),
    ])
      expect(hook(wrap(command))).toBe("");
    for (const bad of ["", "[]", '{"tool_input": {}}', '{"tool_input": {"command": 1}}']) expect(hook(bad)).toBe("");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("long ordinary shell inputs finish promptly", () => {
  const cwd = mkdtempSync(join(tmpdir(), "heavy-hook-timing-"));
  try {
    const env = {
      PATH: "/usr/bin:/bin",
      AGENT_HEAVY_DIR: join(cwd, "locks"),
      SYSTEM_CONTROLLER_URL: "http://127.0.0.1:1",
    };
    const cases = {
      assignments: "cat > .env <<EOF\n" + 'KEY="value"\n'.repeat(500) + "EOF\n",
      "plain assignments": "cat > .env <<EOF\n" + "KEY=value\n".repeat(8000) + "EOF\n",
      "word lines": "env\n".repeat(25_000),
      "unbroken line": "x".repeat(100_000),
      spaces: " ".repeat(100_000),
      ampersands: "& ".repeat(50_000),
      xargs: "xargs ".repeat(16_667),
      newlines: "a & b &" + "\n".repeat(100_000) + "true",
    };
    for (const [shape, command] of Object.entries(cases)) {
      const input = join(cwd, "input.json");
      writeFileSync(input, wrap(command));
      const stdin = openSync(input, "r");
      try {
        const start = performance.now();
        const result = Bun.spawnSync([process.execPath, ...flags, entry, "--hook"], { cwd, env, stdin, timeout: 100 });
        expect(performance.now() - start, shape).toBeLessThan(100);
        expect([result.exitCode, result.stdout.toString(), result.stderr.toString()], shape).toEqual([0, "", ""]);
      } finally {
        closeSync(stdin);
      }
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
