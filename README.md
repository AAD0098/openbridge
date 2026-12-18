<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/d-kavinraja/openbridge/main/assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/d-kavinraja/openbridge/main/assets/logo-light.svg">
  <img src="https://raw.githubusercontent.com/d-kavinraja/openbridge/main/assets/logo-dark.svg" alt="openbridge — Zero-Config Multi-Provider Gateway for Claude Code" width="560">
</picture>

**Your OpenCode models. Inside Claude Code.**

Zero config. Zero runtime dependencies. Zero keys to paste.

[![Release](https://img.shields.io/github/v/release/d-kavinraja/openbridge?color=0066ff&label=release)](https://github.com/d-kavinraja/openbridge/releases)
[![CI](https://github.com/d-kavinraja/openbridge/actions/workflows/ci.yml/badge.svg)](https://github.com/d-kavinraja/openbridge/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%E2%89%A520-0f172a?logo=node.js&logoColor=0066ff)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-0066ff.svg)](LICENSE)
[![Runtime dependencies](https://img.shields.io/badge/runtime%20deps-0-d97757.svg)](#design-constraints)

[Website](https://d-kavinraja.github.io/openbridge/) · [Installation](docs/installation.md) · [Architecture](docs/architecture.md) · [Troubleshooting](docs/troubleshooting.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

</div>

---

OpenBridge starts a small local proxy, points Claude Code at it, and tears it down
when Claude Code exits. Every provider you already connected in **OpenCode** —
including the free OpenCode Zen tier — shows up in `/model`, and each session
remembers its own pick.

There is no account, no key to paste, no second config file, and no daemon left
behind. It reads the setup you already have.

<br>

<div align="center">
  <img src="assets\demo.gif" alt="OpenBridge white-theme launch demo: installing openbridge globally, discovering connected OpenCode providers with openbridge --list, launching Claude Code, switching models live with /model, and streaming a routed reply through the local zero-config gateway" width="860">
</div>

<p align="center">
  <a href="assets/openbridge-launch-demo.mp4"><b>▶ Watch the narrated 1080p launch demo (MP4, 18s)</b></a>
</p>

<br>

## Quick start

Requires **Node.js 20+**, an OpenCode CLI that is signed in, and the Claude Code CLI.

```bash
# 1. one-time: connect at least one provider
opencode auth login

# 2. run Claude Code through OpenBridge — no installation needed
npx github:d-kavinraja/openbridge claude
```

OpenBridge is distributed via GitHub only — it is not published to the npm
registry, so always use the `github:` spec above instead of a bare
`openbridge` package name.

Then type `/model` inside Claude Code to switch providers mid-conversation.

### Install lifecycle: check, update, uninstall

The full guide — including the local-clone workflow — lives in
[docs/installation.md](docs/installation.md). The short version:

**Try without installing (`npx`)**

```bash
npx github:d-kavinraja/openbridge claude      # run the latest GitHub version, nothing installed
npx github:d-kavinraja/openbridge --list      # list providers/models without installing
npx github:d-kavinraja/openbridge --version   # check the version npx would run
```

**Install globally (`npm`, from GitHub)**

```bash
npm install -g github:d-kavinraja/openbridge  # install
openbridge claude                             # start bridged Claude Code from anywhere
openbridge --version                          # check the CLI version you run
npm list -g openbridge                        # check the globally installed package
npm install -g github:d-kavinraja/openbridge  # update (reinstalls the latest GitHub version)
npm uninstall -g openbridge                   # uninstall cleanly
```

**Run from a local clone (source setup)**

```bash
git clone https://github.com/d-kavinraja/openbridge.git
cd openbridge
npm install
npm link --force                  # puts `openbridge` on your PATH
openbridge --version              # verify the source install
openbridge --list
openbridge claude
```

Update the clone with `git pull origin main && npm install && npm link --force`;
remove it with `npm unlink -g openbridge` and deleting the folder.
`npm link --force` may need `sudo` on macOS/Linux and an elevated shell on
Windows. To also clear saved per-session model history, delete
`~/.cache/openbridge` (respects `XDG_CACHE_HOME`; on Windows,
`%USERPROFILE%\.cache\openbridge`).

### Prerequisites

| Requirement | Check | Install |
| --- | --- | --- |
| Node.js 20+ | `node --version` | [nodejs.org](https://nodejs.org) or `winget install OpenJS.NodeJS` |
| OpenCode CLI, signed in | `opencode --version` | `npm i -g opencode-ai`, then `opencode auth login` |
| Claude Code CLI | `claude --version` | `npm i -g @anthropic-ai/claude-code` |

At least one provider must be connected in OpenCode (`opencode auth login`), or
through a provider env var such as `OPENROUTER_API_KEY`.

## What it gives you

| Capability | What it means |
| --- | --- |
| **Zero-config start** | Reads your local `auth.json`, `opencode.json[c]` and model catalog. Nothing to paste. |
| **Live `/model` switching** | The full chat-capable catalog is served to Claude Code, with free models badged `[free]`. |
| **Per-session memory** | A fresh session starts on your default; resuming a bridged session restores its own last pick. |
| **Silent failover** | A 401/403 marks that provider invalid for the process, reroutes, and heals the session pin. |
| **Truncation recovery** | A foreground stream that dies mid-answer retries through a local `opencode serve` session. |
| **Local by construction** | Binds `127.0.0.1` on an OS-assigned port and lives only as long as the child process. |

## Usage

```bash
openbridge claude                    # start Claude Code on your default model
openbridge claude -p "explain this repo"
openbridge claude --resume           # resume a bridged session and restore its model
openbridge claude -r <session-id>    # resume a specific session
```

Everything after `claude` is forwarded to the real binary untouched, so `-p`,
`--continue`, `--output-format json` and friends behave normally.

Pick a starting model or provider:

```bash
openbridge -m opencode/big-pickle claude        # explicit model
openbridge --provider nvidia claude             # start on another connected provider
openbridge --provider openrouter --list         # inspect that provider's models
```

### Switching models

Inside a running session, type `/model`. OpenBridge serves the whole
chat-capable catalog — not three tier slots — using ids like:

```
claude-code/opencode/big-pickle
claude-code/nvidia/meta/llama-3.3-70b-instruct
claude-code/opencode-go/glm-5.3
```

Requests are routed per model, so you can hop from OpenCode to NVIDIA to
OpenRouter mid-conversation without restarting.

### Per-session model memory

- A **fresh** session always starts on the configured default (`opencode.json[c]`
  `"model"`, otherwise the best model of the highest-priority connected
  provider). Earlier picks never change that default.
- Your `/model` choice is saved per Claude Code session in
  `~/.cache/openbridge/state.json` (honours `XDG_CACHE_HOME`), and resuming that
  session restores it — even if other sessions chose different models since.
  Only the 100 most recent sessions are kept.
- Resume from your terminal (`openbridge claude --resume`). Claude Code's
  in-session `/resume` uses a background daemon that cannot reach the local
  proxy, so it will not restore the model.

## CLI

Flags go **before** `claude` (or its alias `--claude`); anything after belongs to
Claude Code.

| Flag | Meaning |
| --- | --- |
| `-m, --model <id>` | Model to start with (`opencode/big-pickle`, `claude-code/…`, or a bare id) |
| `-p, --provider <name>` | Provider for the initial default, or the only provider shown with `--list` (for example, `openrouter`, `google`, or `nvidia`) |
| `--haiku-model <id>` | Model for Claude Code's lightweight/background calls |
| `--list` | List chat-capable models, then exit |
| `--refresh` | Refresh the catalog through `opencode models --refresh` |
| `--verbose` | Log routing and translation to stderr (never stdout) |
| `-h, --help` | Help |
| `-v, --version` | Version |

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/architecture.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg">
    <img src="assets/architecture.svg" alt="OpenBridge architecture — the Claude Code CLI sends Anthropic /v1/messages to the local OpenBridge gateway on 127.0.0.1, which translates, routes and streams to OpenCode auth and catalog, connected providers, and the keyless free lane with an opencode serve fallback" width="100%">
  </picture>
</p>

<p align="center">
  <img src="assets/architecture-flow.gif" alt="Animated OpenBridge request path — a request leaves the Claude Code CLI, enters the local proxy, moves through catalog sync, translation, routing and SSE streaming, and lands on OpenCode auth, a connected provider, or the free lane fallback" width="860">
</p>

The traffic is one loop: Claude Code believes it is talking to Anthropic, the
gateway speaks OpenAI to each provider, and every layer in between stays on
your machine.

<details>
<summary>View as Mermaid diagram</summary>

```mermaid
flowchart LR
  CC["Claude Code CLI<br/>Anthropic /v1/messages"] -->|request| GW["OpenBridge gateway<br/>127.0.0.1:ephemeral port"]
  GW -.->|SSE stream| CC
  GW -->|route| AUTH["OpenCode auth &amp; catalog<br/>auth.json · opencode models"]
  GW -->|route| PROV["Connected providers<br/>OpenRouter · Google · NVIDIA"]
  GW -->|route| FREE["OpenCode free lane<br/>keyless → opencode serve"]
  AUTH -.->|stream| GW
  PROV -.->|stream| GW
  FREE -.->|fallback| GW
```

</details>

1. Detects your OpenCode installation, credentials and connected providers.
2. Asks `opencode models` for the live catalog, so disabled or expired models
   disappear and new ones appear immediately.
3. Starts a local proxy on `127.0.0.1:<random port>` that translates Claude
   Code's Anthropic traffic to each provider's wire protocol.
4. Launches `claude` with `ANTHROPIC_BASE_URL` pointing at that proxy, then
   cleans everything up on exit.

The foreground request streams live. Background and alias calls are buffered, so
a provider hiccup can never inject a partial sentence into the TUI. Free
OpenCode models first try the keyless public lane, then fall back to a local
`opencode serve` session with the same model. Streamed tool arguments are
buffered and repaired before Claude Code's tool loop sees them.

More detail, including the session state machine and truncation recovery:
[docs/architecture.md](docs/architecture.md).

## Environment variables

| Variable | Purpose |
| --- | --- |
| `OPENBRIDGE_MODEL` / `OPENBRIDGE_HAIKU_MODEL` | Model overrides (CLI flags win) |
| `OPENBRIDGE_FREE_LANE=0` | Disable the keyless free lane + `opencode serve` bridge |
| `OPENBRIDGE_SYNC_TIMEOUT_MS` | Per-provider `/models` timeout in ms (default 2000) |
| `OPENBRIDGE_TRANSLATION=always-openai` | Force OpenAI translation for Claude-family ids |
| `OPENCODE_ZEN_API_KEY` / `OPENCODE_API_KEY` | Credential override for the Zen gateway |
| `OPENCODE_GO_BASE_URL` | OpenCode Go gateway override; applies to both discovery and chat routing, and wins over the models cache and `OPENBRIDGE_UPSTREAM_URL` for `opencode-go` |
| `OPENCODE_AUTH_JSON` | Alternate `auth.json` path |
| `OPENBRIDGE_NO_UI=1`, `NO_COLOR` | Disable the animated preflight / ANSI colors |
| `CLAUDE_PATH` | Explicit path to the `claude` executable |

## Design constraints

OpenBridge is deliberately small:

- **No runtime dependencies.** Node built-ins only.
- **No telemetry.** No analytics, no phone-home, no credential upload.
- **No global mutation.** Your `claude` config and OpenCode auth files are never
  rewritten; the child gets an isolated settings file.
- **No shell interpolation.** Model ids, paths and prompts are passed as argv,
  never through `shell: true` with an args array.

## Troubleshooting

- **"No connected providers"** — run `opencode auth login`, then
  `openbridge --list` to confirm.
- **401 / 403 from a provider** — its key expired. Refresh it with
  `opencode auth login`, or run on another provider:
  `openbridge --provider <name> claude`. A background failure fails over
  silently instead of corrupting the Claude Code screen.
- **`/model` list is empty** — the session must be launched *through*
  OpenBridge. If `ANTHROPIC_BASE_URL` was set by hand, the local proxy is not
  there to serve the catalog.
- **"Claude Code CLI not found"** — install it
  (`npm i -g @anthropic-ai/claude-code`) or set `CLAUDE_PATH`.
- **Resume doesn't restore my model** — use `openbridge claude --resume` from
  your terminal, not Claude Code's in-session `/resume`.

The full guide, including Windows shims, free-model behaviour and ANSI issues:
[docs/troubleshooting.md](docs/troubleshooting.md).

## Development

```bash
npm run lint:syntax       # node --check on every shipped file
npm test                  # node:test suite, no network or credentials
npm run pack:check        # exactly what the release tarball contains
```

```
bin/cli.js          CLI surface, preflight, proxy startup, child launch
src/opencode.js     discovery, catalog, credentials, session state
src/proxy.js        HTTP server, Anthropic ⇄ OpenAI translation, SSE, routing
src/runner.js       claude discovery, env/settings, signal forwarding
src/spawn.js        safe cross-platform spawning
src/ui.js           banner, preflight, color/TTY degradation
test/proxy.test.js  dependency-free node:test suite
docs/               architecture and troubleshooting
website/            GitHub Pages site
```

Only `bin/`, `src/`, `README.md` and `LICENSE` ship in the tarball attached
to GitHub Releases — the package is not published to the npm registry. See
[CONTRIBUTING.md](CONTRIBUTING.md) before opening a PR.

## Contributors

Thanks to everyone who has contributed to **OpenBridge**!

<a href="https://github.com/d-kavinraja/openbridge/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=d-kavinraja/openbridge&max=24" alt="OpenBridge contributors">
</a>

## License

MIT — see [LICENSE](LICENSE).

<div align="center">
<sub>Independent open-source project. Not affiliated with Anthropic or OpenCode.</sub>
</div>
