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
- **Workspace-scoped launcher**: by default the selector follows Orca's focused workspace
  (`workspace:read` + the `workspace.changed` event). Configurations created with `+` or the AI
  tool are stored with the selected workspace path and appear only there; manual configurations
  saved before v0.3 (without a workspace) stay visible everywhere. A workspace with no
  `.vscode/launch.json`/`tasks.json` and no saved configurations shows an empty selector.
- **Project switcher from the status bar**: the `Launcher` status bar item shows the number of
  running processes across all projects; clicking it opens (or focuses) the panel and raises a
  project picker listing every local Orca workspace with launcher configurations or running
  processes (running projects first, with their active process names and counts). Each project row
  has a contextual Play/Stop button driven by the real running state: Play starts every enabled
  configuration of the project (disabled ones, e.g. test suites, are skipped), Stop stops every
  process the launcher runs for that project. Each row expands to list the project's individual
  configurations with their own Play/Stop button. Selecting a project pins the panel to it without
  changing Orca's focused workspace; the workspace line above
  the launcher buttons opens the same picker. "Segui workspace attivo" returns to following focus.
  Processes of other projects keep running in the worker and stay visible/controllable when their
  project is selected: the launcher auto-selects a running configuration and its console.
- **Live VS Code configurations**: `.vscode/launch.json` and `.vscode/tasks.json` (JSONC) of the
  focused workspace appear automatically in the selector and are read live (`.vscode` changes
  and workspace switches refresh the list; nothing is copied into plugin storage). Debugger-backed
  launch configurations run as plain processes with the debugger bypassed:
  `node`/`pwa-node` (plus `node-terminal` run as its `command` in a shell), `npm`,
  `python`/`debugpy`, `go`, `coreclr`/`dotnet`,
  `cppdbg`/`lldb`/`swift`, `rust`/`gdb`, `php`/`phpdbg`, `ruby`/`rdbg`, `perl`/`perl5db`,
  `bash`/`sh`; `process`/`shell`/`npm` tasks with platform overrides. For example a `debugpy`
  configuration with `module: "uvicorn"` runs `python -m uvicorn …`; `cwd` and the Python
  interpreter come from the JSON (`python`/`pythonPath`, or a `.venv` under the cwd/workspace
  when none is declared). `attach` requests, browser debuggers and unsupported variables are
  skipped. `${workspaceFolder}` resolves to the workspace root; `${env:NAME}` resolves at spawn
  time. `envFile` entries are live references: the `.env` file is read at every launch, so edits
  apply on the next start and its values (often secrets) are never copied into plugin storage or
  shown in the editor; credential-looking values are masked in console output. The editor for
  these entries is read-only for command/args/cwd/envFile and offers optional environment
  overrides (secret-aware, stored separately, applied over the JSON variables and `.env`).
- **Security note**: legacy snapshots imported by v0.2.x (copied `env` values and `source`
  markers) are dropped on load and the configuration store is rewritten without them.
- **AI suggestions** (optional, off until configured): an OpenAI-compatible Chat Completions
  endpoint (Ollama, LM Studio, OpenRouter, OpenAI, ...) proposes launch configurations from a
  bounded workspace context (file listing + `package.json`, `pyproject.toml`, `Cargo.toml`,
  `go.mod`, `docker-compose.yml`, `Makefile`, README head, `.vscode` files and existing config
  names). The API key lives in the encrypted secrets store or in the configured environment
  variable; environment values and secrets are never sent. Suggestions are validated with the
  same rules as the editor and added only when selected; nothing runs automatically.

## How it maps to Orca

- Execution profile `trusted-worker` (`main: src/worker.ts`): Orca has no host API to execute
  processes, so the plugin's resident worker (kept alive by its status bar item) spawns them with
  Node's `child_process`.
- Panel `ui: "html"` (`panel/index.html`): isolated frame using Orca's `--orca-*` theme variables
  and the plugin bridge (`orca.plugin.request` / `orca.plugin.on`). The panel never spawns or
  kills anything itself.
- Workers: configuration manager, process manager, output stream handler, console manager,
  persistence layer, multi-workspace VS Code discovery (`workspace-configs.ts`), JSONC mapping
  (`vscode.ts`), project context collector (`context.ts`) and AI client (`ai.ts`) are separate
  modules under `src/`.
- Settings (Settings › Plugins): console buffer limits, stop grace, confirmations, notifications,
  persisted console tail, and AI provider (`aiBaseUrl`, `aiModel`, `aiApiKeyEnv`).

## Development

```
orca plugin types .
orca plugin test .
orca plugin validate .
orca plugin dev watch . --check --shot ./.orca/shots
```

Requires Orca `>=1.4.291` and the `workspace:read` capability (focused workspace resolution),
plus the `workspace.changed` event contribution to follow workspace switches.
