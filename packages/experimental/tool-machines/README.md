---
description: "Let an Agent on a hub work on the user's machines, and keep its commands going while a machine or the hub is away."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-machines

## Summary

Install this bundle on an always-on hub to let its Agent read, change and run things on the user's machines. Each machine runs the [tool executor](../tool-executor/README.md). The bundle adds one Agent preset, `machines`, to the Web surface and makes it the default. The model keeps the usual tool names and names a machine in each call. A command for an offline machine waits and then runs once; a command that is running survives a lost connection, a closed Session and a hub restart.

## Use this package

Create `$DSH_HOME/machines.json` on the hub, then add `@deepseek-ai/dsh-tool-machines` after `@deepseek-ai/dsh-web-app` in the profile's `dsh.profile.bundles`:

```json
{
  "machines": [
    { "name": "mac", "url": "https://mac.example.com:3920", "tokenFile": "/home/me/.dsh/tokens/mac", "description": "laptop with the source code" }
  ]
}
```

The bundle switches off DSH's own desktop control, so the hub never starts a native desktop helper.

`tokenFile` holds a copy of the token the machine's executor created. `caFile` names the PEM certificate of a private authority. The machine list is read at startup; the token and certificate are read for every call. **The token grants full control of the machine.**

| Tool | Behavior |
|---|---|
| `read`, `write`, `edit`, `glob`, `grep` | Act on the named machine. An existing file can be changed only after the Agent read it, and only if it did not change since |
| `read_image` | Shows an image of the named machine to the model, optionally cropped or compressed there. Refused before any transfer when the model does not accept images |
| `bash` | Returns the result of a short command; a longer one continues as a background job and wakes the Agent when it ends |
| `pwsh` | The same for a Windows machine; a command sent to a machine with the other shell is refused and runs nothing |
| `machine_input` | Types text and keys into a program started by `bash` or `pwsh` with `tty: true` and returns its screen once it stops changing; with neither, only looks |
| `machine_list` | Shows which machines are online now |
| `machine_wait` | Wakes the Agent when a machine is online |

### Programs that ask questions

`bash` or `pwsh` with `tty: true` returns the first screen and a job id for `machine_input`. When the reply to an input is lost, the hub sends the same input again under the same id, and the machine types it once.

When a program asks for a password, the model asks the user and types the answer. The user cannot type it on the machine, because the program runs in a background terminal without a window. **A password told to the model stays in the conversation and is sent to the model provider.** Neither the hub's work records nor the machine store what is typed.

### Checks

The hub asks a machine about each running command, first every second and then up to every 30 seconds. After 3 unanswered checks in a row the machine counts as offline, the Agent is told once, and checks continue every minute without end. The Agent is also told when a command prints nothing for 10 minutes. The job's progress line shows the latest check, and `$DSH_HOME/machines/<id>.checks.jsonl` keeps the time and result of every one for 30 days. All of these are `Config` fields.

## Understand the implementation

A command is written to `$DSH_HOME/machines/<id>.json` before it is sent. The same id is the executor's job id, so sending it again cannot run it twice. The record is removed when the command ends. When a Session opens, its remaining records become background jobs again under new ids, and the Agent receives the mapping. At its start the hub opens every Session that has such records, so the work continues without a browser.

[Session auto-resume](../session-auto-resume/README.md), which this bundle switches on, continues Turns that the restart interrupted.

Closing a Session or the hub cancels its background jobs. That is not a request to stop the command, so only a settlement caused by a kill is sent to the machine, and it is retried until the machine confirms it.

## Model Experience

### Machine guidance and tools

#### What the model sees

One system prompt section lists the registered machines and asks the model to choose one itself. The section also explains programs that ask questions and how to handle passwords. The tools above replace the local file and shell tools, each with a required `machine` parameter; `machine_input` names a job instead.

#### Token effect

Fixed cost per request, growing by one short line per machine.

#### KV Cache effect

Prefix-stable while the hub runs; the list is read only at startup.

### Machine notices

#### What the model sees

Messages with source `tool-machines` report a machine going offline or coming back, a command that prints nothing for a long time, and the new job ids of a reopened Session.

#### Token effect

One or two sentences per event; ordinary checks add nothing.

#### KV Cache effect

Append-only.

## Known Limitations and Deferred Work

- The web interface cannot type into a program directly, so a password given in the conversation is part of it.
- The hub's attachment store shrinks images above about 4 million pixels or 4 MB and refuses files above 50 MB. The model is told when it sees a smaller version and can crop the original.
- When the hub stopped within a minute of its start, the next start does not open Sessions by itself, so that a hub that keeps crashing does not keep calling the model. Interrupted Turns then wait in the recovery card, and unfinished commands wait until their Session is opened; the machines keep the results.
- Commands a subagent started are picked up only when that subagent runs again.
- The file versions an Agent has seen are forgotten when its Session closes; it has to read a file again before changing it.
- A result that arrived immediately before a hub crash may be missing from the Session; the machine still has it.
- Changes to the machine list need a hub restart.
