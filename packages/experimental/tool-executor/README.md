---
description: "Serve DSH tools to any authenticated caller, without an Agent or a model."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-executor

## Summary

Run this package on a machine to let any authenticated caller use its DSH tools over HTTP: a hub, another AI, a program or a command line. It holds no Agent, model or task state, and the same input is handled the same way for every caller. Commands survive a lost connection and an executor restart, and file changes are refused when the file changed after the caller read it. It runs on macOS, Linux and Windows.

## Use this package

The package is a complete bundle. Create `$DSH_HOME/profiles/executor/package.json` with `{"private":true,"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-tool-executor"]}}}`, make the package resolvable from that directory, then run `dsh --profile executor`. The first start writes a random token to `$DSH_HOME/executor/token`.

```sh
curl -H "Authorization: Bearer $(cat ~/.dsh/executor/token)" http://127.0.0.1:3920/v1/tools
curl -H "Authorization: Bearer $(cat ~/.dsh/executor/token)" http://127.0.0.1:3920/v1/call \
  -d '{"tool":"bash","input":{"command":"make test","workdir":"/src/app","id":"build-42"}}'
```

`GET /v1/tools` returns every tool with its JSON Schema and a `guide` that explains how they work together. AI software that supports MCP connects to `/mcp` (streamable HTTP) with the same token and gets the same tools and guide:

```json
{ "mcpServers": { "mac": { "type": "http", "url": "http://127.0.0.1:3920/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
```

| Tool | Behavior |
|---|---|
| `read`, `glob`, `grep` | DSH tools with absolute paths; `read` also returns the file's `version` |
| `write`, `edit` | DSH tools; changing an existing file requires the `version` that was read, and creating a file requires that none exists |
| `read_image` | Returns an image file as base64 in `image.data`, byte for byte unless `crop` or `compress` is given |
| `bash` | Starts a background job and returns its id; repeating an `id` returns the same job without running it again. `tty: true` runs it in a terminal that accepts input |
| `pwsh` | Replaces `bash` on Windows, with the same fields; calling the wrong one runs nothing |
| `job_output` | Returns job state and output from a byte `offset`; the same offset can be read again. `screen: true` returns what a terminal shows now |
| `job_input` | Types `text`, then presses `keys`, in a job started with `tty: true`; repeating an `input_id` does not type again |
| `job_list`, `job_kill` | List jobs; stop a job and its child processes |

`read_image` accepts PNG, JPEG, WebP and GIF. `max_bytes` limits the returned image, not the file: 10 MB by default, `0` for no limit; a larger one is refused with `RESULT_TOO_LARGE`. `crop` uses pixels of the original image and stays lossless. `compress` takes `max_side`, `quality` and `format`. Either one keeps only the first frame of an animation.

```json
{ "tool": "read_image", "input": { "file_path": "/src/shot.png", "crop": { "x": 0, "y": 0, "width": 800, "height": 600 }, "compress": { "max_side": 400 } } }
```

`bash`, `pwsh`, `job_input` and `job_output` take `wait_ms`: the reply then comes when the command ended or when a terminal stopped changing, and includes the output or the screen. When the limit comes first, the reply shows the current state (`complete: false`, or `settled: false` for a terminal) and the command goes on. Without `wait_ms` they answer at once. A client with its own time limit needs a shorter `wait_ms`.

A program that asks questions needs `tty: true`. Its raw output contains the control codes it uses to redraw, so read `screen` for menus and progress bars. The terminal is 120 columns by 40 rows. Keys are `enter`, `tab`, `shift-tab`, `escape`, `space`, `backspace`, `delete`, the arrows `up`, `down`, `left` and `right`, `home`, `end`, `pageup`, `pagedown`, and `ctrl-a` to `ctrl-z`.

```json
{ "tool": "bash", "input": { "command": "npm create vite", "workdir": "/src", "id": "t1", "tty": true } }
{ "tool": "job_input", "input": { "id": "t1", "input_id": "1", "text": "my-app", "keys": ["enter"] } }
{ "tool": "job_output", "input": { "id": "t1", "screen": true } }
```

The executor stores the ids of inputs but not their content, so a password typed this way reaches the disk only if the program prints it. After `INPUT_UNCONFIRMED`, retry with the same `input_id`.

`GET /v1/info` returns the machine's platform, architecture, host name and home directory, and serves as a liveness check.

A refused call returns a 4xx status with `error.code`, such as `VERSION_CONFLICT` or `JOB_ID_CONFLICT`. A tool that ran and failed returns 200 with `isError: true`. A command's failure is its `exitCode`.

`DSH_EXECUTOR_HOST` and `DSH_EXECUTOR_PORT` select the listener. A non-loopback address requires `tlsCertFile` and `tlsKeyFile`, or `allowPlaintext: true` on a network that already encrypts. **The token grants everything the executor's user can do on the machine.**

On Windows, commands run in PowerShell 7, or in Windows PowerShell 5.1 when 7 is not installed; the `guide` names the version. Paths need a drive, such as `C:\\src`. A failed program makes the exit code 1, so end the command with `exit $LASTEXITCODE` to get its own.

```json
{ "tool": "pwsh", "input": { "command": "npm test; exit $LASTEXITCODE", "workdir": "C:\\src\\app", "wait_ms": 60000 } }
```

## Understand the implementation

`bash` starts a small runner in its own session. The runner starts the command in its own process group and writes `output.log`, `process.json` and `exit.json` under `$DSH_HOME/executor/jobs/<id>/`. The executor reads those files for every answer, so a restarted executor knows every job. For a job with a terminal, the runner also holds the terminal and listens on a loopback port with a random token kept in `process.json`; that is how a restarted executor can still type into it. The runner writes the last screen to `screen.json` when the command ends. A job whose processes are gone without an `exit.json`, such as after a reboot, is `unknown` and is never rerun automatically.

The executor starts the runner itself, because DSH's subprocess service ends everything it started when the executor stops; on Linux and Windows it also finds processes that detached themselves. Commands get the executor's environment without `DSH_*` and without names that contain `KEY`, `PASSWORD`, `SECRET` or `TOKEN`. When systemd runs the executor, its unit needs `KillMode=process`; otherwise systemd ends the commands on every stop.

On Windows the runner holds a named pipe, which shows that it is alive. The executor closes its state directory and token file to other users on every start.

`/v1/call` and `/mcp` use one tool table. MCP requests carry no session, so clients keep working across an executor restart.

A file version is the SHA-256 of its bytes. Changes to one file run one at a time.

## Model Experience

None, as the executor runs without a model and registers nothing model-facing. A program that calls it decides what a model sees.

#### KV Cache effect

Nothing here enters a request prefix, so provider cache reuse is unaffected.

## Known Limitations and Deferred Work

- Commands can change files without a version check, and another program can change a file in the instant between the check and the write.
- An image travels as base64 inside JSON, so an image of several hundred megabytes fails even with `max_bytes: 0`.
- A terminal counts as settled after 0.5 seconds without output, or 2 seconds when it printed nothing at all since the last input. A program that pauses longer is reported too early; look again with `job_output`.
- A terminal has a fixed size, and mouse input is not supported. macOS drops a typed line longer than 1024 bytes when the program reads whole lines.
- `apply_patch` is not offered, because the version check covers one file per call.
- On Windows, `job_kill` ends a command at once, without time to clean up, and misses a child process whose parent already ended.
- Job records and output are kept until deleted by hand, and output size is not limited.
- A service manager that kills the whole process group or cgroup when it stops the executor also kills running commands.
