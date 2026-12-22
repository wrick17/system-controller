import type { Machine, Pair, Reading } from "./rules";

export class Fake implements Machine {
  total: Pair = [14, 24];
  tick = 1;
  now = 1_000_000;
  time = 0;
  busy = 0;
  bg = 0;
  memory = 0;
  swap: number | null = 0;
  pressure = false;
  rows = new Map<
    number,
    { parent: number; group: number; started: string; own: bigint; reaped: bigint; memory: number }
  >();
  add(pid: number, parent = 1, group = 1, started = "1.000000", memory = 0) {
    this.rows.set(pid, { parent, group, started, own: 0n, reaped: 0n, memory });
  }
  advance(s: number) {
    this.now += s;
    this.time += s;
    this.busy += s * this.bg;
  }
  read(): Reading {
    return [this.time, this.busy, this.memory, this.swap];
  }
  critical() {
    return this.pressure;
  }
  start(pid: number) {
    return this.rows.get(pid)?.started ?? null;
  }
  processes() {
    return new Map([...this.rows].map(([pid, r]) => [pid, [r.parent, r.group] as [number, number]]));
  }
  usage(pid: number): [bigint, bigint, number] | null {
    const r = this.rows.get(pid);
    return r ? [r.own, r.reaped, r.memory] : null;
  }
}
