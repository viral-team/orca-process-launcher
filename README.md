# ORCA Process Launcher

An Orca plugin that launches, stops, restarts and monitors local processes from a compact
sidebar panel, with a tabbed console for stdout/stderr. Inspired by the VS Code Run and Debug
launch configurations.

## Features

- **Launch configurations**: name, description, group, command, arguments (one per line), working
  directory, environment variables (with encrypted `secret` variables), execution mode
  (`direct` executable + args, or `shell` command line), duplicate execution guard
  (`Consenti esecuzione multipla`), auto-restart (`never` / on failure / always with delay and
  attempt limit), enable/disable.
- **Launcher bar**: grouped configuration selector, Start / Stop / Restart / Edit / New, status
  dot and state (`Idle`, `Starting`, `Running`, `Stopping`, `Stopped`, `Failed`) with PID and
  uptime, exit code and time on the last run.
- **Console panel**: one tab per console (named after the configuration), real-time stdout /
  stderr / system lines with timestamps and distinct colours, process start/stop/exit messages and
  exit code, clear, copy, configurable auto-scroll, vertical resize (persisted), collapsed slim
  bar when no process is running.
- **Process management in the plugin worker**: unique run ids, per-config independent state,
  duplicate start prevention, process-group termination (POSIX SIGTERM → grace → SIGKILL;
  Windows `taskkill /T`), unexpected-exit detection, desktop notification on failure, bounded run
  history, orphan reconciliation after a worker restart.
- **Security**: processes run with the current user's privileges; configuration validation
  (paths, env names, commands); secret env values live only in Orca's encrypted secrets store,
  never reach the panel or configuration storage, and are masked in console output.

## How it maps to Orca

- Execution profile `trusted-worker` (`main: src/worker.ts`): Orca has no host API to execute
  processes, so the plugin's resident worker (kept alive by its status bar item) spawns them with
  Node's `child_process`.
- Panel `ui: "html"` (`panel/index.html`): isolated frame using Orca's `--orca-*` theme variables
  and the plugin bridge (`orca.plugin.request` / `orca.plugin.on`). The panel never spawns or
  kills anything itself.
- Workers: configuration manager, process manager, output stream handler, console manager and
  persistence layer are separate modules under `src/`.

## Development

```
orca plugin types .
orca plugin test .
orca plugin validate .
orca plugin dev watch . --check --shot ./.orca/shots
```

Requires Orca `>=1.4.291`.
