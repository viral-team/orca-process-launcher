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
- **VS Code import**: reads `.vscode/launch.json` and `.vscode/tasks.json` (JSONC) from a local
  Orca workspace. Debugger-backed launch configurations are imported as plain processes with the
  debugger bypassed: `node`/`pwa-node`/`node-terminal`, `npm`, `python`/`debugpy`, `go`,
  `coreclr`/`dotnet`, `cppdbg`/`lldb`/`swift`, `rust`/`gdb`, `php`/`phpdbg`, `ruby`/`rdbg`,
  `perl`/`perl5db`, `bash`/`sh`; `process`/`shell`/`npm` tasks with platform overrides. For
  example a `debugpy` configuration with `module: "uvicorn"` runs `python -m uvicorn …`.
  `attach` requests, browser debuggers and unsupported variables are reported, not imported.
  `${workspaceFolder}` is resolved at import; `${env:NAME}` stays in the configuration and is
  resolved at spawn time. `envFile` entries (`launch.json`) become live references: the `.env`
  file is read at every launch, so edits apply on the next start and its values (often secrets)
  are never copied into the plugin storage or shown in the editor; credential-looking keys from
  the file are masked in console output. Explicit configuration variables override `.env`
  values. Re-import shows new / present / changed / conflict entries; imported configurations
  remember their source and are never executed on import.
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
  persistence layer, VS Code importer (`vscode.ts`), project context collector (`context.ts`) and
  AI client (`ai.ts`) are separate modules under `src/`.
- Settings (Settings › Plugins): console buffer limits, stop grace, confirmations, notifications,
  persisted console tail, and AI provider (`aiBaseUrl`, `aiModel`, `aiApiKeyEnv`).

## Development

```
orca plugin types .
orca plugin test .
orca plugin validate .
orca plugin dev watch . --check --shot ./.orca/shots
```

Requires Orca `>=1.4.291` and the `workspace:read` capability (for the local workspace picker).
