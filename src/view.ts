import type { Controller } from "./controller";
import { number, span, type Pair } from "./rules";

type Status = Awaited<ReturnType<Controller["status"]>>;
type Job = Status["running"][number] | Status["waiting"][number];
export const pair = (p: Pair) => ({ cpu: Math.round(p[0] * 100) / 100, memory_gb: Math.round(p[1] * 100) / 100 });
const room = (cpu: number, memory: number) => `${number(cpu)} cores, ${number(memory)} GB`;
const needs = (job: Job) => `needs ${room(job.need_cpu, job.need_memory_gb)}`;
const note = (item: { note: string | null }) => (item.note ? `. Note: ${item.note}` : "");

export function oneLine(job: Omit<Status["waiting"][number], "title" | "why">) {
  let time = span(job.seconds);
  if (job.state !== "run") time = `waited ${time}`;
  else if (job.expected_s) {
    const over = job.seconds - job.expected_s,
      expected = span(job.expected_s);
    time += over > 0 ? `, ${span(over)} over the expected ${expected}` : ` of about ${expected}`;
  }
  const priority = job.high ? ", high" : "",
    front = job.front ? ", moved to the front" : "";
  return `#${job.ticket} ${job.agent} ${job.command} in ${job.folder}, ${time}${priority}${front}${note(job)}`;
}

export function render(status: Status) {
  const fields = [
    ["This Mac", status.total],
    ["Other apps use", status.background],
    ["Kept free for you", status.kept_free],
    ["Agents may use", status.budget],
    ["Agents have taken", status.taken],
  ] as const;
  const lines = fields.map(([label, use]) => `${label}: ${room(use.cpu, use.memory_gb)}`);
  const { used_gb, limit_gb } = status.swap;
  lines.push(`Swap: ${used_gb === null ? "not known, limit" : number(used_gb) + " of"} ${limit_gb} GB`);
  if (status.memory_critical) lines.push("Memory pressure is critical, so nothing starts.");
  const section = <T extends { thread: string | null; title: string | null; reservation?: number | null }>(
    name: string,
    items: T[],
    line: (item: T) => string,
    about?: (item: T) => string,
  ) => {
    lines.push(`\n${name}: ${items.length || "nothing"}`);
    for (const item of items) {
      const reservation = item.reservation && `in reservation #${item.reservation}`;
      const details = [item.title || item.thread, about?.(item), reservation].filter(Boolean).join("; ");
      lines.push(`  ${line(item)}\n      ${details}`);
    }
  };
  section("Running", status.running, oneLine, (job) => {
    const use = job.cpu === null ? "not measured yet" : `uses ${room(job.cpu, job.memory_gb ?? 0)}`;
    const remaining = (job.expected_s ?? 0) - job.seconds;
    const left = remaining > 0 ? `; about ${span(remaining)} left` : "";
    return `${use}; ${needs(job)}${left}`;
  });
  section("Waiting", status.waiting, oneLine, (job) => `${needs(job)}; ${job.why}`);
  if (status.reservations.length)
    section("Reservations", status.reservations, (r) => {
      const starts = r.starts_in_s ? `starts in ${span(r.starts_in_s)}, ` : "";
      return `#${r.ticket} ${r.agent}, ${room(r.cpu, r.memory_gb)}, ${starts}ends in ${span(r.ends_in_s)}${note(r)}`;
    });
  return lines.join("\n");
}
