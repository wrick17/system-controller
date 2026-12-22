import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export const ROOT = Bun.isStandaloneExecutable ? dirname(realpathSync(process.execPath)) : dirname(import.meta.dir);
export const LABEL = "com.wrick17.system-controller";
const MARKER = "# Installed by System Controller";
const ISOLATION = "--config=/dev/null --tsconfig-override=/dev/null --no-env-file --no-install";
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const xml = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
const string = (s: string) => `<string>${xml(s)}</string>`;
export const launcher = (home: string, name: string) => join(home, ".local/bin", name);
export const programs = (home: string) => join(home, ".local/share/system-controller");

export function removeOldVersions(home: string, root = ROOT) {
  if (!existsSync(programs(home))) return;
  for (const name of readdirSync(programs(home)))
    if (name.startsWith("system-controller-") && name !== basename(root))
      rmSync(join(programs(home), name), { recursive: true, force: true });
}

/** The reserve flags of the installed service. A LaunchAgent that is missing or damaged has none. */
export function installedReserve(launchAgent: string): string[] {
  const result = Bun.spawnSync(
    ["/usr/bin/plutil", "-extract", "ProgramArguments", "json", "-o", "-", "--", launchAgent],
    { stdout: "pipe", stderr: "ignore" },
  );
  return result.exitCode ? [] : JSON.parse(result.stdout.toString()).slice(2);
}

export function write(path: string, content: string | Uint8Array, replace: boolean, mode = 0o755) {
  const temporary = `${path}.${randomUUID()}`;
  try {
    writeFileSync(temporary, content, { flag: "wx", mode });
    if (replace) renameSync(temporary, path);
    else linkSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Runs one recovery step. A failure must not skip the next step or hide the original error. */
export async function recover(step: () => unknown) {
  try {
    await step();
  } catch (error) {
    console.error("system-controller: recovery failed: " + (error instanceof Error ? error.message : "unknown error"));
  }
}

/** Writes or removes both launchers. The returned function puts the previous ones back. */
export function launchers(home: string, bun: string, install: boolean, root = ROOT) {
  const files = ["system-controller", "heavy"].map((name) => {
    const path = launcher(home, name),
      info = lstatSync(path, { throwIfNoEntry: false });
    const script = info?.isFile() ? readFileSync(path, "utf8") : "",
      ours = script.split("\n", 3)[1] === MARKER;
    if (info && !ours && install) throw new Error(`${path} already exists and belongs to another installation`);
    return { path, name, previous: ours ? script : undefined };
  });
  if (!install) {
    for (const { path, previous } of files) if (previous !== undefined) rmSync(path, { force: true });
    return () => {};
  }
  mkdirSync(dirname(files[0].path), { recursive: true });
  bun = bun.replace(/\/Cellar\/bun\/[^/]+\/bin\/bun$/, "/bin/bun");
  const written: typeof files = [];
  const restore = () => {
    for (const { path, previous } of written)
      void recover(() => (previous === undefined ? rmSync(path, { force: true }) : write(path, previous, true)));
  };
  try {
    for (const file of files) {
      const { path, name, previous } = file;
      const program = join(root, name + ".aot");
      // A program file runs only on the Bun that built it, so the packaged launcher never looks for another one.
      const start = existsSync(program)
        ? `if [ -n "\${BUN_OPTIONS-}" ]; then
  export SYSTEM_CONTROLLER_BUN_OPTIONS="$BUN_OPTIONS"
  unset BUN_OPTIONS
fi
exec ${quote(bun)} --aot-program-file ${quote(program)} "$@"`
        : `bun=${quote(bun)}
if [ ! -x "$bun" ]; then
  bun=$(command -v bun) || {
    echo 'System Controller: Bun is unavailable. Run ./system-controller install again.' >&2
    exit 127
  }
fi
exec "$bun" ${ISOLATION} ${quote(realpathSync(join(root, name)))} "$@"`;
      write(path, `#!/bin/sh\n${MARKER}\n${start}\n`, previous !== undefined);
      written.push(file);
    }
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}

export function plist(entry: string, log: string, args: string[], env: Record<string, string>) {
  const program = [entry, "serve", ...args].map(string).join("");
  const environment = Object.entries(env)
    .map(([key, value]) => `<key>${xml(key)}</key>${string(value)}`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key>${string(LABEL)}
<key>ProgramArguments</key><array>${program}</array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>Umask</key><integer>63</integer>
<key>StandardOutPath</key>${string(log)}
<key>StandardErrorPath</key>${string(log)}
<key>EnvironmentVariables</key><dict>${environment}</dict>
</dict></plist>
`;
}

export const mcpCommands = (install: boolean, port: number) =>
  install
    ? `claude mcp add --scope user --transport http system_controller http://127.0.0.1:${port}/mcp
codex mcp add system_controller --url http://127.0.0.1:${port}/mcp`
    : "claude mcp remove --scope user system_controller\ncodex mcp remove system_controller";
