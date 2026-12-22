import { dlopen, ptr } from "bun:ffi";
import { cpus, totalmem } from "node:os";
import type { Machine, Pair, Processes, Reading } from "./rules";

const GIB = 2 ** 30;
export class Mac implements Machine {
  // Layouts from proc_info.h, resource.h, sys/sysctl.h and mach/vm_statistics.h.
  private lib = dlopen("/usr/lib/libSystem.B.dylib", {
    mach_host_self: { args: [], returns: "u32" },
    mach_timebase_info: { args: ["ptr"], returns: "i32" },
    host_statistics: { args: ["u32", "i32", "ptr", "ptr"], returns: "i32" },
    host_statistics64: { args: ["u32", "i32", "ptr", "ptr"], returns: "i32" },
    getpagesize: { args: [], returns: "i32" },
    sysctlbyname: { args: ["ptr", "ptr", "ptr", "ptr", "u64"], returns: "i32" },
    proc_listallpids: { args: ["ptr", "i32"], returns: "i32" },
    proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
    proc_pid_rusage: { args: ["i32", "i32", "ptr"], returns: "i32" },
  }).symbols;
  private host = this.lib.mach_host_self();
  private page = this.lib.getpagesize();
  private ticks?: Uint32Array;
  private busy = 0;
  private infoBuffer = new Uint8Array(136);
  private usageBuffer = new Uint8Array(256);
  readonly total: Pair = [cpus().length, totalmem() / GIB];
  readonly tick: number;

  constructor() {
    const timebase = new Uint32Array(2);
    if (this.lib.mach_timebase_info(ptr(timebase)) !== 0) throw new Error("cannot read mach timebase");
    this.tick = timebase[0] / timebase[1] / 1e9;
  }

  read(): Reading {
    const ticks = new Uint32Array(4),
      vm = new Uint32Array(38),
      size = new Uint32Array([4]);
    if (this.lib.host_statistics(this.host, 3, ptr(ticks), ptr(size))) throw new Error("cannot read CPU statistics");
    if (this.ticks) for (const i of [0, 1, 3]) this.busy += ((ticks[i] - this.ticks[i]) >>> 0) / 100;
    this.ticks = ticks;
    size[0] = 38;
    if (this.lib.host_statistics64(this.host, 4, ptr(vm), ptr(size))) throw new Error("cannot read VM statistics");
    // struct xsw_usage: total, available and used bytes, then the page size and the encrypted flag.
    const swap = new BigUint64Array(4);
    return [
      performance.now() / 1000,
      this.busy,
      ((vm[35] - vm[22] + vm[3] + vm[32]) * this.page) / GIB,
      this.sysctl("vm.swapusage", swap) ? Number(swap[2]) / GIB : null,
    ];
  }

  private sysctl(key: string, value: Int32Array | BigUint64Array) {
    const name = Buffer.from(key + "\0"),
      length = BigInt(value.byteLength),
      size = new BigUint64Array([length]);
    return this.lib.sysctlbyname(ptr(name), ptr(value), ptr(size), null, 0n) === 0 && size[0] === length;
  }

  critical() {
    const level = new Int32Array(1);
    return this.sysctl("kern.memorystatus_vm_pressure_level", level) && level[0] >= 4;
  }

  info(pid: number): [number, number, string] | null {
    const b = this.infoBuffer;
    if (this.lib.proc_pidinfo(pid, 3, 0n, ptr(b), b.byteLength) !== b.byteLength) return null;
    const v = new DataView(b.buffer);
    if (v.getUint32(4, true) === 5) return null;
    return [
      v.getUint32(16, true),
      v.getUint32(100, true),
      String(v.getBigUint64(120, true)) + "." + String(v.getBigUint64(128, true)).padStart(6, "0"),
    ];
  }

  start(pid: number) {
    return this.info(pid)?.[2] ?? null;
  }

  processes() {
    const ids = new Int32Array(Math.max(0, this.lib.proc_listallpids(null, 0)) + 500);
    const count = this.lib.proc_listallpids(ptr(ids), ids.byteLength),
      processes: Processes = new Map();
    for (const pid of ids.subarray(0, Math.max(0, count))) {
      const info = this.info(pid);
      if (info) processes.set(pid, [info[0], info[1]]);
    }
    return processes;
  }

  usage(pid: number): [bigint, bigint, number] | null {
    const b = this.usageBuffer;
    if (this.lib.proc_pid_rusage(pid, 1, ptr(b))) return null;
    const v = new DataView(b.buffer),
      u = (offset: number) => v.getBigUint64(offset, true);
    return [u(16) + u(24), u(96) + u(104), Number(u(72)) / GIB];
  }
}
