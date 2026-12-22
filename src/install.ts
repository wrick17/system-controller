import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const ROOT = dirname(import.meta.dir);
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

export function launchers(home: string, bun: string, install: boolean, root = ROOT) {
  const files = ["system-controller", "heavy"].map((name) => {
    const path = launcher(home, name),
      info = lstatSync(path, { throwIfNoEntry: false });
    const ours = info?.isFile() && readFileSync(path, "utf8").split("\n", 3)[1] === MARKER;
    if (info && !ours && install) throw new Error(`${path} already exists and belongs to another installation`);
    return { path, name, ours };
  });
  if (install) mkdirSync(dirname(files[0].path), { recursive: true });
  bun = bun.replace(/\/Cellar\/bun\/[^/]+\/bin\/bun$/, "/bin/bun");
  for (const { path, name, ours } of files) {
    if (!install) {
      if (ours) rmSync(path, { force: true });
      continue;
    }
    const script = `#!/bin/sh
${MARKER}
bun=${quote(bun)}
if [ ! -x "$bun" ]; then
  bun=$(command -v bun) || {
    echo 'System Controller: Bun is unavailable. Run ./system-controller install again.' >&2
    exit 127
  }
fi
exec "$bun" ${ISOLATION} ${quote(realpathSync(join(root, name)))} "$@"
`;
    const temporary = `${path}.${randomUUID()}`;
    try {
      writeFileSync(temporary, script, { flag: "wx", mode: 0o755 });
      if (ours) renameSync(temporary, path);
      else linkSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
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
