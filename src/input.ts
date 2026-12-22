import { basename } from "node:path";

export type Body = Record<string, unknown>;
export const object = (v: unknown): v is Body => v !== null && typeof v === "object" && !Array.isArray(v);
export class Refused extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export const clean = (s: string) => s.replace(/[\p{C}\p{Z}\s]+/gu, " ").trim();
const length = (s: string) => [...s].length;
export function text(value: unknown, name: string, limit: number) {
  if (typeof value !== "string" || !value.trim() || length(value) > limit)
    throw new Refused(name + " must be text of at most " + limit + " characters");
  return value;
}

export const optionalText = (v: unknown, name: string, limit: number) =>
  v == null ? null : clean(text(v, name, limit));
export function positive(value: unknown, name: string, limit: number) {
  if (typeof value !== "number" || !(value > 0 && value <= limit))
    throw new Refused(name + " must be a number above 0, at most " + limit);
  return value;
}

export function whole(value: unknown, name: string) {
  if (typeof value !== "number" || !Number.isInteger(value) || Math.abs(value) >= 2 ** 31)
    throw new Refused(name + " must be a whole number");
  return value;
}

export const optionalNumber = (body: Body, name: string, limit: number) =>
  body[name] == null ? null : positive(body[name], name, limit);
export const needs = (body: Body) =>
  [optionalNumber(body, "cpu", 10_000), optionalNumber(body, "memory_gb", 100_000)] as const;

export function about(body: Body) {
  const agent = body.agent === undefined ? "unknown" : body.agent;
  if (agent !== "claude" && agent !== "codex" && agent !== "unknown")
    throw new Refused("agent must be claude, codex or unknown");
  return { agent, thread: optionalText(body.thread, "thread", 200), note: note(body.note) };
}
export function note(v: unknown) {
  if (v != null && typeof v !== "string") throw new Refused("note must be text");
  return [...clean(v ?? "")].slice(0, 200).join("") || null;
}

const RUNNERS = new Set("bun bunx npm npx pnpm yarn deno cargo go swift make turbo nx".split(" "));
const KEYWORDS = new Set("do then else elif if while until ! { } done fi time".split(" "));
const ASSIGNMENT = /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/;
const PROGRAM = /^[A-Za-z0-9_.+-]{1,40}$/;
const UNSURE = /\$[({']|\x60|=\(|\[\[|\bcase\s/;
const TOKEN =
  /[ \t\r]+|#[^\n]*|(?<redirect>[&\d]*[<>][<>&|(]*)|(?<end>[;&|()\n]+)|(?<word>(?:[^\s;&|()<>'"\\]|\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*")+)/y;
const unquote = (s: string) =>
  s.replace(
    /'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])/g,
    (_, single, double, escaped) => single ?? double?.replace(/\\(["\\])/g, "$1") ?? escaped,
  );

export function summary(script: string) {
  script = script.split("<<", 1)[0].replaceAll("\\\n", " ").trim();
  const commands: string[][] = [[]];
  const unsure = UNSURE.test(script);
  for (let at = 0; at < script.length;) {
    TOKEN.lastIndex = at;
    const match = unsure ? null : TOKEN.exec(script);
    if (!match) {
      const first = script.split(/\s/, 1)[0];
      commands.splice(0, commands.length, [/^[\w./+-]+$/.test(first) ? first : "…"]);
      break;
    }
    at = TOKEN.lastIndex;
    if (match.groups?.end) commands.push([]);
    if (match.groups?.redirect) commands.at(-1)!.push("");
    if (match.groups?.word) commands.at(-1)!.push(unquote(match[0]));
  }
  const parts: string[] = [];
  for (const words of commands) {
    const at = words.findIndex((w) => !KEYWORDS.has(w) && !ASSIGNMENT.test(w));
    if (at < 0) continue;
    const name = basename(words[at]);
    let part = PROGRAM.test(name) ? name : "…";
    if (RUNNERS.has(name))
      for (const w of words.slice(at + 1, at + 3)) {
        if (!/^[a-z][a-z:-]*$/.test(w)) break;
        part += " " + w;
      }
    parts.push(part);
    if (parts.length === 5) break;
  }
  const label = parts.join("; ") || "…";
  return label.length <= 120 ? label : label.slice(0, 119) + "…";
}
