import { createHmac } from "node:crypto";
import { userInfo } from "node:os";
import { join } from "node:path";
import { about, clean, needs, note, optionalNumber, positive, Refused, summary, text, whole, type Body } from "./input";
import * as rules from "./rules";
import { openState, readKey } from "./store";
import { oneLine, pair } from "./view";

export const INTERVAL = 3000;
const home = userInfo().homedir;
type Counter = { previous: bigint; current: bigint; average: rules.Pair; memory: number };
type Run = { cpu: number | null; memory_gb: number | null; seconds: number };
type ThreadTitle = { title: string; parent: string | null };
type Title = (thread: string) => Promise<ThreadTitle | null>;
const round = (n: number) => Math.round(n * 100) / 100;

async function threadTitle(thread: string) {
  if (thread.startsWith("-")) return null;
  const cli = process.env.T3CODE_CLI_PATH || join(home, ".t3/bin/t3");
  const child = Bun.spawn([cli, "thread", "show", "--json", thread], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 3000,
  });
  const result = await child.stdout.json();
  const info = result?.thread;
  return typeof info?.title === "string"
    ? { title: clean(info.title), parent: typeof info.parentThreadId === "string" ? info.parentThreadId : null }
    : null;
}

export class Controller {
  readonly db;
  private readonly key;
  private readonly limit: rules.Pair;
  private entries: Map<number, rules.Entry>;
  private ticket: number;
  private meter = {
    last: null as rules.Reading | null,
    average: [0, 0] as rules.Pair,
    memory: 0,
    swap: null as number | null,
    jobs: new Map<number, Counter>(),
  };
  private baseline?: Promise<rules.Reading>;
  private lastStop = -Infinity;
  private titles = new Map<string, { until: number; value: Promise<ThreadTitle | null> }>();
  private lookups = new Set<Promise<ThreadTitle | null>>();

  constructor(
    readonly machine: rules.Machine,
    folder: string,
    private clock = () => Date.now() / 1000,
    private pause = () => Bun.sleep(250),
    private title: Title = threadTitle,
    readonly kept: rules.Pair = rules.defaultReserve(machine.total),
    private titleLimit = () => Bun.sleep(2000),
  ) {
    this.limit = rules.combine(machine.total, kept, (t, k) => t - k);
    const { db, ticket, entries } = openState(folder);
    this.db = db;
    try {
      this.key = readKey(folder);
      this.ticket = ticket;
      this.entries = new Map(entries.map((e) => [e.ticket, e]));
      this.step(() => {});
    } catch (error) {
      db.close();
      throw error;
    }
  }

  // The transaction covers history as well as entries. No mutation inside it can yield.
  private step<T>(action: (now: number) => T) {
    const saved = JSON.stringify([...this.entries.values()]),
      ticket = this.ticket;
    const meter = structuredClone(this.meter),
      lastStop = this.lastStop;
    try {
      return this.db.transaction(() => {
        const now = this.clock();
        this.tidy(now);
        const answer = action(now);
        const data = JSON.stringify([...this.entries.values()]);
        if (data !== saved || this.ticket !== ticket)
          this.db.run("INSERT OR REPLACE INTO entries VALUES (1, ?, ?)", [this.ticket, data]);
        return answer;
      })();
    } catch (error) {
      this.entries = new Map((JSON.parse(saved) as rules.Entry[]).map((e) => [e.ticket, e]));
      this.ticket = ticket;
      this.meter = meter;
      this.lastStop = lastStop;
      throw error;
    }
  }

  private get jobs() {
    return [...this.entries.values()].filter(rules.isJob);
  }
  private get running() {
    return this.jobs.filter((e) => e.state === "run");
  }
  private get reservations() {
    return new Map([...this.entries].flatMap(([t, e]) => (e.kind === "reservation" ? [[t, e] as const] : [])));
  }
  private get use(): Map<number, rules.Pair> {
    return new Map([...this.meter.jobs].map(([t, j]) => [t, [j.average[0], j.memory]]));
  }
  private byId(id: string) {
    return this.jobs.find((e) => e.id === id);
  }
  private alive(e: rules.Job) {
    return this.machine.start(e.pid) === e.pid_start;
  }
  private listening(e: rules.Job, now: number) {
    const age = now - e.last_claim;
    return age >= 0 && age <= 10 && this.alive(e);
  }
  private active(e: rules.Job, now: number) {
    return e.state === "run" || (e.state === "wait" && this.listening(e, now));
  }
  get busy() {
    return this.jobs.some((e) => this.active(e, this.clock()));
  }
  private remove(ticket: number) {
    this.entries.delete(ticket);
    this.meter.jobs.delete(ticket);
  }
  private release(ticket: number, cancel = false) {
    this.remove(ticket);
    for (const e of this.jobs.filter((e) => e.reservation === ticket)) {
      if (cancel && e.state === "wait") e.state = "cancelled";
      else e.reservation = null;
    }
  }

  private tidy(now: number) {
    for (const e of this.jobs) {
      if (e.state === "run" ? !this.alive(e) : now - e.last_claim > 600) {
        this.remove(e.ticket);
        // Reclassify workers from a dropped wrapper as background before admission.
        if (e.state === "run") this.meter.last = null;
      }
    }
    for (const [ticket, r] of this.reservations) {
      if (this.jobs.some((e) => e.reservation === ticket && this.active(e, now))) r.used = now;
      if (now >= r.ends || now - Math.max(r.starts, r.used) >= 300) this.release(ticket);
    }
  }

  private count(e: rules.Job, processes: rules.Processes) {
    const { found, group } = rules.members(processes, e.pid, e.group);
    e.group = group;
    let cpu = 0n,
      memory = 0;
    for (const pid of found) {
      const usage = this.machine.usage(pid);
      if (usage) {
        cpu += usage[0] + usage[1];
        memory += usage[2];
      }
    }
    return { cpu, memory };
  }

  private sample(reading: rules.Reading, ending?: number) {
    const last = this.meter.last;
    const seconds = reading[0] - (last?.[0] ?? reading[0]),
      timed = last && seconds >= 0.2;
    if (timed || !last) this.meter.last = reading;
    let cpu = reading[1] - (last?.[1] ?? reading[1]),
      memory = reading[2];
    const running = this.running,
      processes = running.length ? this.machine.processes() : new Map();
    for (const e of running) {
      const { cpu: current, memory: gb } = this.count(e, processes);
      const old = this.meter.jobs.get(e.ticket) ?? {
        previous: current,
        current,
        average: [0, 0] as rules.Pair,
        memory: gb,
      };
      const spent = Number(rules.cpuSpent(old.previous, old.current, current)) * this.machine.tick;
      cpu -= spent;
      memory -= gb;
      const average = timed
        ? rules.smooth(old.average, Math.min(spent / seconds, this.machine.total[0]), seconds)
        : old.average;
      this.meter.jobs.set(
        e.ticket,
        timed ? { previous: old.current, current, average, memory: gb } : { ...old, memory: gb },
      );
      e.peak = rules.combine(e.peak, [average[0], ending === e.ticket ? 0 : gb], (a, b) => round(Math.max(a, b)));
    }
    if (timed) this.meter.average = rules.smooth(this.meter.average, Math.max(0, cpu / seconds), seconds);
    this.meter.memory = Math.max(0, memory);
    this.meter.swap = reading[3];
  }

  private async measured<T>(action: (now: number) => T, always = false, ending?: string): Promise<T> {
    let baseline: rules.Reading | undefined;
    for (;;) {
      const result = this.step((now) => {
        const reading = this.machine.read(),
          last = this.meter.last;
        const stale = !last || reading[0] - last[0] > (2 * INTERVAL) / 1000;
        if (stale) {
          if (!baseline) return null;
          this.meter.last = baseline;
          this.meter.average = [0, 0];
        }
        if (stale || always) this.sample(reading, ending === undefined ? undefined : this.byId(ending)?.ticket);
        return { value: action(now) };
      });
      if (result) return result.value;
      // Share the pause, then reread the entries and decide in the next synchronous transaction.
      this.baseline ??= this.pauseFrom(this.machine.read());
      baseline = await this.baseline;
    }
  }

  private async pauseFrom(reading: rules.Reading) {
    try {
      await this.pause();
      return reading;
    } finally {
      this.baseline = undefined;
    }
  }

  watch() {
    return this.measured(() => {}, true);
  }

  private estimate(
    asked: readonly [number | null, number | null],
    minutes: number | null,
    fingerprint?: string,
    folder?: string,
  ) {
    const runs =
      fingerprint && folder !== undefined
        ? this.db
            .query<Run, [string, string]>(
              "SELECT cpu, memory_gb, seconds FROM history WHERE fingerprint = ? AND folder = ? ORDER BY rowid DESC LIMIT 5",
            )
            .all(fingerprint, folder)
        : [];
    const times = runs.map((r) => Math.max(0, r.seconds)).sort((a, b) => a - b),
      mid = Math.floor(times.length / 2);
    const estimate = (i: 0 | 1, field: "cpu" | "memory_gb") => {
      const values = runs.map((r) => r[field]).filter((v) => v !== null);
      return Math.min(asked[i] ?? (values.length ? Math.max(...values) : rules.DEFAULT[i]), this.limit[i]);
    };
    const need: rules.Pair = [estimate(0, "cpu"), estimate(1, "memory_gb")];
    return {
      need,
      expected: minutes
        ? minutes * 60
        : times.length
          ? (times[mid] + times[Math.floor((times.length - 1) / 2)]) / 2
          : null,
    };
  }

  private get budget(): rules.Pair {
    const [cores, memory] = this.limit;
    const swap = rules.SWAP_LIMIT - (this.meter.swap ?? rules.SWAP_LIMIT);
    return [
      Math.max(Math.min(rules.ALWAYS_CORES, cores), cores - this.meter.average[0]),
      Math.max(0, memory + swap - this.meter.memory),
    ];
  }
  private get noSwap() {
    const { swap } = this.meter;
    if (swap === null) return "swap use cannot be read";
    return swap < rules.SWAP_LIMIT ? null : `swap is at ${rules.number(swap)} of ${rules.SWAP_LIMIT} GB`;
  }
  private get critical() {
    return this.machine.critical() ? "memory pressure is critical" : null;
  }
  private why(job: rules.Candidate, now: number) {
    return (
      this.critical ?? rules.shortage(job, this.running, this.reservations, this.use, this.budget, now, this.noSwap)
    );
  }
  private line(now: number) {
    const reservations = this.reservations;
    return this.jobs
      .filter(
        (e) =>
          e.state === "wait" && this.listening(e, now) && (reservations.get(e.reservation ?? 0)?.starts ?? now) <= now,
      )
      .sort((a, b) => rules.order(rules.rank(a, reservations, now), rules.rank(b, reservations, now)));
  }
  private short(expected: number | null) {
    return expected !== null && expected <= rules.SHORT;
  }
  private waitsFor(e: rules.Job, line: rules.Job[], now: number) {
    // A short job keeps the start time and the room of its reservation.
    if ((e.forced || (this.short(e.expected) && e.reservation === null)) && this.listening(e, now))
      return this.critical;
    if (line.includes(e)) return this.why(e, now) || (line[0] === e ? null : "a job ahead of it must start first");
    if (!this.listening(e, now))
      return "its command stopped asking; it keeps its place for 10 minutes and blocks nobody";
    const starts = this.reservations.get(e.reservation ?? 0)?.starts ?? now;
    return `reservation ${e.reservation} starts in ${rules.span(starts - now)}`;
  }
  private view(e: rules.Job, now: number) {
    const { ticket, state, agent, thread, command, high, note, reservation } = e;
    const folder = e.folder === home || e.folder.startsWith(home + "/") ? "~" + e.folder.slice(home.length) : e.folder;
    const since = state === "run" ? e.started : (this.reservations.get(reservation ?? 0)?.starts ?? e.arrived);
    return {
      ticket,
      state,
      agent,
      thread,
      command,
      high,
      note,
      reservation,
      folder: clean(folder),
      front: Boolean(e.front),
      forced: Boolean(e.forced),
      need_cpu: e.need[0],
      need_memory_gb: e.need[1],
      seconds: Math.max(0, now - since),
      expected_s: e.expected,
    };
  }
  private nextFree(now: number) {
    const left = this.running.flatMap((e) =>
      e.expected && e.started + e.expected > now ? [e.started + e.expected - now] : [],
    );
    return left.length ? Math.round(Math.min(...left)) : null;
  }

  claim(body: Body) {
    const id = clean(text(body.id, "id", 100)),
      pid = whole(body.pid, "pid");
    const { digest, text: script, running = false, high = false } = body;
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest))
      throw new Refused("digest must be 64 lower-case hex digits");
    if (typeof script !== "string" || [...script].length > 10_000)
      throw new Refused("text must be text of at most 10000 characters");
    if (typeof running !== "boolean" || typeof high !== "boolean")
      throw new Refused("running and high must be true or false");
    const folder = text(body.folder, "folder", 4096),
      asked = needs(body),
      minutes = optionalNumber(body, "minutes", 100_000);
    const requested = body.reservation == null ? null : whole(body.reservation, "reservation");
    const session = body.session == null ? null : text(body.session, "session", 200);
    const details = about(body),
      fingerprint = createHmac("sha256", this.key).update(digest).digest("hex");
    const decide = (now: number) => {
      let e = this.byId(id);
      let started = now;
      if (!e) {
        const pid_start = this.machine.start(pid);
        if (!pid_start) throw new Refused("pid is not a running process of this user");
        const reservation = requested !== null && this.reservations.has(requested) ? requested : null;
        if (reservation === null && requested !== null && !running)
          throw new Refused("reservation " + requested + " does not exist or has ended");
        const fields = {
          ...details,
          id,
          pid,
          pid_start,
          folder,
          session,
          high,
          fingerprint,
          command: summary(script),
          reservation,
          ...this.estimate(asked, minutes, fingerprint, folder),
        };
        e = this.jobs
          .filter(
            (e) =>
              e.state === "wait" &&
              e.thread === fields.thread &&
              (e.session ?? null) === session &&
              e.folder === folder &&
              e.fingerprint === fingerprint &&
              !this.listening(e, now),
          )
          .sort((a, b) => a.arrived - b.arrived)[0];
        if (e) {
          const updated = !minutes && e.updated;
          const expected = updated ? e.expected : fields.expected;
          Object.assign(e, fields, { note: fields.note || e.note, updated, expected });
        } else {
          if (running) started = Number(pid_start);
          e = {
            ...fields,
            kind: "job",
            ticket: ++this.ticket,
            state: "wait",
            arrived: now,
            last_claim: now,
            started,
            front: 0,
            group: 0,
            peak: [0, 0],
          };
          this.entries.set(e.ticket, e);
        }
      }
      e.last_claim = now;
      if (e.state === "wait" || (running && e.state !== "run")) {
        const line = running ? [] : this.line(now),
          why = running ? null : this.waitsFor(e, line, now);
        if (why) {
          const ahead = line.includes(e) ? line.slice(0, line.indexOf(e)) : [];
          return {
            state: "wait" as const,
            ticket: e.ticket,
            ahead: ahead.length,
            why,
            next_free_s: this.nextFree(now),
            running: this.running.map((e) => oneLine(this.view(e, now))),
            waiting: ahead.map((e) => oneLine(this.view(e, now))),
          };
        }
        e.state = "run";
        e.started = started;
        const { cpu } = this.count(e, this.machine.processes());
        // A baseline is not a measurement of this job.
        this.meter.jobs.set(e.ticket, { previous: cpu, current: cpu, average: [0, 0], memory: 0 });
      }
      return { state: e.state };
    };
    return running ? this.step(decide) : this.measured(decide);
  }

  end(body: Body) {
    const id = clean(text(body.id, "id", 100)),
      code = whole(body.code, "code");
    return this.measured(
      (now) => {
        const e = this.byId(id);
        if (e?.state === "run" && code >= 0 && code < 128 && ![75, 76, 127].includes(code)) {
          const measured = this.meter.jobs.get(e.ticket)?.average[1];
          this.db.run("INSERT INTO history VALUES (?, ?, ?, ?, ?, ?)", [
            e.fingerprint,
            e.folder,
            measured ? e.peak[0] : null,
            e.peak[1] || null,
            Math.max(0, now - e.started),
            now,
          ]);
          this.db.run("DELETE FROM history WHERE ended < ?", [now - 90 * 86400]);
        }
        if (e) this.remove(e.ticket);
        return { ended: Boolean(e) };
      },
      true,
      id,
    );
  }

  yield(body: Body) {
    const id = clean(text(body.id, "id", 100));
    return this.step((now) => {
      if (!this.byId(id)) throw new Refused("unknown claim", 404);
      const newest = this.running.sort((a, b) => b.started - a.started || b.ticket - a.ticket)[0];
      const stop = newest?.id === id && now - this.lastStop >= 10;
      if (stop) this.lastStop = now;
      return { stop };
    });
  }

  private find(body: Body, kinds: string[], description: string) {
    const ticket = whole(body.ticket, "ticket"),
      e = this.entries.get(ticket);
    if (!e || !kinds.includes(rules.isJob(e) ? e.state : e.kind))
      throw new Refused("ticket " + ticket + " is not " + description);
    return e;
  }
  front(body: Body) {
    return this.step((now) => {
      const e = this.find(body, ["wait"], "a waiting job");
      e.front = now;
      return { ticket: e.ticket };
    });
  }
  start(body: Body) {
    return this.step((now) => {
      const e = this.find(body, ["wait"], "a waiting job");
      // At the front too, so that no other job starts before its next claim.
      Object.assign(e, { forced: true, front: now });
      return { ticket: e.ticket };
    });
  }
  setNote(body: Body) {
    return this.step(() => {
      const e = this.find(body, ["wait", "run", "reservation"], "a job or a reservation");
      e.note = note(body.note);
      return { ticket: e.ticket };
    });
  }
  setMinutes(body: Body) {
    return this.step(() => {
      const e = this.find(body, ["wait", "run"], "a waiting or running job; the end of a reservation is fixed");
      const expected = positive(body.minutes, "minutes", 100_000) * 60;
      if (rules.isJob(e)) Object.assign(e, { expected, updated: true });
      return { ticket: e.ticket };
    });
  }
  cancel(body: Body, reservationOnly = false) {
    return this.step(() => {
      const e = reservationOnly
        ? this.find(body, ["reservation"], "a reservation")
        : this.find(body, ["wait", "reservation"], "a waiting job or a reservation; a running job is never stopped");
      if (rules.isJob(e)) e.state = "cancelled";
      else this.release(e.ticket, true);
      return { ticket: e.ticket };
    });
  }

  private newcomer(now: number, need: rules.Pair, expected: number | null): rules.Candidate {
    return { ticket: Infinity, arrived: now, reservation: null, need, expected };
  }
  private wouldWait(now: number, need: rules.Pair, expected: number | null) {
    const ahead = this.line(now).length;
    return this.why(this.newcomer(now, need, expected), now) || (ahead ? ahead + " waiting ahead of it" : null);
  }
  checkFit(body: Body) {
    const asked = needs(body),
      minutes = optionalNumber(body, "minutes", 100_000);
    return this.measured((now) => {
      const { need, expected } = this.estimate(asked, minutes);
      const why = this.short(expected) ? this.critical : this.wouldWait(now, need, expected),
        soon = this.nextFree(now);
      const about = `${rules.number(need[0])} cores and ${rules.number(need[1])} GB`;
      if (!why) return `Yes, a job that needs ${about} would start now.`;
      const next = soon
        ? `A running job should end in about ${rules.span(soon)}.`
        : "When room is expected is not known.";
      return `No, a job that needs ${about} would wait: ${why}. ${next}`;
    });
  }

  reserve(body: Body) {
    const need: rules.Pair = [positive(body.cpu, "cpu", 10_000), positive(body.memory_gb, "memory_gb", 100_000)];
    const minutes = positive(body.minutes, "minutes", 240),
      delay =
        body.starts_in_minutes == null || body.starts_in_minutes === 0
          ? 0
          : positive(body.starts_in_minutes, "starts_in_minutes", 1440);
    const details = about(body);
    const decide = (now: number) => {
      const starts = now + delay * 60,
        ticket = this.ticket + 1;
      const e = {
        ...details,
        kind: "reservation" as const,
        ticket,
        need,
        arrived: now,
        starts,
        ends: starts + minutes * 60,
        used: 0,
      };
      const held = rules.reservedPeak([...this.reservations.values(), e], starts, e.ends);
      const why =
        rules.dimensions
          .filter((i) => held[i] > this.limit[i] + 1e-9)
          .map(
            (i) =>
              `with overlapping reservations it needs ${rules.number(held[i])} ${rules.UNITS[i]}, at most ${rules.number(this.limit[i])} can be reserved`,
          )
          .join("; ") ||
        (!delay && this.wouldWait(now, need, minutes * 60));
      if (why) return "Refused: " + why + ".";
      this.entries.set(++this.ticket, e);
      const start = delay ? `in ${rules.span(delay * 60)}` : "now";
      return (
        `Reserved. Ticket ${ticket}: ${rules.number(need[0])} cores and ${rules.number(need[1])} GB for ${rules.span(minutes * 60)}, starting ${start}. ` +
        `Start each job with \`heavy --reservation ${ticket} ...\`. It ends early if no job uses it for 5 minutes. Cancel it when you no longer need it.`
      );
    };
    return delay ? this.step(decide) : this.measured(decide);
  }

  async status() {
    const status = await this.measured((now) => {
      const line = this.line(now),
        reservations = this.reservations;
      const waiting = [...line, ...this.jobs.filter((e) => e.state === "wait" && !line.includes(e))];
      const { charge } = rules.taken(this.newcomer(now, [0, 0], 0.001), this.running, reservations, this.use, now);
      return {
        total: pair(this.machine.total),
        kept_free: pair(this.kept),
        budget: pair(this.budget),
        taken: pair(charge),
        background: pair([this.meter.average[0], this.meter.memory]),
        swap: { used_gb: this.meter.swap === null ? null : round(this.meter.swap), limit_gb: rules.SWAP_LIMIT },
        memory_critical: this.machine.critical(),
        running: this.running
          .sort((a, b) => a.started - b.started)
          .map((e) => {
            const j = this.meter.jobs.get(e.ticket);
            return {
              ...this.view(e, now),
              ...(j?.average[1] ? pair([j.average[0], j.memory]) : { cpu: null, memory_gb: null }),
              title: null as string | null,
            };
          }),
        waiting: waiting.map((e) => ({
          ...this.view(e, now),
          why: this.waitsFor(e, line, now) || "starts at its next request",
          title: null as string | null,
        })),
        reservations: [...reservations.values()]
          .sort((a, b) => a.starts - b.starts)
          .map((r) => ({
            ticket: r.ticket,
            agent: r.agent,
            thread: r.thread,
            note: r.note,
            ...pair(r.need),
            starts_in_s: Math.max(0, r.starts - now),
            ends_in_s: Math.max(0, r.ends - now),
            title: null as string | null,
          })),
      };
    });
    const now = performance.now(),
      items = [...status.running, ...status.waiting, ...status.reservations];
    for (const [thread, cached] of this.titles) if (now >= cached.until) this.titles.delete(thread);
    let late = false;
    const resolve = async (thread: string) => {
      while (!this.titles.has(thread) && this.lookups.size >= 8) await Promise.race(this.lookups);
      const known = this.titles.get(thread);
      if (known) return known.value;
      if (late) return null;
      const value: Promise<ThreadTitle | null> = Promise.resolve()
        .then(() => this.title(thread))
        .catch(() => null)
        .then((found) => {
          this.lookups.delete(value);
          // A failed lookup may work soon, for example when the Mac is less busy.
          if (!found) entry.until = performance.now() + 30_000;
          return found;
        });
      const entry = { until: now + 300_000, value };
      this.titles.set(thread, entry);
      this.lookups.add(value);
      return value;
    };
    const named = items.map(async (item) => {
      const known = item.thread ? await resolve(item.thread) : null;
      if (!known || late) return;
      item.title = known.title;
      const parent = known.parent ? await resolve(known.parent) : null;
      if (parent?.title && !late) item.title = known.title + " (sub-agent of " + parent.title + ")";
    });
    // Lookups that are still running fill the cache for the next reply. They no longer change this one.
    await Promise.race([Promise.all(named), this.titleLimit()]);
    late = true;
    return status;
  }
}
