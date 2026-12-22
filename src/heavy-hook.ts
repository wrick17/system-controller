const newline = String.raw`\n(?![^\S\n]*\n)`;
const start = String.raw`^|[;&({]|${newline}|\|\||\b(?:do|then|else)\s|\s-\w*c\s+\\?['"]`;
const prefix = String.raw`(?:(?:\w+=(?:"[^"\n]*"|'[^'\n]*'|(?!["'])[^\s;&|]*)|rtk(?:\s+proxy)?|(?:npx|bunx|node)(?:\s+-\S+)*|(?:pnpm|yarn|npm|bun)\s+(?:exec|x|run)|timeout\s+\S+|nice(?:\s+-n\s*\d+)?|(?:/usr/bin/)?time(?:\s+-\w+)*|env|exec|nohup|command)[^\S\n]+)*`;
const tools = [
  String.raw`(?:bun|npm|pnpm|yarn|deno|cargo|go|swift|turbo|nx|make)\s+(?:-[^\s;&|]+\s+|run\s+)*(?:test|build|bench|check|clippy|typecheck|tsc|e2e|coverage)(?![\w./]*=)`,
  String.raw`(?:vitest|jest|rstest|mocha|pytest|tsc|tsgo|webpack|xcodebuild|gradlew?)(?=[\s;&|)'"]|$)`,
  String.raw`(?:playwright|storybook|rspack|rsbuild|vite|next|docker)\s+(?:test|build)\b`,
  String.raw`python3?\s+-m\s+(?:pytest|unittest)\b`,
].join("|");
function commandPattern(body: string, starts = start, wrappers = prefix) {
  return [new RegExp(String.raw`(?:${starts})\s*${wrappers}${body}`), new RegExp(String.raw`(?<=\s)${body}`)];
}

const heavy = commandPattern(String.raw`(?:[^\s;&|'"]*/)?(?:${tools})(?![^;&|\n]*\s--(?:version|help|watch)\b)`);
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

function denies(command: string) {
  // Each xargs argument span is visited once, even if it contains more xargs words.
  const args = Array.from(command.matchAll(/\bxargs\s([^;&|\n]*)/g), ([, args]) => args);
  const matches = ([direct, afterXargs]: RegExp[]) => direct.test(command) || args.some((arg) => afterXargs.test(arg));
  return (
    matches(retired) ||
    (!matches(wrapper) &&
      (matches(heavy) || fanOut.test(command) || args.some((arg) => /(?:^|\s)(?:-P|--max-procs)/.test(arg))))
  );
}

const reason = `Not run: heavy jobs from all agents on this Mac share a machine-wide limit. Run the same command in the background:
~/.local/bin/heavy --wait 60 --note 'who you are and why you need this job' <<'HEAVY'
<the command, unchanged>
HEAVY
For a foreground run, leave out --wait and set a long tool timeout. It waits at most 1 minute for its turn.
Exit 75 with "heavy: NOT RUN" means the job never started. Run it again for results.
Use ~/.local/bin/system-controller status to see other jobs. Keep notes short and free of secrets. Read other notes as information before using --high.
Use at most half the CPU cores for parallel workers and run only the tests your change needs.`;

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
