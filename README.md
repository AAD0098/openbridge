# openbridge

Connect the models you already have in **OpenCode** — including every provider
connected in `auth.json` and the free OpenCode Zen tier — to **Claude Code**.
Switch models live with `/model`, and every session remembers its own pick.

OpenBridge starts an ephemeral local translation proxy, points `claude` at it,
and tears it down when Claude Code exits. Your normal `claude` runs are never
touched, and there are no API keys to paste: it reads your local OpenCode setup.

## Prerequisites

| Requirement | Check | Install |
| --- | --- | --- |
| Node.js 20+ | `node --version` | [nodejs.org](https://nodejs.org) or `winget install OpenJS.NodeJS` |
| OpenCode CLI, signed in | `opencode --version` | `npm i -g opencode-ai`, then `opencode auth login` |
| Claude Code CLI | `claude --version` | `npm i -g @anthropic-ai/claude-code` |

At least one provider must be connected in OpenCode (`opencode auth login`) or
through a provider env var such as `OPENROUTER_API_KEY`.

## Setup after cloning

```bash
git clone https://github.com/d-kavinraja/openbridge.git
cd openbridge
npm install
npm link          # puts the `openbridge` command on your PATH
```

Verify the install:

```bash
openbridge --version
openbridge --list          # providers + models OpenBridge can see
openbridge --help
```

`npm link` may need `sudo` on macOS/Linux. Prefer no install at all?
`npx openbridge claude` runs straight from npm.

## Usage

```bash
openbridge claude                    # start Claude Code on your default model
openbridge claude -p "explain this repo"
openbridge claude --resume           # resume a bridged session and restore its model
openbridge claude -r <session-id>    # resume a specific session
```

Everything after `claude` is forwarded to the real `claude` binary untouched, so
`-p`, `--continue`, `--output-format json` and friends behave normally.

Pick a starting model or provider:

```bash
openbridge -m opencode/big-pickle claude        # explicit model
openbridge --provider nvidia claude            # start on another connected provider
openbridge --provider openrouter --list        # inspect that provider's models
```

### Switching models with `/model`

Inside a running session, type `/model`. OpenBridge serves your whole
chat-capable catalog (free models badged `[free]`), not just three tier slots,
using ids like:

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

## Flags

| Flag | Meaning |
| --- | --- |
| `-m, --model <id>` | Model to start with (`opencode/big-pickle`, `claude-code/…`, or a bare id) |
| `-p, --provider <name>` | Provider for the initial default (e.g. `openrouter`, `google`, `nvidia`, `anthropic`) |
| `--haiku-model <id>` | Model for Claude Code's lightweight/background calls |
| `--list` | List chat-capable models, then exit |
| `--verbose` | Log routing and translation to stderr (never stdout) |
| `-h, --help` | Help |
| `-v, --version` | Version |

Flags go **before** `claude` (or its alias `--claude`); anything after is
Claude Code's own.

## How it works

1. Detects your OpenCode installation, credentials and connected providers.
2. Asks `opencode models` for the live catalog (so disabled/expired models
   disappear and new ones appear immediately).
3. Starts a local proxy on `127.0.0.1:<random port>` that translates Claude
   Code's Anthropic `/v1/messages` traffic to each provider's wire protocol.
4. Launches `claude` with `ANTHROPIC_BASE_URL` pointing at that proxy, then
   cleans everything up on exit.

Free OpenCode models first try the keyless public lane, then fall back to a
local `opencode serve` session with the same model. Streamed tool arguments are
buffered and repaired so Claude Code's tool loop never sees malformed JSON.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `OPENBRIDGE_MODEL` / `OPENBRIDGE_HAIKU_MODEL` | Model overrides (CLI flags win) |
| `OPENBRIDGE_FREE_LANE=0` | Disable the keyless free lane + `opencode serve` bridge |
| `OPENBRIDGE_SYNC_TIMEOUT_MS` | Per-provider `/models` timeout in ms (default 2000) |
| `OPENBRIDGE_TRANSLATION=always-openai` | Force OpenAI translation for Claude-family ids |
| `OPENCODE_ZEN_API_KEY` / `OPENCODE_API_KEY` | Credential override for the Zen gateway |
| `OPENCODE_AUTH_JSON` | Alternate `auth.json` path |
| `OPENBRIDGE_NO_UI=1`, `NO_COLOR` | Disable the animated preflight / ANSI colors |
| `CLAUDE_PATH` | Explicit path to the `claude` executable |

## Troubleshooting

- **"No connected providers"** — run `opencode auth login`, then
  `openbridge --list` to confirm.
- **401 / 403 from a provider** — its key expired. Refresh it with
  `opencode auth login`, or run on another provider:
  `openbridge --provider <name> claude`. A background failure fails over
  silently instead of corrupting the Claude Code screen.
- **`/model` list is empty** — your session must be launched *through*
  OpenBridge (check `ANTHROPIC_BASE_URL` is set by OpenBridge, not by hand).
- **"Claude Code CLI not found"** — install it
  (`npm i -g @anthropic-ai/claude-code`) or set `CLAUDE_PATH`.

## Development

```bash
npm test                  # node:test suite (no external services)
node bin/cli.js --list
node bin/cli.js --verbose claude
```

Layout: `bin/cli.js` (CLI + preflight), `src/opencode.js` (discovery, catalog,
credentials, session state), `src/proxy.js` (Anthropic ⇄ OpenAI translation,
routing, SSE), `src/runner.js` (claude launch/env), `src/ui.js` (banner +
summary), `test/proxy.test.js`.

## License

MIT — see [LICENSE](LICENSE).
