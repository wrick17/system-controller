import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Controller } from "./controller";
import { cpuSpent, defaultReserve, members } from "./rules";
import { summary } from "./input";

import { Fake } from "./test-machine";

let folder: string, mac: Fake, controller: Controller;
const digest = (command: string) => createHash("sha256").update(command).digest("hex");
const open = (
  title: ConstructorParameters<typeof Controller>[4] = async (thread) => ({ title: thread, parent: null }),
  titleLimit?: () => Promise<void>,
) =>
  new Controller(
    mac,
    folder,
    () => mac.now,
    async () => mac.advance(0.25),
    title,
    undefined,
    titleLimit,
  );
beforeEach(() => {
  folder = mkdtempSync(join(process.env.SYSTEM_CONTROLLER_DIR || tmpdir(), "unit-"));
  mac = new Fake();
  controller = open();
});
afterEach(() => {
  controller.db.close();
  rmSync(folder, { recursive: true, force: true });
});

type Fields = Record<string, unknown> & { pid?: number; command?: string };
function body(
  id: string,
  { pid = parseInt(digest(id).slice(0, 6), 16) + 100, command = "bun test " + id, ...fields }: Fields = {},
) {
  if (!mac.rows.has(pid)) mac.add(pid);
  return { id, pid, folder: "/x", text: command, digest: digest(command), agent: "claude", ...fields };
}
const claim = async (id: string, fields?: Fields) => controller.claim(body(id, fields));
const state = async (id: string, fields?: Fields) => (await claim(id, fields)).state;
const end = (id: string, code = 0) => controller.end({ id, code });
const status = () => controller.status();
const tickets = async (list: "waiting" | "running" | "reservations") => (await status())[list].map((e) => e.ticket);
const reserve = async (fields = {}) => controller.reserve({ cpu: 8, memory_gb: 4, minutes: 60, ...fields });
const reserveTicket = async (fields = {}) => Number((await reserve(fields)).match(/Ticket (\d+)/)?.[1]);

test("front, high or aged, then arrival without overtaking", async () => {
  expect(await state("running", { cpu: 8 })).toBe("run");
  const jobs = { old: { cpu: 5 }, small: { cpu: 1 }, high: { cpu: 5, high: true }, front: { cpu: 5 } };
  for (const [name, fields] of Object.entries(jobs)) {
    expect(await state(name, fields)).toBe("wait");
    mac.advance(1);
  }
  controller.front({ ticket: (await claim("front")).ticket });
  expect(await tickets("waiting")).toEqual([5, 4, 2, 3]);
  const high = await claim("high");
  expect(high.why).toBe("needs 5 cores, 2 free");
  expect(high.waiting?.[0]).toStartWith("#5 claude bun test");
  for (let i = 0; i < 121; i++) {
    mac.advance(5);
    for (const name of Object.keys(jobs)) await claim(name);
  }
  expect(await tickets("waiting")).toEqual([5, 2, 3, 4]);
  await end("running");
  expect(await state("old")).toBe("wait");
  expect(await state("front")).toBe("run");
  expect(await state("high")).toBe("wait");
  expect(await state("old")).toBe("run");
  expect(await state("small")).toBe("wait");
});

test("a given-up place blocks nobody and only the matching claim takes it over", async () => {
  await state("running", { cpu: 8 });
  const first = await claim("first", { pid: 50, cpu: 5, command: "make", note: "why" });
  controller.front({ ticket: first.ticket });
  mac.advance(1);
  await state("second", { cpu: 2.5 });
  const other = await claim("other-thread", { cpu: 9, command: "make", thread: "t" });
  expect(other.ticket).not.toBe(first.ticket);
  controller.cancel({ ticket: other.ticket });
  mac.rows.delete(50);
  expect((await claim("second")).ahead).toBe(0);
  expect(await claim("again", { cpu: 6, command: "make", high: true })).toMatchObject({
    ticket: first.ticket,
    ahead: 0,
  });
  expect((await status()).waiting[0]).toMatchObject({ note: "why", high: true, front: true, need_cpu: 6, seconds: 1 });
  expect((await claim("third", { command: "make" })).ticket).not.toBe(first.ticket);
  mac.advance(601);
  expect(await tickets("waiting")).toEqual([]);
  // A retry takes a fresh estimate, unless set_minutes gave the old one.
  mac.add(70, 1, 1, String(mac.now));
  await state("other-run", { pid: 70, command: "slow", running: true });
  mac.advance(900);
  const ticket = (await claim("retry", { cpu: 5, command: "slow" })).ticket!;
  const expected = async () =>
    (await status()).waiting.map((e) => [e.ticket, e.expected_s && Math.round(e.expected_s)]);
  expect(await expected()).toEqual([[ticket, null]]);
  mac.advance(1200 - (mac.now - Number(mac.start(70))));
  await end("other-run");
  await claim("retry-2", { cpu: 5, command: "slow" });
  expect(await expected()).toEqual([[ticket, 1200]]);
  controller.setMinutes({ ticket, minutes: 3 });
  controller.db.close();
  controller = open();
  for (const [id, minutes, seconds] of [
    ["retry-3", null, 180],
    ["retry-4", null, 180],
    ["retry-5", 5, 300],
    ["retry-6", null, 1200],
  ] as const) {
    mac.advance(11);
    await claim(id, { cpu: 5, command: "slow", minutes });
    expect(await expected()).toEqual([[ticket, seconds]]);
  }
});

test("a job the user starts skips the order, the budget and its reservation, but not critical memory", async () => {
  await claim("running", { cpu: 10 });
  await claim("first", { cpu: 5 });
  const urgent = await claim("urgent", { cpu: 8 });
  const later = await claim("later", { cpu: 5, reservation: await reserveTicket({ starts_in_minutes: 60 }) });
  controller.start({ ticket: urgent.ticket });
  controller.start({ ticket: later.ticket });
  expect((await status()).waiting.map((e) => e.forced)).toContain(true);
  mac.pressure = true;
  expect((await claim("urgent")).why).toBe("memory pressure is critical");
  mac.pressure = false;
  expect(await state("urgent")).toBe("run");
  expect(await state("later")).toBe("run");
  expect(await state("first")).toBe("wait");
  expect(() => controller.start({ ticket: urgent.ticket })).toThrow("is not a waiting job");
});

test("a job expected to take at most a minute does not queue", async () => {
  await claim("running", { cpu: 10 });
  expect(await state("long", { cpu: 5 })).toBe("wait");
  expect(await state("two minutes", { cpu: 5, minutes: 2 })).toBe("wait");
  mac.pressure = true;
  expect((await claim("asked", { cpu: 5, minutes: 1 })).why).toBe("memory pressure is critical");
  mac.pressure = false;
  expect(await state("asked")).toBe("run");
  expect(await controller.checkFit({ cpu: 5, minutes: 0.5 })).toStartWith("Yes");
  controller.start({ ticket: (await claim("long")).ticket });
  expect(await state("long")).toBe("run");
  mac.advance(30);
  await end("long");
  expect(await state("again", { cpu: 5, command: "bun test long" })).toBe("run");
  const later = await reserveTicket({ starts_in_minutes: 60, cpu: 1 });
  expect(await state("reserved", { cpu: 1, minutes: 1, reservation: later })).toBe("wait");
});

test("first job, minimum budget, and critical memory", async () => {
  mac.bg = 14;
  mac.memory = 23;
  mac.pressure = true;
  expect((await claim("a", { cpu: 9 })).why).toBe("memory pressure is critical");
  mac.pressure = false;
  expect(await state("a")).toBe("run");
  await end("a");
  expect((await status()).budget).toEqual({ cpu: 4, memory_gb: 7 });
  for (const [id, expected] of [
    ["b", "run"],
    ["c", "run"],
    ["d", "wait"],
  ] as const)
    expect(await state(id, { cpu: 2, memory_gb: 1.5 })).toBe(expected);
});

test("jobs may use swap up to the limit, then only free memory", async () => {
  mac.memory = 18;
  mac.swap = 3.6;
  expect(await state("a", { cpu: 1, memory_gb: 5 })).toBe("run");
  expect(await state("b", { cpu: 1, memory_gb: 3 })).toBe("run");
  expect((await status()).budget.memory_gb).toBe(8.4);
  const third = await claim("c", { cpu: 1, memory_gb: 1 });
  expect(third.why).toBe("needs 1 GB, 0.4 free");
  controller.cancel({ ticket: third.ticket });
  await end("a");
  await end("b");
  for (const [swap, budget, because] of [
    [12.4, 0.6, "swap is at 12.4 of 12 GB"],
    [12, 1, "swap is at 12 of 12 GB"],
    [null, 1, "swap use cannot be read"],
  ] as const) {
    mac.swap = swap;
    mac.memory = 17;
    mac.advance(3);
    await controller.watch();
    expect(await state("first", { cpu: 1, memory_gb: 6 })).toBe("run");
    expect((await claim("second", { cpu: 1, memory_gb: 1, minutes: 5 })).why).toBe(
      "needs 1 GB, 0 free because " + because,
    );
    expect(await status()).toMatchObject({ budget: { memory_gb: budget }, swap: { used_gb: swap, limit_gb: 12 } });
    await end("first");
    expect(await state("second")).toBe("run");
    await end("second");
  }
});

test("cancelled jobs retain their response and cannot be taken over", async () => {
  await state("full", { cpu: 10 });
  const { ticket } = await claim("a", { command: "make" });
  controller.cancel({ ticket });
  expect(await state("a", { command: "make" })).toBe("cancelled");
  mac.advance(11);
  expect((await claim("b", { command: "make" })).ticket).not.toBe(ticket);
  expect(() => controller.cancel({ ticket: 1 })).toThrow("a running job is never stopped");
});

test("dead wrappers and reused PIDs are removed", async () => {
  await state("dead", { pid: 50, cpu: 5 });
  await state("reused", { pid: 51, cpu: 5 });
  expect(await state("next", { cpu: 5 })).toBe("wait");
  mac.rows.delete(50);
  expect(await state("next")).toBe("run");
  mac.add(51, 1, 1, "2.000000");
  expect(await tickets("running")).toEqual([3]);
});

test("restart keeps live jobs and waiting places", async () => {
  await state("live", { pid: 50, cpu: 5 });
  await state("dead", { pid: 51, cpu: 5 });
  const waiting = (await claim("waiting", { cpu: 9, minutes: 5 })).ticket;
  controller.setMinutes({ ticket: 1, minutes: 7 });
  controller.setMinutes({ ticket: waiting, minutes: 3 });
  for (const minutes of [0, "5", undefined, 100_001])
    expect(() => controller.setMinutes({ ticket: 1, minutes })).toThrow("minutes must be a number above 0");
  expect(() => controller.setMinutes({ ticket: 99, minutes: 5 })).toThrow("ticket 99 is not a waiting or running job");
  mac.rows.delete(51);
  controller.db.close();
  controller = open();
  expect(await tickets("running")).toEqual([1]);
  expect(await state("live", { pid: 50 })).toBe("run");
  const again = await claim("waiting", { minutes: 5 });
  expect(again).toMatchObject({ ticket: waiting, next_free_s: 420 });
  expect(again.running?.[0]).toEndWith(", 0s of about 7m");
  expect((await status()).waiting[0].expected_s).toBe(180);
  mac.advance(500);
  expect((await claim("waiting")).running?.[0]).toEndWith(", 8m, expected about 7m");
});

test("late registration is always accepted once", async () => {
  await state("full", { cpu: 10 });
  const { ticket } = await claim("waiting", { cpu: 5 });
  expect(await state("waiting", { running: true })).toBe("run");
  expect(await state("waiting", { running: true })).toBe("run");
  expect(await state("unknown", { running: true, reservation: 77 })).toBe("run");
  expect(await tickets("running")).toContain(ticket!);
  expect(await tickets("running")).toHaveLength(3);
});

test("an outage registration keeps its ticket and excludes earlier waiting time from runtime", async () => {
  await state("full", { cpu: 10 });
  const { ticket } = await claim("queued", { cpu: 5 });
  mac.advance(300);
  const started = mac.now;
  expect(await state("queued", { running: true })).toBe("run");
  const active = (await status()).running.find((job) => job.ticket === ticket)!;
  expect(active.seconds).toBeLessThan(1);
  mac.advance(30);
  expect(await state("queued", { running: true })).toBe("run");
  mac.advance(60 - (mac.now - started));
  expect(await end("queued")).toEqual({ ended: true });
  expect(controller.db.query<{ seconds: number }, []>("SELECT seconds FROM history").get()?.seconds).toBeCloseTo(60, 0);
});

test("yield stops the newest running job once per ten seconds", async () => {
  await state("a", { cpu: 1 });
  mac.advance(1);
  await state("b", { cpu: 1 });
  expect(["a", "b", "b"].map((id) => controller.yield({ id }).stop)).toEqual([false, true, false]);
  await end("b", 76);
  expect(controller.yield({ id: "a" }).stop).toBe(false);
  mac.advance(10);
  expect(controller.yield({ id: "a" }).stop).toBe(true);
});

test("notes are cleaned and a note update persists across claims", async () => {
  await state("full", { cpu: 10 });
  const { ticket } = await claim("a", { note: "  one\n\x1b[31mtwo\t" + "x".repeat(300) });
  expect((await status()).waiting[0].note).toBe("one [31mtwo " + "x".repeat(188));
  controller.setNote({ ticket, note: "new" });
  await claim("a", { note: "old" });
  expect((await claim("b")).waiting?.[0]).toEndWith("Note: new");
});

test("a reservation shares its charge with jobs and can cancel its waiters", async () => {
  const ticket = await reserveTicket();
  expect((await claim("other", { cpu: 4 })).why).toBe("needs 4 cores, 2 free");
  expect(await state("mine", { cpu: 6, reservation: ticket })).toBe("run");
  expect((await status()).taken.cpu).toBe(8);
  expect((await claim("more", { cpu: 5, reservation: ticket })).why).toBe("needs 5 cores, 4 free");
  expect(await state("fits", { cpu: 2, reservation: ticket })).toBe("wait");
  controller.cancel({ ticket });
  expect(await state("more")).toBe("cancelled");
  expect(await state("fits")).toBe("cancelled");
  expect(await state("other")).toBe("run");
  expect(await tickets("running")).toHaveLength(2);
});

test("a job fits inside its reservation even when the budget shrinks", async () => {
  const reservation = await reserveTicket();
  await state("one", { cpu: 4, reservation });
  mac.bg = 9;
  for (let i = 0; i < 30; i++) {
    mac.advance(3);
    await controller.watch();
  }
  expect((await status()).budget.cpu).toBeLessThan(4.1);
  expect(await state("two", { cpu: 4, reservation })).toBe("run");
});

test("reservations time out without jobs and expire without stopping running jobs", async () => {
  await reserve();
  expect(await state("other")).toBe("wait");
  for (let i = 0; i < 60; i++) {
    mac.advance(5);
    await state("other");
  }
  expect(await state("other")).toBe("run");
  expect(await tickets("reservations")).toEqual([]);
  const reservation = await reserveTicket({ cpu: 6, minutes: 10 });
  expect(await state("mine", { cpu: 6, reservation })).toBe("run");
  for (let i = 0; i < 9; i++) {
    mac.advance(60);
    expect(await tickets("reservations")).toEqual([reservation]);
  }
  mac.advance(60);
  expect(await tickets("reservations")).toEqual([]);
  expect(await tickets("running")).toHaveLength(2);
  await expect(claim("late", { reservation })).rejects.toThrow("does not exist");
});

test("future reservations block only jobs that overlap them", async () => {
  const reservation = await reserveTicket({ starts_in_minutes: 20 });
  expect(await claim("early", { reservation })).toMatchObject({
    why: "reservation " + reservation + " starts in 20m",
    ahead: 0,
  });
  expect(await state("short", { cpu: 8, minutes: 15 })).toBe("run");
  await end("short");
  const long = await claim("long", { cpu: 8, minutes: 30 });
  expect(long.why).toBe("needs 8 cores, 2 free");
  controller.setMinutes({ ticket: long.ticket, minutes: 15 });
  expect(await state("long")).toBe("run");
  await end("long");
  for (let i = 0; i < 240; i++) {
    mac.advance(5);
    await claim("early");
  }
  expect(await state("early")).toBe("run");
});

test("overlapping reservations, current load, and queued work block reservations", async () => {
  await reserve({ starts_in_minutes: 60 });
  expect(await reserve({ starts_in_minutes: 90 })).toContain("at most 10 can be reserved");
  expect(await reserveTicket({ starts_in_minutes: 120 })).toBeGreaterThan(0);
  await state("running", { cpu: 8, minutes: 5 });
  expect(await reserve({ minutes: 30 })).toBe("Refused: needs 8 cores, 2 free.");
  await state("waiting", { cpu: 9 });
  expect(await reserve({ cpu: 1, minutes: 30 })).toBe("Refused: 1 waiting ahead of it.");
});

test("history measures peaks and median duration, scoped by exact folder and successful runs", async () => {
  for (const [cpu, seconds, code] of [
    [6, 60, 0],
    [9, 300, 137],
    [3, 120, 0],
    [3, 180, 1],
  ]) {
    await state("job", { pid: 50, command: "make", folder: "/x  y" });
    mac.add(51, 50, 51, "1.000000", 1.5);
    for (let elapsed = 0; elapsed < seconds; elapsed += 3) {
      mac.advance(3);
      mac.busy += 3 * cpu;
      mac.rows.get(51)!.own += BigInt(3 * cpu);
      await controller.watch();
    }
    expect((await status()).running[0]).toMatchObject({ cpu, memory_gb: 1.5 });
    expect((await status()).background.cpu).toBe(0);
    mac.rows.get(50)!.reaped = mac.rows.get(51)!.own;
    mac.rows.delete(51);
    await end("job", code);
    mac.rows.get(50)!.reaped = 0n;
  }
  await state("same", { command: "make", folder: "/x  y" });
  await state("other", { command: "make", folder: "/x y", running: true });
  expect((await status()).running.find((e) => e.ticket === 5)).toMatchObject({
    need_cpu: 6,
    need_memory_gb: 1.5,
    expected_s: 120,
  });
  expect((await status()).running.find((e) => e.ticket === 6)).toMatchObject({ need_cpu: 4, expected_s: null });
});

test("exiting processes are counted once, even with 64-bit counters", () => {
  const offset = 2n ** 60n;
  const totals = [100n, 110n, 52n, 115n, 117n].map((n) => n + offset);
  expect(totals.slice(2).map((n, i) => cpuSpent(totals[i], totals[i + 1], n))).toEqual([0n, 5n, 2n]);
  expect(cpuSpent(100n, 40n, 50n)).toBe(0n);
  expect(cpuSpent(40n, 50n, 60n)).toBe(10n);
});

test("a process group is measured after its parent exits", () => {
  const table = new Map<number, [number, number]>([
    [10, [1, 5]],
    [11, [10, 11]],
    [12, [11, 11]],
    [13, [12, 13]],
    [20, [1, 5]],
  ]);
  expect(members(table, 10, 0)).toEqual({ found: new Set([10, 11, 12, 13]), group: 11 });
  table.delete(11);
  table.set(12, [1, 11]);
  expect(members(table, 10, 11)).toEqual({ found: new Set([10, 12, 13]), group: 11 });
  expect(
    members(
      new Map([
        [10, [1, 5]],
        [11, [10, 5]],
        [20, [1, 5]],
      ]),
      10,
      0,
    ),
  ).toEqual({ found: new Set([10, 11]), group: 0 });
});

test("shell summaries do not show or store arguments and raw digests", async () => {
  const cases = {
    "bun run test:unit src/a.test.ts --token=hunter2": "bun run test:unit",
    "TOKEN=hunter2 KEY='hunter2 x' /opt/bin/make build -j4 && ./run.sh hunter2": "make build; run.sh",
    "curl -H 'Authorization: hunter2; hunter2' https://u:hunter2@x.y | jq .": "curl; jq",
    "cat <<EOF | sh\nhunter2; hunter2\nEOF": "cat",
    "export A=hunter2; mysql -phunter2 > hunter2": "export; mysql",
    "PASSWORDS=(hunter2 b); npm test": "…",
    "TOKEN='hunter2 is; hunter2": "…",
    'x "$(printf "a; hunter2")"; make': "x",
    "echo a # hunter2; hunter2\nmake": "echo; make",
    "bash -c 'login hunter2; hunter2'": "bash",
    "for f in hunter2; do go test; done": "for; go test",
    "a;b;c;d;e;f": "a; b; c; d; e",
  };
  for (const [i, [command, expected]] of Object.entries(cases).entries()) {
    expect(summary(command)).toBe(expected);
    await state(String(i), { command, running: true });
  }
  expect(JSON.stringify(await status())).not.toContain("hunter2");
  for (const file of readdirSync(folder)) {
    const bytes = readFileSync(join(folder, file));
    expect(bytes.includes("hunter2")).toBe(false);
    for (const command of Object.keys(cases)) expect(bytes.includes(digest(command))).toBe(false);
  }
  expect(statSync(join(folder, "key")).mode & 0o777).toBe(0o600);
});

test("orphaned workers become background before admitting another job", async () => {
  await state("gone", { pid: 50, cpu: 1 });
  await state("live", { pid: 51, cpu: 1, memory_gb: 2 });
  mac.add(52, 50, 52, "1.000000", 14);
  mac.memory = 20;
  mac.swap = 6;
  mac.advance(3);
  await controller.watch();
  expect((await status()).background.memory_gb).toBe(6);
  mac.rows.delete(50);
  mac.rows.get(52)!.parent = 1;
  expect((await claim("next", { cpu: 1, memory_gb: 3 })).why).toBe("needs 3 GB, 2 free");
  expect((await status()).background.memory_gb).toBe(20);
});

test("damaged databases and entry payloads are preserved, but lock errors do not move the database", async () => {
  const dbPath = join(folder, "state.db");
  for (const damage of ["bad db", "bad json", "bad shape"]) {
    if (damage === "bad db") {
      controller.db.close();
      writeFileSync(dbPath, "damaged database");
    } else {
      controller.db.run("INSERT OR REPLACE INTO entries VALUES (1, 0, ?)", [damage === "bad json" ? "{" : "{}"]);
      controller.db.close();
    }
    controller = open();
    expect((await status()).running).toEqual([]);
  }
  const backups = () => readdirSync(folder).filter((name) => /^state\.db\.corrupt-\d+-[a-f0-9]+$/.test(name));
  expect(backups()).toHaveLength(3);
  expect(
    backups()
      .map((file) => readFileSync(join(folder, file)))
      .some((b) => b.includes("damaged database")),
  ).toBe(true);
  const lock = new Database(dbPath);
  lock.exec("BEGIN IMMEDIATE");
  try {
    // Startup must read and tidy a saved dead entry, which needs a write lock.
    lock.exec("ROLLBACK");
    await state("dead", { pid: 91 });
    mac.rows.delete(91);
    lock.exec("BEGIN IMMEDIATE");
    expect(open).toThrow();
    expect(backups()).toHaveLength(3);
  } finally {
    lock.close();
  }
});

test("an unsuccessful save rolls back in-memory changes and history", async () => {
  await state("run");
  controller.db.exec("CREATE TRIGGER fail BEFORE INSERT ON entries BEGIN SELECT RAISE(ABORT, 'disk failure'); END");
  await expect(end("run")).rejects.toThrow("disk failure");
  expect(await tickets("running")).toEqual([1]);
  expect(controller.db.query("SELECT * FROM history").all()).toEqual([]);
  controller.db.exec("DROP TRIGGER fail");
  expect(await end("run")).toEqual({ ended: true });
});

test("backwards time clamps duration and a future claim does not block admission", async () => {
  await state("running", { cpu: 5 });
  await state("future", { cpu: 9 });
  mac.now -= 10;
  expect((await status()).running[0].seconds).toBe(0);
  expect((await status()).waiting[0]).toMatchObject({ seconds: 0, why: expect.stringContaining("stopped asking") });
  expect(await state("next", { cpu: 1 })).toBe("run");
  await end("running");
  expect(controller.db.query("SELECT seconds FROM history").get()).toEqual({ seconds: 0 });
});

test("reservation wait age starts at the reservation start", async () => {
  const starts = mac.now + 12 * 60;
  const reservation = await reserveTicket({ starts_in_minutes: 12, cpu: 2 });
  await state("full", { cpu: 8 });
  await state("reserved", { cpu: 4, reservation });
  mac.advance(500);
  await claim("reserved");
  mac.advance(200);
  await claim("normal", { cpu: 3, high: true });
  await claim("reserved");
  expect((await status()).waiting.find((e) => e.reservation === reservation)?.seconds).toBe(0);
  mac.advance(22);
  await claim("normal");
  await claim("reserved");
  expect(await tickets("waiting")).toEqual([4, 3]);
  const view = await status();
  expect(view.waiting[1].seconds).toBe(mac.now - starts);
});

test("takeover uses the exact folder even when cleaned display would be identical", async () => {
  await state("full", { cpu: 10 });
  const first = await claim("first", { pid: 51, command: "make", folder: "/x  y" });
  mac.rows.delete(51);
  const other = await claim("second", { command: "make", folder: "/x y" });
  expect(other.ticket).not.toBe(first.ticket);
  expect((await claim("third", { command: "make", folder: "/x  y" })).ticket).toBe(first.ticket);
  expect((await status()).waiting.map((e) => e.folder)).toEqual(["/x y", "/x y"]);
});

test("live claims stay distinct and a different session cannot take a retained place", async () => {
  await state("full", { cpu: 10 });
  const same = { thread: "thread", session: "agent-session", command: "make" };
  const first = await claim("first", { ...same, pid: 51 }),
    second = await claim("second", same);
  expect(first.ticket).not.toBe(second.ticket);
  mac.rows.delete(51);
  expect((await claim("third", { ...same, session: "other-session" })).ticket).not.toBe(first.ticket);
  expect((await claim("fourth", same)).ticket).toBe(first.ticket);
  expect(JSON.stringify(await status())).not.toContain("agent-session");
});

test("a failed title lookup is tried again after 30 seconds, a good one is kept for 5 minutes", async () => {
  let calls = 0,
    now = 0;
  controller.db.close();
  controller = open(async () => {
    if (++calls === 1) throw new Error("timeout");
    return { title: "Release", parent: null };
  });
  const time = spyOn(performance, "now").mockImplementation(() => now);
  try {
    await state("a", { thread: "t" });
    for (const [at, title, count] of [
      [0, null, 1],
      [29_000, null, 1],
      [30_000, "Release", 2],
      [329_000, "Release", 2],
      [330_000, "Release", 3],
    ] as const) {
      now = at;
      expect((await status()).running[0].title).toBe(title);
      expect(calls).toBe(count);
    }
  } finally {
    time.mockRestore();
  }
});

test("slow title lookups do not hold up a reply, and at most 8 run at the same time", async () => {
  const answers: (() => void)[] = [];
  let slow = true,
    active = 0,
    most = 0;
  controller.db.close();
  controller = open(
    async (thread) => {
      most = Math.max(most, ++active);
      if (slow) await new Promise<void>((resolve) => answers.push(resolve));
      active--;
      return { title: "Title of " + thread, parent: null };
    },
    () => (slow ? Bun.sleep(1) : new Promise(() => {})),
  );
  const threads = Array.from({ length: 20 }, (_, i) => "t" + i);
  for (const thread of threads) await state(thread, { thread, running: true });
  const replies = await Promise.all([status(), status()]);
  const titles = () => replies.map((reply) => reply.running.map((job) => job.title));
  const none = threads.map(() => null);
  expect(titles()).toEqual([none, none]);
  expect(answers).toHaveLength(8);
  slow = false;
  for (const answer of answers) answer();
  expect((await status()).running.map((job) => job.title)).toEqual(threads.map((thread) => "Title of " + thread));
  expect(titles()).toEqual([none, none]);
  expect(most).toBe(8);
});

test("default reserve scales with available hardware", () => {
  expect(defaultReserve([4, 4])).toEqual([1, 2]);
  expect(defaultReserve([14, 24])).toEqual([4, 6]);
  expect(defaultReserve([32, 65])).toEqual([8, 17]);
});
