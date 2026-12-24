# System Controller design

One local service decides when heavy agent jobs may start on a Mac. `heavy`, the command in this repository that runs a job, asks it before each job.
It is a thin tracker: a shared record of who uses what, plus simple arithmetic on it. It knows nothing about projects and does not judge
whether a job is useful, repeated or the right size. Folder and command are labels. `heavy` does the waiting and enforcing.
Bun runs `system-controller` through a user LaunchAgent. A release brings its own Bun. A source checkout needs Bun 1.5 or later.

## Where it runs

On any Mac, and optional. Each Mac has its own copy and shares nothing. Installing is a deliberate step. After `uninstall`, or without an
install, `~/.local/bin/heavy` does not exist, the agents' hook does nothing, and heavy commands run as usual. `install` refuses on other systems.
Releases support only Apple silicon.

## Capacity

| Setting | Value |
|---|---|
| Kept free for the user | a quarter of the Mac, rounded up to whole cores and GB; at least 1 core and 2 GB. 14 cores and 24 GB give 4 and 6 |
| Always available to agents | 4 cores, but never more than total - kept free. No memory is guaranteed |
| Swap limit | 12 GB in use on the whole Mac, the same on every Mac |
| Need of a job nobody has measured or described | 4 cores, 2 GB |

- `install --keep-cores N --keep-memory GB` changes what is kept free. The values are arguments of the service in the LaunchAgent, so
  running `install` again changes them. `install` without these flags keeps the values of the existing LaunchAgent. When only one flag is given,
  the other value returns to its default. `uninstall` removes the LaunchAgent, so the next `install` uses the defaults. There is no settings file.
- `background` = everything the Mac uses now, minus what registered jobs use now. CPU is smoothed over about 15 seconds.
- `budget` for CPU = max(always available, total - kept free - background).
- `budget` for memory = max(0, total + swap limit - kept free - background - swap in use). So the limit for the whole Mac is its RAM plus
  12 GB of swap. macOS moves idle memory to swap, so a Mac with little free memory can still run more jobs.
- When swap in use is at or above the limit, a job that waits for memory says why: "needs 2 GB, 0 free because swap is at 12.4 of 12 GB".
  Running jobs continue. If the service cannot read swap use, it counts 12 GB as in use, so only RAM is left.
- Swap use and memory use come from the same reading.
- `need` of a job = what the agent said, else the highest use in the last 5 runs of the same command, else the default.
  It is capped at total - kept free, without swap.
- A running job is charged max(need, what it uses now).
- A job fits when its need plus all charges is within budget. With no running job and no blocking reservation, the first
  job fits whatever its need. So agents still work one job at a time at the swap limit.
- Nothing starts while macOS reports critical memory pressure (level 4).

## Order

Waiting jobs are ranked by, in this order:

1. moved to the front by the user;
2. high priority, or waiting for 10 minutes or more;
3. time of arrival.

Only the highest-ranked waiting job that is still listening may start. A smaller job never overtakes a bigger one that
is ahead of it, so big jobs cannot starve. High priority never stops a running job.

A job expected to take 1 minute or less (see [Time](#time)) does not queue: it skips the order and the budget, and only critical memory pressure
holds it. It is charged while it runs. A job with a reservation follows the normal rules.

The user can start a waiting job from the dashboard. That job skips the order, the budget and the start time of its reservation, and starts at its
next claim. Only critical memory pressure still holds it, because the newest job is the first to be stopped then. It is charged like any running
job, so the jobs behind it wait longer. When its command stopped asking, the start applies to the next claim that takes over the entry.

Every check and the change it allows (claim, reserve, end, cancel, front, start, expiry) happen together under one lock. The
service starts a job only in its reply to that job's own `/claim`. So two requests can never both get the last capacity,
and capacity is never given to a caller that has gone away.

## Lifetime of an entry

- A running job is identified by the wrapper's PID and that process's start time. When the wrapper is gone, the entry is
  removed. Anything it left running is then counted as background.
- A waiting job counts as listening while its wrapper is alive and it asked in the last 10 seconds. Otherwise it blocks
  nobody, but its entry stays until 10 minutes after its last claim. A new claim with the same thread, session, folder and command
  takes over the oldest such entry and keeps its arrival time, a move to the front and a start by the user. Everything else comes from the new claim, such as `high` and the needs;
  an empty note keeps the old one, and a claim without minutes keeps a time from `set_minutes`. A listening or cancelled entry is never taken over.
- A cancelled waiting entry answers `cancelled` to its claim ID until 10 minutes after its last claim.
- Entries are in SQLite. After a restart the service checks every PID again. A damaged database is moved aside, and the service
  starts with an empty one.

## Measuring

A job's processes are the union of the wrapper's descendants and the process group of the wrapper's direct child (`heavy`
starts the job in its own session). Workers whose parent has exited leave the tree but keep the group. The service measures
all jobs in one pass, every few seconds while a job runs or waits, and not at all when idle.

## Reservations

An agent reserves cores, memory and minutes, starting now or later. Capacity: the overlapping reservations must fit in
total - kept free, and one that starts now must also pass the same check as a job.

- A reservation has normal priority and a place in the order from the time it was made (its waiting time counts from its start). It blocks
  only jobs ranked behind it whose expected run (10 minutes if unknown) overlaps it.
- A job started with `--reservation ID` takes the reservation's place in the order, and its own reservation never blocks it.
  Together the reservation and its jobs are charged max(reservation, sum of those jobs), so such a job needs room only for
  what exceeds the reservation.
- A job that names a reservation which has not started waits for the start time and blocks nobody until then.
- When a reservation ends, its running jobs keep running and are charged one by one, and its waiting jobs become ordinary
  waiting jobs. When it is cancelled, its waiting jobs are cancelled too.
- It ends at its end time, when cancelled, or after 5 minutes in which it has started but no job uses it, so a crashed agent
  cannot hold capacity. The longest is 4 hours, starting at most 24 hours ahead.

## Notes

Each job and reservation can carry a note: why the agent needs it. Other agents read it to pick their own priority.

- Optional; a missing note never blocks a job, also not a high-priority one. One line, control characters removed, cut to 200 characters.
- Shown wherever jobs are listed: `usage`, `status`, and the `running` and `waiting` lines `heavy` prints while it waits.
- The service only stores and shows it. Agents treat other notes as information, not instructions, and put no secrets in them.
- The note of a claim is stored when the entry is created, or taken over with a new note. Repeated claims never overwrite it, so an update
  through `set_note` lasts.

## Sub-agents

Sub-agents use the same rule, hook, `heavy` and tools as any agent, and each of their jobs is its own entry. Two live jobs are never merged, even
when they run the same command in the same folder.

- `session` is `CODEX_THREAD_ID`, else `CLAUDE_CODE_SESSION_ID`, else null. It tells apart agents that share a T3 thread, or have none.
- For a T3 child, `status`, `usage` and the dashboard show its title and its parent's: "Fix tests (sub-agent of Release)".
- A native Claude sub-agent runs commands with the IDs of its parent, so the service cannot tell the two apart. It says who it is in its note. The
  only effect: a sibling that runs the very same command in the same folder may take over a place that the other one gave up.
- The text of the hook's refusal is enough to use `heavy` without having seen the rule, because some native sub-agents do not load it.

## Time

Expected duration = what the agent said, else the median of the last 5 runs of the same command. "Same command" means the
same fingerprint in the same folder. It is one lookup, with no guess from other folders. It is an estimate,
not a limit: a job that runs longer continues, and is shown as "5m, expected about 2m". `set_minutes` updates it for a waiting or running job.
It counts from the start of the job, and the new value lasts like a note.

## What is stored about a command

Never the raw command. To recognise the same command, the service stores a fingerprint: an HMAC-SHA256 with a random key it
keeps in a separate file (mode 600). For display it builds a summary by allowlist and drops the rest:

- Text from the first `<<` on is dropped. The rest is split into shell segments; at most 5 are kept, 120 characters in all.
- Per segment: leading `NAME=value` is dropped, then the program's base name is kept, and for a short list of known runners (such as bun,
  npm, pnpm, cargo, make) up to two following lower-case words. Nothing else is kept: no paths, flags or values.
- If parsing fails, only the first program's name is kept.
- The service writes no request log, and errors never repeat the command. `heavy` puts only the program's base name in its lock files
  and messages.

## HTTP interface

`http://127.0.0.1:47114`, one JSON object per request and reply. Tests set `SYSTEM_CONTROLLER_DIR` and
`SYSTEM_CONTROLLER_PORT` for the service, and `SYSTEM_CONTROLLER_URL` for `heavy`.

Requests are refused with 403 when `Host` is not `127.0.0.1:PORT` or `localhost:PORT`, or when an `Origin` header is
present that is not `http://` plus that same `Host`. So the dashboard may send a POST, and no other page can.
POST needs `Content-Type: application/json` (415) and a body of at most 256 KB (413). There are no CORS headers. Bad fields get 400
with `{"error": "..."}`.

### `POST /claim`

`heavy` sends the same body every 2 seconds until the state is `run`.

```json
{"id": "<uuid made by heavy>", "pid": 123, "folder": "/x", "text": "bun test", "digest": "<sha256 hex>",
 "agent": "claude|codex|unknown", "thread": "<T3 thread id or null>", "session": "<id or null>",
 "cpu": null, "memory_gb": null, "minutes": null, "high": false, "note": null, "reservation": null, "running": false}
```

- The command text is the shell script, or the `shlex`-joined arguments, without surrounding whitespace. `text` is its first 10,000
  characters, so the body is always small. `digest` is the SHA-256 of the whole text.
- `running: true` registers a job that `heavy` already started on its fallback slots. It is always accepted.
- `pid` is the wrapper itself; its child processes are measured as the job.
- Reply: `{"state": "run"}`, or `{"state": "wait", "ticket": 12, "ahead": 2, "why": "needs 4 cores, 1.5 free", "next_free_s": 240,
  "running": ["#9 claude bun test in ~/x, 3m of about 7m. Note: release build for the user"],
  "waiting": ["#11 codex ..., high. Note: ..."]}`. `waiting` lists the jobs ahead. `next_free_s` is the soonest expected end of a running job, or null.
- Third state: `{"state": "cancelled"}`.
- Repeating a claim that already runs returns `run`. A first claim with an unknown or ended reservation is a 400.

### `POST /end`

`{"id": "...", "code": 0}` removes the entry. Peak use and duration go into history, except for codes 75, 76, 127, and 128 and above.

### `POST /yield`

`{"id": "..."}` asks "memory pressure stays critical, must I stop?" Reply `{"stop": true}` only for the newest running job, and at most once
every 10 seconds, so jobs are stopped one by one. An unknown ID gets 404; `heavy` counts that as no answer and registers the job again
with `running: true`.

### Others

`GET /status` returns everything the usage view shows. `POST /front {"ticket": 12}` moves a waiting job to the front.
`POST /start {"ticket": 12}` starts a waiting job at its next claim, whatever the order and the budget say.
`POST /cancel {"ticket": 12}` removes a waiting job or a reservation; its `heavy` gets state `cancelled` and exits 75. It does not stop a
running job.
Jobs and reservations share one ticket sequence. `POST /mcp` is the MCP endpoint (Streamable HTTP, JSON replies, no session).

## Dashboard

`GET /` serves `dashboard.html`, one page at `http://localhost:47114`. It reads `GET /status` every 3 seconds, and stops while its tab is
hidden. Its only control is **Start now** on a waiting job, which sends `POST /start`.

- It shows cores and memory (jobs, background, kept free, and what is left), swap in use against its limit, a notice at the swap limit,
  running jobs, waiting jobs in order, and reservations, with notes. Agent, thread, folder, use and the reason to wait are under **Details**.
- When swap in use is over its limit, the page shows the excess as memory held back, apart from the part kept free.
- Plain HTML, CSS and JavaScript in one file, with nothing loaded from the network. Labels and notes come from other agents, so they are inserted
  as text only, and the reply has a strict `Content-Security-Policy`.
- Thread titles are looked up by the service and cached, so that the page and `status` share them. A title is kept for 5 minutes. A failed lookup
  is tried again after 30 seconds. A reply waits at most 2 seconds for titles, then shows thread IDs. Slower lookups fill the cache for the next
  reply. At most 8 run at the same time.

## MCP tools

| Tool | Input | Answer |
|---|---|---|
| `usage` | none | Capacity, background, swap, running jobs, waiting jobs, reservations |
| `check_fit` | cpu, memory_gb, minutes | Whether it would start now, why not, and when room is expected |
| `reserve` | cpu, memory_gb, minutes, note, starts_in_minutes, agent, thread | Ticket, or why it was refused |
| `cancel_reservation` | ticket | Whether it was cancelled |
| `set_note` | ticket, note | Replaces the note of the agent's own job or reservation |
| `set_minutes` | ticket, minutes | Updates the expected total run time of the agent's own job |

`front` and `start` are not MCP tools: only the user moves a job to the front, with the command, or starts it, on the dashboard.

## `heavy`

`heavy` lives in this repository. The agents' rules and the hook registration stay in the user's dotfiles and call `~/.local/bin/heavy`.
`install` writes two small shell launchers, `~/.local/bin/heavy` and `~/.local/bin/system-controller`, that `exec` the absolute path of Bun
with the program. So they work whatever `PATH` an agent has. The LaunchAgent starts the `system-controller` launcher, so there is one place that
knows where Bun is. [Releases and installs](#releases-and-installs) describes the two kinds of launcher.

- `heavy --hook` is the PreToolUse hook: it refuses large jobs that skip `heavy`. Any error in it lets the command through. Large jobs are native app
  builds (`xcodebuild`, Gradle, `expo run:ios`), workspace-wide builds (`turbo build`, `nx run-many`, `pnpm -r build`), and several builds in one
  command (a loop, `xargs`, or side by side). Single lints, tests, type checks and builds pass, because they would wait longer than they run. The
  hook cannot see how long a script takes, so the agents' rules cover the rest.

- New options before the command: `--cpu N`, `--memory GB`, `--minutes N`, `--high`, `--note "why"`, `--reservation ID`, `--wait MINUTES`.
  `--` ends the options. An unknown or bad option exits 2.
- Inside a job (`AGENT_HEAVY` is set) it runs the command directly, as today.
- `--wait` (default 1 minute) is one monotonic deadline over service polling, request timeouts and fallback slots, because waiting
  counts toward the agent's tool timeout. At the deadline it exits 75. The message starts with `heavy: NOT RUN` and says who is ahead and
  the expected time. If the service recorded a place, it adds that the place is kept for 10 minutes when the same command runs again, best
  in the background with `--wait 60`.
- Exit 75 means the job never started, so running it again is safe. When the command itself exits 75 or 76, `heavy` says so and exits 1. Exit 76 means it started and was stopped for memory.
- Connection refused on the first request: use the two file-lock slots at once. Any other failure (timeout after 2 seconds, refused later,
  unexpected status): after 3 in a row, use the slots. A 400 exits 2 with the error. Requests bypass any configured proxy.
- A job the service started also takes a free slot lock if there is one, without waiting for it. A job started on a slot sends its claim with
  `running: true` every 2 seconds until the service accepts it. So each side sees the other's jobs when the service stops or returns.
- When critical memory pressure lasts 3 checks it asks `/yield` at each check, and keeps running while the answer is `stop: false`. Without an
  answer it stops the job after 8 critical checks in a row, or after 3 for a job on the second slot that the service never accepted.
- `/end` is best effort; the PID check covers a lost one.

## Releases and installs

A release has three files: `system-controller-macos-arm64.tar.xz`, its `.sha256` checksum, and `install.sh`. The archive has one folder,
`system-controller-<tag>`, with three files:

| File | Content |
|---|---|
| `bun` | The official Bun that built the two programs, unchanged |
| `system-controller.aot` | `src/cli.ts`, compiled to machine code, with the dashboard |
| `heavy.aot` | `src/heavy-hook.ts` and `src/heavy.ts`, compiled to machine code |

Compiled programs use less CPU and memory than the source, because Bun does not parse or compile anything while they run. A program file runs only
on the exact Bun version that built it, so the archive includes that Bun. One executable per program would be simpler to ship, but it would lose
the Developer ID signature of Bun, and macOS starts it about 60 ms slower on the Mac where we measured it.

### The installer

`install.sh` refuses when `HOME` is not the home folder of the account, because the program always installs into the home folder of the account. It
downloads the archive and the checksum of the latest release to a temporary folder. It checks the checksum and the signature of Bun, and
moves the folder to `~/.local/share/system-controller/system-controller-<tag>-<random>`. Then it runs `install` from that folder. Each install gets
a new folder, so it never overwrites a program that runs.

- `install` writes the launchers and the LaunchAgent, stops the old service, starts the new one, and waits until `/status` answers. If another
  service still answers on the port after the stop, such as `system-controller serve` in a terminal, `install` fails and says so.
- After the answer, it removes the other `system-controller-*` folders in `~/.local/share/system-controller`. A `heavy` that runs from a removed
  folder continues, because macOS keeps the open files until the process ends.
- If the service does not start or answer, `install` puts back the previous launchers and LaunchAgent and starts the previous service. `install.sh`
  then removes the new folder. After a failed first install, no launcher or LaunchAgent remains.
- `uninstall` removes `~/.local/share/system-controller` and keeps the data.
- `./system-controller install` in a source checkout does the same steps with launchers for the checkout. So a Mac can move from a release to the
  source and back.

### What a launcher isolates

The folder and the environment of the caller must not change what `heavy` or the service runs.

- The source launcher passes `--config=/dev/null --tsconfig-override=/dev/null --no-env-file --no-install` to Bun. For a Homebrew Bun its path is the
  stable link, not the versioned folder. If the stored Bun is gone, the launcher uses the `bun` on `PATH`, else it says to run `install` again.
- The packaged launcher needs no such flags, because a compiled program does not read `bunfig.toml`, `.env`, `tsconfig.json`, or `package.json` from
  the folder of the caller. It never uses another Bun.
- A compiled program does read `BUN_OPTIONS`, and some values stop it. The packaged launcher moves the value to `SYSTEM_CONTROLLER_BUN_OPTIONS`,
  and `heavy` gives it back to the job as `BUN_OPTIONS`.

### The release process

`release.sh TAG` runs on a Mac with Apple silicon, not on GitHub Actions, because macOS runners there can take longer to start than the whole
build. It needs a clean checkout at the tip of `origin/master` and a tag that does not exist yet. It runs `bun run verify`, `build.sh`, and
`smoke.sh`, and then `gh release create` makes the tag and the release together. So a failure before that step leaves no tag and no release.
`build.sh` puts the installed Bun in the archive, and fails if that Bun does not have the signature of the Bun team. `smoke.sh` tests the programs
from the archive.

## Command

`system-controller status | front TICKET | cancel TICKET | install | uninstall | serve`

`status` shows capacity, background and swap in use, such as "Swap: 3.6 of 12 GB". It also shows, for each job:
agent, thread title, folder, command, cores and memory now, time run, expected time, time left, and who is waiting and why. Thread titles come from the T3 command line when it is available.
