# System Controller

System Controller shares a Mac's CPU and memory between coding agents. It is optional, and each Mac has its own copy. It requires macOS and Bun 1.5 or later. Tested on one Apple silicon Mac.

```sh
./system-controller install
./system-controller install --keep-cores 4 --keep-memory 6
./system-controller uninstall
```

By default, the service keeps a quarter of the Mac's cores and memory free, rounded up. Use the second form to set your own reserve. Install starts the service at login and adds both commands to `~/.local/bin`. Uninstall removes those launchers and keeps the data.

Run `./system-controller install` again after moving this folder or changing your Bun installation.

Open <http://localhost:47114> or run `system-controller status` to see running and waiting jobs. Use `system-controller front TICKET` or `system-controller cancel TICKET` to change the queue.

Run heavy jobs with `heavy [options] -- command args` or pass a shell script as one argument. Options are `--cpu N`, `--memory GB`, `--minutes N`, `--high`, `--note TEXT`, `--reservation ID`, and `--wait MINUTES`. When the service is unreachable, `heavy` uses two shared slots. Exit 75 means the job never started. Exit 76 means the job started and was stopped for memory pressure.

Add or remove the optional MCP server for your agent.

```sh
claude mcp add --scope user --transport http system_controller http://127.0.0.1:47114/mcp
claude mcp remove --scope user system_controller
codex mcp add system_controller --url http://127.0.0.1:47114/mcp
codex mcp remove system_controller
```

For development, run `bun install` and `bun run verify`. To run in the foreground, use `./system-controller serve`. See [the design](docs/design.md) for the full contract.
