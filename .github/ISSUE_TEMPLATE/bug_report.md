---
name: Bug report
about: Report a reproducible problem with OpenBridge
title: "[bug] "
labels: bug
assignees: ""
---

## What happened?

A clear description of the bug.

## Steps to reproduce

1. Run `...`
2. Inside Claude Code, `...`
3. Observe `...`

## Expected behavior

What you expected to happen.

## Actual behavior

What actually happened. Include the exact error text.

## Environment

| Field | Value |
| --- | --- |
| OpenBridge version (`openbridge --version`) | |
| Node.js (`node --version`) | |
| OS / shell | |
| OpenCode (`opencode --version`) | |
| Claude Code (`claude --version`) | |
| Provider / model | |

## Diagnostics

```text
# openbridge --list
# openbridge --verbose claude   (stderr lines around the failure)
```

## Additional context

Screenshots, terminal recordings, or related issues.

> **Redact secrets.** Never paste API keys, tokens, `auth.json` contents, email
> addresses, or full home-directory paths. Security issues should go to
> <https://github.com/d-kavinraja/openbridge/security/advisories/new>, not here.
