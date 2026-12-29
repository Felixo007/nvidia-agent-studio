# NVIDIA Agent Studio

An independent Windows desktop client for NVIDIA API Catalog models. Give a task a working directory, a goal and completion criteria. The app persists progress locally, records tool results and lets you pause work or approve proposed commands.

## Run from source

Use Windows 11, Node.js 22 or newer and pnpm 11. The first launch downloads Electron. No prebuilt installer is required.

```powershell
pnpm install --frozen-lockfile
pnpm test
pnpm start
```

The German interface opens without credentials. For live inference, add your own authorized API key under **API-Keys** and select a model under **Einstellungen**. The client sends prompts, task context and tool results to the configured endpoint. Requests may incur charges. Use **Beenden** in the tray to quit completely.

## Running tasks safely

Start with files only and an empty disposable workspace. Review each command before approval. An approved command runs with your Windows account permissions. The unattended mode can execute code outside the task folder, even with its program allowlist. Use an isolated development environment for untrusted code. Keep credentials and confidential files away from tasks.

Electron safeStorage protects persisted keys using the current Windows profile. Never commit a profile or local state file. Use only credentials you own or are authorized to use, and respect provider limits.

## Verification

`pnpm exec electron . --smoke-test` starts an isolated temporary profile, checks the renderer, writes a local screenshot in the temporary directory and exits. Unit tests cover task persistence, model action parsing, the runtime and workspace boundaries. Network calls are simulated in tests. `pnpm run dist` is the optional Windows packaging task.
