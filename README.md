# System Controller

System Controller shares a Mac's CPU and memory between coding agents. It is optional, and each Mac has its own copy. It requires a Mac with Apple silicon. Tested on one Mac.

## Install or update

Run the same command to install System Controller and to update it later.

```sh
curl -fsSL https://github.com/wrick17/system-controller/releases/latest/download/install.sh | sh
```

By default, the service keeps a quarter of the Mac's cores and memory free, rounded up. Agents can use the rest of the memory plus swap, until the whole Mac has 12 GB of swap in use. At that limit, a new job starts only if it fits in free memory or no other job runs. To set your own reserve, pass both values.

```sh
curl -fsSL https://github.com/wrick17/system-controller/releases/latest/download/install.sh | sh -s -- --keep-cores 4 --keep-memory 6
```

An update without these values keeps the reserve you already have. If you pass only one value, the other returns to its default. To change the reserve without a download, run `system-controller install --keep-cores 4 --keep-memory 6`.

The installer downloads the latest release and checks it before it changes anything. The download includes Bun, so you do not need to install Bun. Install starts the service at login and adds the `heavy` and `system-controller` commands to `~/.local/bin`. If an update fails, the installer puts the previous version back.

## Uninstall

```sh
system-controller uninstall
```

This command stops the service and removes the programs and both commands. It keeps the data in `~/.local/state/system-controller`.

## Use

Open <http://localhost:47114> or run `system-controller status` to see running and waiting jobs. For an urgent job, select **Start now** on the page: the job starts within seconds, ahead of the queue and even without enough free cores or memory. Use `system-controller front TICKET` or `system-controller cancel TICKET` to change the queue.

Heavy jobs load the whole Mac for minutes, such as an app build for a simulator or builds of many projects. Agents run single lints, tests, type checks and builds directly. A job that `--minutes` or its last runs put at 1 minute or less starts without a queue.

Run heavy jobs with `heavy [options] -- command args` or pass a shell script as one argument. Options are `--cpu N`, `--memory GB`, `--minutes N`, `--high`, `--note TEXT`, `--reservation ID`, and `--wait MINUTES`. `--minutes` is the expected run time, not a limit. An agent can update it later with the MCP tool `set_minutes`. When the service is unreachable, `heavy` uses two shared slots. Exit 75 means the job never started. Exit 76 means the job started and was stopped for memory pressure.

Add or remove the optional MCP server for your agent.

```sh
claude mcp add --scope user --transport http system_controller http://127.0.0.1:47114/mcp
claude mcp remove --scope user system_controller
codex mcp add system_controller --url http://127.0.0.1:47114/mcp
codex mcp remove system_controller
```

## Develop

Development requires Bun 1.5 or later. Run `bun install` once, and run `bun run verify` to check a change. To run the service in the foreground, use `./system-controller serve`.

To install the service from this folder instead of a release, run `./system-controller install`. It accepts the same reserve values. Run it again after you move this folder or change your Bun installation. To return to the release, run the install command at the top of this page.

To publish a release, push your commits to `master` and run this on a Mac with Apple silicon:

```sh
heavy --wait 60 -- ./release.sh v1.2.3
```

It tests the code, builds the archive, tests the archive, creates the tag, and publishes the release with the [GitHub CLI](https://cli.github.com). If a test or the build fails, it publishes nothing. To build and test the archive without publishing it, run `./build.sh v1.2.3` and then `./smoke.sh v1.2.3`.

See [the design](docs/design.md) for the full contract.
