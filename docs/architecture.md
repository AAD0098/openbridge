# Architecture

OpenBridge is a zero-dependency Node.js CLI that lets **Claude Code** talk to any
model you already configured in **OpenCode**. It does not reimplement a model
provider: it starts a short-lived local translation proxy, launches the real
`claude` binary against that proxy, and shuts everything down when Claude Code
exits.

```
┌──────────────┐   Anthropic /v1/messages   ┌──────────────────┐   OpenAI chat   ┌────────────────────┐
│ Claude Code  │ ─────────────────────────► │ OpenBridge proxy │ ──────────────► │ OpenCode providers │
│  (child)     │ ◄───────────────────────── │  127.0.0.1:PORT  │ ◄────────────── │ Zen / auth.json    │
└──────────────┘        Anthropic SSE       └──────────────────┘   OpenAI SSE    └────────────────────┘
        ▲                                             ▲
        │ env: ANTHROPIC_BASE_URL, models, token      │ reads auth.json, models cache,
        └─────────────────────────────────────────────┘ opencode.json, `opencode models`
```

## Process model

One `openbridge claude` invocation owns four things:

1. **The CLI process** (`bin/cli.js`) — parses OpenBridge flags, runs preflight,
   resolves the default model, starts the proxy, spawns `claude`, and forwards
   signals.
2. **The local proxy** (in-process HTTP server from `src/proxy.js`) — bound to
   `127.0.0.1` on an OS-assigned port. It only exists while the child runs.
3. **The Claude Code child** — spawned with an isolated environment and settings
   file so your normal `claude` sessions are untouched.
4. **Optional `opencode serve` child** — started lazily when the keyless free
   lane cannot answer (or when a provider needs OpenCode's own session runtime).

Nothing is installed globally by a normal run, no daemon survives the session,
and no API keys are copied or rewritten.

## Components

| File | Responsibility |
| --- | --- |
| `bin/cli.js` | Flag parsing, preflight UI, provider/catalog discovery, proxy startup, child launch, signal forwarding, `--list` and `--version`. |
| `src/opencode.js` | Finds OpenCode, reads `auth.json` / `opencode.json[c]`, runs `opencode models`, builds the chat-model catalog, resolves the default + haiku routes, owns `state.json`, and implements the `opencode serve` bridge. |
| `src/proxy.js` | HTTP server, model catalog endpoint, Anthropic ⇄ OpenAI request/response translation, SSE streaming, tool-call repair, routing, failover and session model pins. |
| `src/runner.js` | Finds the `claude` executable, builds the scoped child environment, writes the isolated settings file, forwards signals, guarantees proxy shutdown. |
| `src/spawn.js` | Cross-platform `spawn` helpers. Avoids `shell: true` with an args array (Node DEP0190 / command-injection hazard) and handles Windows `.cmd` shims through an explicit `cmd.exe /d /s /c` invocation. |
| `src/ui.js` | Animated preflight, banner, provider pills, summary panel, color-depth detection, `-p`/non-TTY degradation. |
| `src/version.js` | Reads the package version once, for the CLI and UI. |

## Startup sequence

1. **Parse flags.** OpenBridge flags must appear before the `claude` subcommand;
   everything after `claude` is forwarded to Claude Code untouched. `--claude`
   is an exact alias.
2. **Discovery.** Locate the OpenCode binary, `auth.json`, `opencode.json[c]`,
   the models cache, and the `claude` executable. Provider env vars (for
   example `OPENROUTER_API_KEY`) count as connected credentials.
3. **Catalog.** Run `opencode models` in the user's working directory so project
   config and `.env` files apply. Provider `/models` endpoints only enrich names
   and free-tier flags; OpenCode decides which models exist.
4. **Resolve the default route.** Explicit flag → `OPENBRIDGE_MODEL` →
   `opencode.json` `"model"` → best model of the highest-priority connected
   provider. A separate haiku/background route is resolved the same way.
5. **Start the proxy.** Bind `127.0.0.1:0`; expose `/v1/models` and
   `/v1/messages`.
6. **Launch Claude Code.** Pass `ANTHROPIC_BASE_URL`, a local token,
   `ANTHROPIC_DEFAULT_*_MODEL`, and `--settings <isolated file>`. Fresh sessions
   get their initial model from environment variables, not from `--model`, so an
   in-session `/model` pick is not overridden.
7. **Cleanup.** When `claude` exits, close the proxy and any `opencode serve`
   child, restore terminal state, and exit with the child's code.

## Request path

Claude Code speaks the Anthropic Messages API. OpenBridge translates each
request to an OpenAI-compatible chat-completions request:

- **Model reference.** Claude Code only keeps gateway ids that look like
  Anthropic ids, so every model is served as
  `claude-code/<provider>/<model-id>`. `nvidia/nemotron-…` collapses the doubled
  provider segment in the served id; routing still forwards the exact raw
  upstream id.
- **Tools.** Anthropic tool definitions become OpenAI function schemas.
  OpenCode's core tools are merged in where required. Streamed tool arguments
  are buffered and repaired (`repairJson`) before being emitted to Claude Code.
- **Thinking text.** `think` tags in model output are stripped, including when a
  tag is split across stream chunks.
- **Responses.** Non-streaming upstream responses are converted to Anthropic
  JSON; streaming responses are converted to Anthropic SSE. A complete stream
  always ends with `message_stop`, including the final content delta.

### Upstream selection

For each request the proxy decides between:

1. **Provider-native lane** — the provider's OpenAI-compatible endpoint with the
   credential from `auth.json` or an environment variable.
2. **Free OpenCode lane** — the keyless public endpoint used for free Zen
   models, when enabled (`OPENBRIDGE_FREE_LANE=0` disables it).
3. **`opencode serve` lane** — a local OpenCode server session used when the
   free lane rejects the request (401/403/404/503) or when a stream is
   truncated.

`OPENBRIDGE_TRANSLATION=always-openai` forces OpenAI translation even for
Claude-family ids.

## Session model memory

Claude Code sessions are identified from the request metadata (or an explicit
resume id). A `/model` pick is stored in:

```
~/.cache/openbridge/state.json          # honours XDG_CACHE_HOME
```

The file keeps at most the 100 most recent sessions. Fresh sessions always use
the configured default, and `openbridge claude --resume` restores that session's
own model even if other sessions changed models in the meantime.

Resuming must happen from the terminal. Claude Code's in-session `/resume` goes
through its background daemon, which does not inherit the local gateway
environment, so the model cannot be restored that way.

### Pin self-healing

If a stored session pin points at a provider that now returns 401/403 (expired
key, revoked access), the proxy records the provider as invalid for the rest of
the process, fails over to a working route, and rewrites the session entry to the
route that actually served the answer. A poisoned pin therefore heals instead of
breaking every future resume.

## Streaming and truncation recovery

Two failure modes are handled explicitly:

- **Background / alias requests** (`claude-haiku-*` and internal alias traffic)
  are buffered until the upstream stream finishes. Nothing is emitted to the
  client until a complete answer exists, so a dropped stream cannot inject a
  half sentence into Claude Code's screen.
- **Foreground requests** stream text live until the first tool call. Tool
  arguments can arrive in fragments interleaved with other calls. JSON repair
  needs the complete input, so the bridge holds each tool and the text that
  follows it until the stream finishes. It emits blocks in first-seen order,
  assigning an index only when a block opens. On truncation it drops unfinished
  tools, emits the buffered text and retries through `serveChat` at the next
  consecutive index. It surfaces an error if that recovery also fails.

`serveChat` polls an `opencode serve` session until the last assistant message
has `time.completed` and the session is idle. It rejects on timeout rather than
returning a partial message, so callers can distinguish "no answer" from "a
short answer".

## TTY and output discipline

- The animated preflight runs only when stderr is a real TTY, `NO_COLOR` is
  unset, and OpenBridge is not in `claude -p` print mode.
- Once the interactive TUI owns the terminal, the proxy is put in quiet mode so
  no background log line can corrupt the screen.
- `--verbose` writes routing and translation logs to stderr, never stdout.
- `-p`/non-TTY mode prints a one-time authentication hint instead of animation.

## Child-process safety

`src/spawn.js` never passes an args array together with `shell: true`. On
Windows, npm shims (`.cmd`/`.bat`) are resolved and invoked as:

```
cmd.exe /d /s /c "<quoted command>"
```

with `shell: false`, `windowsVerbatimArguments: true`, and MSVCRT-style argument
quoting. This removes the DEP0190 warning, avoids command injection through
model names or user paths, and keeps behavior identical on macOS and Linux.

## Testing

`test/proxy.test.js` is a dependency-free `node:test` suite covering:

- model-id serving and normalization
- routing and provider failover
- free-lane and `opencode serve` fallbacks
- SSE conversion, tool-call repair, think-tag stripping
- per-session model isolation and resume
- truncation recovery and timeout rejection
- poisoned-pin healing

Run it with `npm test`. No network or external service is required: upstream
calls are stubbed.

## Extending

- **New provider:** add its id and env-var names to `PROVIDER_DIRECTORY` in
  `src/opencode.js`, and its priority (if it should be a default candidate) to
  `PROVIDER_PRIORITY`. Discovery already reads `auth.json`, so most providers
  need no proxy changes.
- **New wire format:** add a translator in `src/proxy.js` and select it in the
  request/response path; keep the Anthropic surface stable.
- **New UI:** keep the `src/ui.js` degradation contract (TTY, `NO_COLOR`,
  `OPENBRIDGE_NO_UI`, print mode) so automation never receives ANSI noise.

## Design constraints

- **Zero runtime dependencies.** Only Node built-ins.
- **Local only.** The proxy binds to `127.0.0.1`; credentials never leave the
  machine except in requests to the provider you configured.
- **Small, single-purpose modules.** `src/proxy.js` is intentionally the largest
  file because it is the protocol boundary; new behavior should be added as
  focused helpers with tests.
- **Never regress the Claude Code screen.** Background work is silent; only the
  foreground request may stream.
