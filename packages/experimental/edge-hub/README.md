---
description: "Single-hub layered node registry, greedy network/message routing, and inbound event aggregation for Win/Mac/Linux."
kind: "reference"
---

# @deepseek-ai/dsh-edge-hub

## Summary

`@deepseek-ai/dsh-edge-hub` provides the `ctx.edgeHub` service for a single-hub, multi-machine topology covering `mac`, `win`, and `linux` nodes. In single-machine CLI mode it registers the local host automatically via `registerLocalNode`, while exposing clean capability seams (`EdgeHubService`, `EdgeNodeTransport`, `edge-hub/node-changed`, `edge-hub/inbound-event`) so remote node providers and richer UI presentation layers (Web `:3001`, desktop panels) can be attached later without modifying routing or core orchestration.

## Configuration

| Field | Default | Description |
|---|---|---|
| `heartbeatTimeoutMs` | `30000` | Heartbeat age limit (ms) before a remote node is marked offline. |
| `requireConfirmationAtOrAbove` | `'medium'` | Lowest channel risk tier (`low` / `medium` / `high`) that marks a message route as requiring confirmation. |
| `maxRecentEvents` | `100` | Maximum recent cross-node inbound events kept in memory. |
| `registerLocalNode` | `true` | Automatically register the current machine as the `local` node. |
| `localNodeName` | OS hostname | Optional override for the local node display name. |

## Model Experience

### Edge discovery and greedy routing tools

#### What the model sees

When mounted alongside `ctx.tools`, this plugin registers `edge_list_nodes`, `edge_select_network_route`, and `edge_select_message_route` so the model can inspect available Win/Mac/Linux nodes and select optimal network or messaging routes.

#### Token effect

Fixed tool-schema token cost for the three registered tools while the plugin is mounted.

#### KV Cache effect

Prefix-stable across turns while the plugin stays mounted; mounting or unmounting the plugin changes the tool-schema prefix.

## Known Limitations and Deferred Work

- **In-memory node and event store** — Phase 1 retains node registrations, contact routes, and recent inbound events in memory; durable persistence and remote WebSocket/SSH node providers are deferred to Phase 2.
- **Route selection only** — Phase 1 selects the optimal node and channel and reports `requiresConfirmation`; actual outbound network proxying and IM/email dispatch adapters are deferred to Phase 2.
