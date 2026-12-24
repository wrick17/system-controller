export type Pair = [number, number];
type Order = { arrived: number; ticket: number; front?: number; high?: boolean };
export type Candidate = Order & { reservation: number | null; need: Pair; expected: number | null };
export type Job = Candidate & {
  kind: "job";
  id: string;
  pid: number;
  pid_start: string;
  folder: string;
  agent: string;
  thread: string | null;
  session?: string | null;
  note: string | null;
  fingerprint: string;
  command: string;
  forced?: boolean; // the user started it from the dashboard, so only critical memory pressure holds it
  updated?: boolean; // set_minutes gave the expected time
  state: "wait" | "run" | "cancelled";
  started: number;
  last_claim: number;
  group: number;
  peak: Pair;
};
export type Reservation = Order & {
  kind: "reservation";
  need: Pair;
  starts: number;
  ends: number;
  used: number;
  agent: string;
  thread: string | null;
  note: string | null;
};
export type Entry = Job | Reservation;
export type Processes = Map<number, [parent: number, group: number]>;
// Swap is null when it cannot be read.
export type Reading = [time: number, busy: number, memory: number, swap: number | null];
export type Machine = {
  total: Pair;
  read(): Reading;
  critical(): boolean;
  start(pid: number): string | null;
  processes(): Processes;
  usage(pid: number): [own: bigint, reaped: bigint, memory: number] | null;
  tick: number;
};

export const ALWAYS_CORES = 4,
  DEFAULT: Pair = [4, 2];
// shortcut: the same limit on every Mac, make it an install option when a Mac needs another value
export const SWAP_LIMIT = 12;
export const defaultReserve = ([cpu, memory]: Pair): Pair => [
  Math.max(1, Math.ceil(cpu / 4)),
  Math.max(2, Math.ceil(memory / 4)),
];
// A job expected to end within this many seconds does not queue.
export const SHORT = 60;
export const UNITS = ["cores", "GB"] as const;
export const dimensions = [0, 1] as const;
export const combine = (a: Pair, b: Pair, f: (a: number, b: number) => number): Pair => [f(a[0], b[0]), f(a[1], b[1])];
export const total = (pairs: Iterable<Pair>): Pair => {
  let sum: Pair = [0, 0];
  for (const pair of pairs) sum = combine(sum, pair, (a, b) => a + b);
  return sum;
};
export const isJob = (entry: Entry): entry is Job => entry.kind === "job";

export function rank(entry: Candidate | Reservation, reservations: Map<number, Reservation>, now: number) {
  const place = "reservation" in entry ? (reservations.get(entry.reservation ?? 0) ?? entry) : entry;
  const since = "starts" in place ? place.starts : entry.arrived;
  return [
    -(entry.front || 0),
    entry.high || now - since >= 600 ? 0 : 1,
    place.arrived,
    place.ticket,
    entry.arrived,
    entry.ticket,
  ];
}

export function order(a: number[], b: number[]) {
  const i = a.findIndex((value, i) => value !== b[i]);
  return i < 0 ? 0 : a[i] - b[i];
}

export function reservedPeak(
  reservations: Pick<Reservation, "need" | "starts" | "ends">[],
  start: number,
  end: number,
) {
  const moments = [start, ...reservations.map((r) => r.starts).filter((at) => start < at && at < end)];
  return moments.reduce<Pair>(
    (peak, at) =>
      combine(peak, total(reservations.filter((r) => r.starts <= at && at < r.ends).map((r) => r.need)), Math.max),
    [0, 0],
  );
}

export function taken(
  job: Candidate,
  running: Job[],
  reservations: Map<number, Reservation>,
  use: Map<number, Pair>,
  now: number,
) {
  const end = now + (job.expected || 600),
    groups = new Map<number | null, Pair>();
  for (const entry of running) {
    const charge = combine(entry.need, use.get(entry.ticket) ?? [0, 0], Math.max);
    groups.set(entry.reservation, total([groups.get(entry.reservation) ?? [0, 0], charge]));
  }
  const mine = rank(job, reservations, now);
  const blocking = [...reservations.values()].filter(
    (r) =>
      r.ticket !== job.reservation && r.starts < end && r.ends > now && order(rank(r, reservations, now), mine) < 0,
  );
  const rest = blocking.map((r) => ({
    ...r,
    need: combine(r.need, groups.get(r.ticket) ?? [0, 0], (n, u) => Math.max(0, n - u)),
  }));
  return { charge: total([...groups.values(), reservedPeak(rest, now, end)]), groups, blocking };
}

export function shortage(
  job: Candidate,
  running: Job[],
  reservations: Map<number, Reservation>,
  use: Map<number, Pair>,
  budget: Pair,
  now: number,
  noSwap: string | null,
) {
  const { charge, groups, blocking } = taken(job, running, reservations, use, now);
  if (!running.length && !blocking.length) return null;
  const own = reservations.get(job.reservation ?? 0),
    inside = groups.get(job.reservation) ?? [0, 0];
  return (
    dimensions
      .flatMap((i) => {
        const free = budget[i] - charge[i];
        if ((own && inside[i] + job.need[i] <= own.need[i]) || job.need[i] <= free + 1e-9) return [];
        const because = i === 1 && noSwap ? " because " + noSwap : "";
        return ["needs " + number(job.need[i]) + " " + UNITS[i] + ", " + number(Math.max(0, free)) + " free" + because];
      })
      .join(" and ") || null
  );
}

export function members(processes: Processes, wrapper: number, group: number) {
  const children = new Map<number, number[]>();
  for (const [pid, [parent]] of processes) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(pid);
  }
  group = children.get(wrapper)?.find((pid) => processes.get(pid)?.[1] === pid) ?? group;
  const pending = [wrapper],
    found = new Set<number>();
  if (group) for (const [pid, [, gid]] of processes) if (gid === group) pending.push(pid);
  for (const pid of pending) {
    if (!processes.has(pid) || found.has(pid)) continue;
    found.add(pid);
    pending.push(...(children.get(pid) ?? []));
  }
  return { found, group };
}

export function smooth([average, weight]: Pair, value: number, seconds: number): Pair {
  const keep = Math.exp(-seconds / 15),
    next = weight * keep + 1 - keep;
  return [(average * weight * keep + value * (1 - keep)) / next, next];
}

export function cpuSpent(previous: bigint, last: bigint, current: bigint) {
  const base = previous > last ? previous : last;
  return current > base ? current - base : 0n;
}

export const number = (n: number) => n.toFixed(1).replace(/\.0$/, "");
export function span(seconds: number) {
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return Math.max(0, Math.round(seconds)) + "s";
  return minutes < 60 ? minutes + "m" : Math.floor(minutes / 60) + "h" + String(minutes % 60).padStart(2, "0") + "m";
}
