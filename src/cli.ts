import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { userInfo } from "node:os";
import { Controller } from "./controller";
import { LABEL, launcher, launchers, mcpCommands, plist } from "./install";
import { Mac } from "./mac";
import { object } from "./input";
import { defaultReserve, type Pair } from "./rules";
import { logError, serve } from "./server";
import { render } from "./view";

const home = userInfo().homedir;
const data = resolve(process.env.SYSTEM_CONTROLLER_DIR || join(home, ".local/state/system-controller"));
const port = Number(process.env.SYSTEM_CONTROLLER_PORT || 47114);
const launchAgent = join(home, "Library/LaunchAgents", LABEL + ".plist");
const url = "http://127.0.0.1:" + port;
const help = `Decides when heavy agent jobs may start on this Mac, and shows who uses what.

  system-controller status           running and waiting jobs, reservations, capacity
  system-controller front TICKET     move a waiting job to the front
  system-controller cancel TICKET    remove a waiting job or a reservation
  system-controller install          run the service now and at every login
  system-controller uninstall        stop the service and remove it from login; the data stays
  system-controller serve            run the service in this terminal

Both install and serve accept --keep-cores N and --keep-memory GB.
The dashboard is at http://localhost:47114. docs/design.md is the contract.`;

function reserve(args: string[], total: Pair): Pair {
  const kept = defaultReserve(total);
  for (let i = 0; i < args.length; i += 2) {
    const option = args[i],
      value = Number(args[i + 1]),
      dimension = option === "--keep-cores" ? 0 : 1;
    if (option !== "--keep-cores" && option !== "--keep-memory") throw new Error("unknown option " + option);
    if (
      !Number.isFinite(value) ||
      value < 0 ||
      value > total[dimension] - 1 ||
      (dimension === 0 && !Number.isInteger(value))
    )
      throw new Error(option + " must leave at least " + (dimension === 0 ? "1 whole core" : "1 GB") + " for agents");
    kept[dimension] = value;
  }
  if (kept.some((n, i) => n > total[i] - 1))
    throw new Error("the reserve must leave at least 1 core and 1 GB for agents");
  return kept;
}

async function ask<T>(path: string, body?: object): Promise<T> {
  let result, response;
  try {
    response = await fetch(url + path, {
      proxy: "",
      signal: AbortSignal.timeout(10_000),
      ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    result = await response.json();
  } catch {
    throw new Error(
      "the service is not running, so heavy jobs share two slots instead. Start it with: system-controller install",
    );
  }
  if (!response.ok)
    throw new Error(object(result) && typeof result.error === "string" ? result.error : "request failed");
  return result as T;
}

function prepare() {
  mkdirSync(data, { recursive: true, mode: 0o700 });
  chmodSync(data, 0o700);
}

const launchctl = (...args: string[]) => Bun.spawnSync(["/bin/launchctl", ...args], { stdout: "pipe", stderr: "pipe" });
const domain = () => "gui/" + process.getuid!();

async function install(args: string[]) {
  reserve(args, new Mac().total);
  prepare();
  launchers(home, realpathSync(process.execPath), true);
  mkdirSync(dirname(launchAgent), { recursive: true });
  writeFileSync(
    launchAgent,
    plist(launcher(home, "system-controller"), join(data, "service.log"), args, {
      SYSTEM_CONTROLLER_DIR: data,
      SYSTEM_CONTROLLER_PORT: String(port),
    }),
  );
  launchctl("bootout", domain() + "/" + LABEL);
  let why = "";
  for (let attempt = 0; attempt < 10; attempt++) {
    const result = launchctl("bootstrap", domain(), launchAgent);
    if (!result.exitCode) {
      for (let wait = 0; wait < 20; wait++) {
        try {
          const response = await fetch(url + "/status", { proxy: "", signal: AbortSignal.timeout(500) });
          if (response.ok) {
            await response.json();
            console.log(
              "Installed. It runs now and at every login. See it with: system-controller status\n\n" +
                mcpCommands(true, port),
            );
            return;
          }
        } catch {
          /* The service may still be starting. */
        }
        await Bun.sleep(250);
      }
      throw new Error("launchctl loaded the service, but /status did not answer. See " + join(data, "service.log"));
    }
    why = result.stderr.toString().trim();
    await Bun.sleep(1000);
  }
  throw new Error("launchctl could not start it: " + why);
}

function uninstall() {
  const result = launchctl("bootout", domain() + "/" + LABEL);
  if (result.exitCode !== 0 && result.exitCode !== 3)
    throw new Error("launchctl could not stop it: " + result.stderr.toString().trim());
  rmSync(launchAgent, { force: true });
  launchers(home, "", false);
  console.log("Removed. The data is still in " + data + "\n\n" + mcpCommands(false, port));
}

async function main([command, ...args]: string[]) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("SYSTEM_CONTROLLER_PORT must be a port from 1 to 65535");
  if (command === "serve" || command === "install" || command === "uninstall") {
    if (process.platform !== "darwin") throw new Error(command + " requires macOS");
    if (command === "install") return install(args);
    if (command === "uninstall" && !args.length) return uninstall();
    if (command === "serve") {
      const mac = new Mac(),
        kept = reserve(args, mac.total);
      process.umask(0o077);
      logError();
      serve(port, () => {
        prepare();
        return new Controller(mac, data, undefined, undefined, undefined, kept);
      });
      return;
    }
  }
  if (command === "status" && !args.length) {
    console.log(render(await ask<Parameters<typeof render>[0]>("/status")));
    return;
  }
  if ((command === "front" || command === "cancel") && args.length === 1 && /^\d+$/.test(args[0])) {
    await ask("/" + command, { ticket: Number(args[0]) });
    console.log("Ticket " + args[0] + " is " + (command === "front" ? "at the front" : "cancelled") + ".");
    return;
  }
  console.log(help);
  if (args.length || (command && !["-h", "--help", "help"].includes(command))) process.exitCode = 2;
}

await main(process.argv.slice(2)).catch((error) => {
  console.error("system-controller: " + (error instanceof Error ? error.message : "failed"));
  process.exitCode = 1;
});
