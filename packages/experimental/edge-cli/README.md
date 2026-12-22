---
description: "Interactive CLI presentation layer for @deepseek-ai/dsh-edge-hub with egress control, slash commands, and live event display."
kind: "reference"
---

# @deepseek-ai/dsh-edge-cli

## Summary

`@deepseek-ai/dsh-edge-cli` is a thin, replaceable CLI presentation plugin over `ctx.edgeHub` and `ctx.agents`. It provides a multi-turn terminal loop supporting slash commands (`/net`, `/edge`, `/mock`, `/help`, `/quit`), real-time display of `edge-hub/inbound-event` and `edge-hub/node-changed`, and streaming LLM turns. Because all routing and event state lives in `ctx.edgeHub`, richer UI surfaces (such as Web `:3001` or desktop panels) can be added later without modifying the hub or adapters.

## Model Experience

None, as this package is a CLI presentation layer that forwards user prompts to `ctx.agents` without adding system-prompt sections or tool schemas of its own.

#### KV Cache effect

Does not invalidate any model request prefix.

## Known Limitations and Deferred Work

- **Plain readline terminal UI** — Phase 2 uses Node `readline/promises` without rich TUI layout or interactive confirmation popups; Web `:3001` and richer UI surfaces are deferred to Phase 3.
