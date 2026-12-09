# MCP mode

`ABHost --mcp [--data-dir DIR] [--inspector HOST:PORT]` makes the host a [Model Context Protocol](https://modelcontextprotocol.io)
server on its standard streams instead of a [frame protocol](protocol.md) host. The server has one tool, `browser`,
which runs JavaScript. In that JavaScript a global `browser` object drives the host's pages with omp's browser API:
`const tab = await browser.open({ name, url })`, then `tab.goto`, `tab.observe`, `tab.click`, `tab.screenshot`
and the rest. The tool's description, which every client shows its model, documents that API and is in
[`Source/WebKit/AgentHost/MCP/browser.md`](../Source/WebKit/AgentHost/MCP/browser.md). No Node or Bun is involved:
the JavaScript runs in a JavaScriptCore context inside `ABHost`.

`--data-dir` and `--inspector` mean what they do in frame mode ([protocol.md](protocol.md#process)).

An MCP client configuration, in the `mcpServers` format that omp, Claude Code and others read:

```json
{ "mcpServers": { "abkit": { "command": "/path/to/engine/ABHost", "args": ["--mcp"] } } }
```

## Transport

- Newline-delimited JSON-RPC 2.0: one message per line on standard input and standard output, UTF-8. Only MCP
  messages go to standard output. Diagnostics go to standard error, as in frame mode.
- The server sends no requests and no notifications of its own. It sends only responses.
- When standard input ends, the host closes every block and exits with status 0, even while a cell is running. A
  stream that breaks (read or write fails) exits with status 1.

## Protocol revisions

The server is dual-era. It serves both kinds of request in one process, statelessly per request:

- **2026-07-28** (modern): a request whose `params._meta` carries `io.modelcontextprotocol/protocolVersion`.
  - Any other version in that key is answered with error `-32022` (`Unsupported protocol version`; its
    `data.supported` is `["2026-07-28"]`).
  - The request must also carry `io.modelcontextprotocol/clientCapabilities` (an object), or it gets `-32602`.
  - `server/discover` is the modern era's alone; one without that `_meta` also gets `-32602`. It answers
    `supportedVersions: ["2026-07-28"]`, the `tools` capability, `_meta["io.modelcontextprotocol/serverInfo"]`,
    `ttlMs` and `cacheScope: "public"`. `tools/list` carries `ttlMs` and `cacheScope` too.
  - Every result has `resultType: "complete"`; the server never asks for input. `initialize` is not a modern
    method and gets `-32601`.
- **Handshake era** (2024-11-05, 2025-06-18, 2025-11-25): requests without that `_meta`.
  - `initialize` negotiates the client's `protocolVersion` when it is one of those three, else `2025-11-25`. It is
    never 2025-03-26, whose batches the server does not take.
  - It answers the `tools` capability (`listChanged: false`) and `serverInfo` (`ABHost`, whose version is the
    build's commit).
  - `notifications/initialized` is accepted. Requests are served before or without the handshake too.
- Both eras: `ping`, `tools/list`, `tools/call`, `notifications/cancelled`.
  - Every message is checked as JSON-RPC 2.0. A request without `"jsonrpc": "2.0"`, with a `method` that is not a
    string, or with an `id` that is neither a string nor a number gets `-32600`, as do batches and objects that are
    neither requests nor responses. Lines that are not JSON get `-32700`.
  - Other methods get `-32601`. Responses and unknown notifications are ignored.
  - A result too large for a message (256 MiB) is answered with error `-32603` instead.

## The `browser` tool

```json
{
  "name": "browser",
  "inputSchema": {
    "type": "object",
    "properties": { "code": { "type": "string" }, "timeout": { "type": "number" } },
    "required": ["code"]
  }
}
```

- `code` is a cell: JavaScript with top-level `await`, whose top-level declarations stay defined for later cells, as
  in omp's JavaScript eval. Its globals are `browser`, `print`, `console`, `setTimeout`, `clearTimeout`,
  `setInterval`, `clearInterval`, `URL`, `atob`, `btoa` and `sleep(ms)`.
- `timeout` is in seconds: default 30, clamped to 1–300.
- The result's `content` is what the cell printed and the images it attached (screenshots), in order. The cell's
  completion value follows on a line of its own, rendered as omp renders it. A cell that throws has `isError: true`,
  and its output ends with the error (`Name: message`, then its stack when the error has one).
- Arguments the schema refuses come back the same way, as a tool error: a missing `code`, an argument other than
  `code` and `timeout`, a `timeout` that is not a number (`null` included). An unknown tool name is error `-32602`.
- A cell that runs past its timeout is cancelled before the server answers, so whatever it waits for in the browser
  gives up. The answer has `isError: true` and contains what the cell printed so far, then `cell timed out after Ns`,
  then one `pending: …` line for each browser call still in flight at cancellation.
- `notifications/cancelled` for a running cell cancels it the same way. For a queued cell it removes the cell. In
  both cases the request gets no answer, as MCP requires.
- Cells run one at a time, in the order they were called. Other requests (`tools/list`, `ping`) are answered while a
  cell runs.
- Tabs, pages and JavaScript state last until the process ends. Output a timer or a cancelled cell prints after
  its cell was answered goes into the next cell's output, as does an uncaught exception in a timer callback
  (`Uncaught Error: …`).

### Limits

- The result carries at most 1 MiB of a cell's text output, including its completion value. If there is more, the
  server saves the full text to `cell-<n>.txt` in the host's temporary directory and ends the result's text with the
  file path and total byte count. Read the file before the server exits, when the temporary directory is removed.
  Errors and timeout diagnostics are kept in the result even when the cell's text is truncated.
- JavaScript that never lets the host run, such as a busy loop or a loop awaiting settled promises
  (`for (;;) await null`), holds the whole host. Its pages, `ping`, and cancellation all wait while it runs.
  - On macOS and Windows the engine stops such a script at its cell's deadline. The cell is answered `cell timed
    out after Ns`, and the runtime and its state live on. A script outside any cell (a timer) is stopped after 30 s.
  - On Linux the engine library does not export the time limit. There such a script runs until the client kills
    the process. Timeouts and cancellation work at `await` points only.
- `tab.act` and `tab.expect` (omp runs a model for those) are not available. Neither are omp's backend choices:
  relay, Tern, cmux, Chromium, CDP, and the `app`, `argv` and `target` options. Every tab is a block of this host.

## The prelude

The `browser` API is a JavaScript prelude built into `ABHost`: `Source/WebKit/AgentHost/MCP/prelude/*.js`, joined
in name order into one classic script that runs once when the server starts. The build collects every `*.js` file
there, so adding one takes no build change. `--mcp-prelude DIR` runs `DIR/*.js` instead, without a rebuild, which is
for working on the prelude. The prelude drives blocks through the [frame protocol's](protocol.md) `browser` ops,
handled in process rather than over a stream, so it sees what a frame client sees.

### Natives

Before the prelude runs, `ABHost` installs `globalThis.__abhost`, the prelude's way into the host. The prelude may
take it off the global object, because the host keeps its own reference. A native that is given bad arguments, or
whose file operation fails, throws an `Error` (`PATH: reason` for files).

| Native | What |
|---|---|
| `op(request)` | One frame-protocol `browser` op (`{op, block?, …}`), run from the main loop. A promise of the answer's `ok` value. On failure it rejects with an `Error` whose `kind` is the protocol's error kind |
| `runCell(code, {timeoutMs})`, `cancelCell()` | Defined by the prelude, called by the host: runs a cell (resolving to `{result?}`), and tells it to give up (returning newline-separated pending browser calls, or an empty string) |
| `evaluateCell(source, filename)` | Evaluates compiled cell source with a filename for stack traces, propagating its result or thrown value |
| `print(text)`, `image(base64, mime)` | Text (no newline added) and an image for the running cell's output, in order |
| `setTimer(fn, ms, repeat)` → id, `clearTimer(id)`, `monotonic()` → ms | Main-loop timers. An exception in `fn` is printed as `Uncaught …` |
| `readFile(path, "utf8"\|"base64")`, `writeFile(path, data, encoding)`, `stat(path)`, `listDir(path)`, `removeFile(path)` | Files. `writeFile` makes the parent directories. `stat` is `{size, file, directory, mtimeMs}`, or `null` for a missing path. `listDir` is sorted |
| `cwd()`, `homeDir()`, `tempDir()`, `executableDirectory()` | Directories. `tempDir()` is the host's temporary directory, removed when it exits |
| `spawn(argv, {stdin?})` | Runs a program to its end: a promise of `{status, stdout, stderr}`. `stdin` and `stdout` are base64, `stderr` is text, `status` is the exit code or 128 + the signal |
| `launch(argv, {onLine?, onExit?})` → `{pid, write(text), close(), kill()}` | Starts a long-lived program and does not wait for it. Its standard error is the host's. Each line it writes calls `onLine(line)`; a last line without a newline comes at its end. Then `onExit(status)` is called once. `write` queues text for its input, `close` ends the input after what was queued, `kill` ends it (SIGKILL). Its callbacks run outside any cell, as timers' do. When the host exits, it closes the input of programs still running and does not wait for them. Failing to start throws `argv0: reason` |
| `which(name)` | A program's path on `PATH`, or `null` |
| `parseUrl(input, base?)` | `{href, origin, protocol, username, password, host, hostname, port, pathname, search, hash}` as WHATWG URL parsing gives them where GLib's URI parser allows, or `null` |
| `decodeImage(base64)`, `encodePng({width, height, data})` | PNG or JPEG to `{width, height, data}` (straight RGBA in a `Uint8Array`), and back to a base64 PNG |
| `version` | `{commit, date, revision}`: the build and the frame protocol's revision |

`WebKitBuild/e2e-mcp.py ENGINE_DIR` tests the mode end to end: both protocol revisions, the tool list, cells that
read a page's title and attach a screenshot, a timeout, cancellation, a thrown error and the exit.
