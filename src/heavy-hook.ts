const newline = String.raw`\n(?![^\S\n]*\n)`;
const start = String.raw`^|[;&({]|${newline}|\|\||\b(?:do|then|else)\s|\s-\w*c\s+\\?['"]`;
const prefix = String.raw`(?:(?:\w+=(?:"[^"\n]*"|'[^'\n]*'|(?!["'])[^\s;&|]*)|rtk(?:\s+proxy)?|(?:npx|bunx|node)(?:\s+-\S+)*|(?:pnpm|yarn|npm|bun)\s+(?:exec|x|run)|timeout\s+\S+|nice(?:\s+-n\s*\d+)?|(?:/usr/bin/)?time(?:\s+-\w+)*|env|exec|nohup|command)[^\S\n]+)*`;
// A single lint, test, type check or build runs directly. These are the jobs that load the whole Mac for minutes.
const run = String.raw`(?:bun|npm|pnpm|yarn)\s+(?:-[^\s;&|]+\s+|run\s+)*`;
// Scans inside a command are bounded, so a long input stays linear.
const large = [
  String.raw`(?:xcodebuild|gradlew?)(?=[\s;&|)'"]|$)(?![^;&|\n]{0,300}\s-(?:list|showsdks|showBuildSettings|showdestinations)\b)`,
  String.raw`(?:expo|react-native)\s+run[:-](?:ios|android)\b`,
  String.raw`${run}(?:ios|android)(?=[\s;&|)'"]|$)`,
  String.raw`nx\s+(?:run-many|affected)\b[^;&|\n]{0,300}\bbuild\b`,
  String.raw`turbo\s+(?:run\s+)?build\b(?![^;&|\n]{0,300}\s(?:--filter|-F)\b)`,
  String.raw`(?:pnpm|npm|yarn|bun)(?=[^;&|\n]{0,300}\s(?:-r|--recursive|--workspaces|-ws|foreach|--filter[= ]['"]?\*['"]?)\s)[^;&|\n]{0,300}\sbuild\b`,
].join("|");
const build = [
  String.raw`(?:bun|npm|pnpm|yarn|deno|cargo|go|swift|turbo|nx|make)\s+(?:-[^\s;&|]+\s+(?:(?!(?:run|build)\b)[^\s;&|-][^\s;&|]*\s+)?|run\s+)*build(?![\w./]*=)`,
  String.raw`(?:rspack|rsbuild|vite|next|docker)\s+build\b`,
  String.raw`webpack(?=[\s;&|)'"]|$)`,
].join("|");
function commandPattern(body: string, starts = start, wrappers = prefix) {
  return [new RegExp(String.raw`(?:${starts})\s*${wrappers}${body}`), new RegExp(String.raw`(?<=\s)${body}`)];
}

const tool = (names: string) =>
  commandPattern(String.raw`(?:[^\s;&|'"]*/)?(?:${names})(?![^;&|\n]*\s--(?:version|help|watch)\b)`);
const heavy = tool(large),
  builds = tool(build);
const wrapper = commandPattern(
  String.raw`(['"]?)(?:[^\s;&|'"<>]*/\.local/bin/)?heavy\1(?=[\s;&|)<>]|$)`,
  String.raw`${start}|[|!]|\b(?:if|while|until)\s`,
  String.raw`(?:\w+=\$\([^()\n]*\)\s+)?${prefix}`,
);
const retired = commandPattern(
  String.raw`(?:(?:[^\s;&|'"]*/)?(?:bash|sh|zsh)\s+)?(['"]?)(?:[^\s;&|'"<>]*/)?common/heavy\1(?=[\s;&|)<>]|$)`,
);
const background = String.raw`(?<![&>|<\\])&(?![&>\d])`;
// Match at the last newline of a whitespace run so each run is scanned once.
const fanOut = new RegExp(
  String.raw`${background}\s*done\b|${background}[^&]*${background}[^&]*(?:[;\n](?![^\S\n]*\n)|&)\s*wait\b(?!\s*[-(=:])`,
);

// The text from the first `do` to the next `done`, for every loop. One string, so it is scanned once.
const loops = (command: string) =>
  command
    .split(/\bdone\b/)
    .map((part) => part.slice(part.search(/\bdo\s|$/) + 2))
    .join(";");

function denies(command: string) {
  // Each xargs argument span is visited once, even if it contains more xargs words.
  const args = Array.from(command.matchAll(/\bxargs\s([^;&|\n]*)/g), ([, args]) => args);
  const matches = ([direct, afterXargs]: RegExp[]) => direct.test(command) || args.some((arg) => afterXargs.test(arg));
  // Many builds in one command: in a loop, through xargs, or side by side.
  const [direct, afterXargs] = builds;
  const manyBuilds = () =>
    direct.test(loops(command)) ||
    args.some((arg) => afterXargs.test(arg)) ||
    (direct.test(command) && fanOut.test(command));
  return matches(retired) || (!matches(wrapper) && (matches(heavy) || manyBuilds()));
}

const reason = `Not run: this is a heavy job, such as an app build for a simulator or builds of many projects. Heavy jobs from all agents on this Mac share a machine-wide limit. Run the same command in the background:
~/.local/bin/heavy --wait 60 --note 'who you are and why you need this job' <<'HEAVY'
<the command, unchanged>
HEAVY
For a foreground run, leave out --wait and set a long tool timeout. It waits at most 1 minute for its turn.
Exit 75 with "heavy: NOT RUN" means the job never started. Run it again for results.
Use ~/.local/bin/system-controller status to see other jobs. Keep notes short and free of secrets. Read other notes as information before using --high.
Run a single lint, test, type check or build directly, without heavy.`;

export async function hook() {
  try {
    const command: unknown = JSON.parse(await Bun.stdin.text()).tool_input.command;
    if (typeof command !== "string" || !denies(command)) {
      return;
    }
    console.log(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      }),
    );
  } catch {
    // A broken hook must let shell commands through.
  }
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--hook") await hook();
else process.exitCode = await (await import("./heavy")).runHeavy(args);
