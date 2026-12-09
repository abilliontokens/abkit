# ABHost protocol

`ABHost` runs headless web views for a parent process, which drives them over the host's standard streams.
This file, with [events.md](events.md), [page.md](page.md), [presentation.md](presentation.md) and
[viewer.md](viewer.md), is the contract between the host and its clients (omp's `webkit` browser backend and
Tern's `agent` engine are two).

## Process

- `ABHost [--data-dir DIR] [--inspector HOST:PORT]`. `DIR` keeps website data per profile across runs;
  without it every profile lives in a temporary directory that is removed when the host exits.
- `--inspector HOST:PORT` serves the Web Inspector for the host's views: open `http://HOST:PORT` in a browser and
  pick a view from the target list, and the views' pages enable the instrumentation that makes them debuggable.
  The views serve from the engine's own resources, beside its library. It is off by default (no inspector server
  runs and the views are not inspectable) and binds only the given address, a port alone meaning `127.0.0.1`.
- Requests arrive on standard input and answers leave on standard output, as frames of a 4-byte little-endian
  payload length followed by UTF-8 JSON (at most 256 MiB). Nothing else is written to standard output: the host
  keeps a private duplicate for the protocol and points descriptor 1 at standard error. Diagnostics go to
  standard error (`G_MESSAGES_DEBUG=ABHost` adds the host's debug log).
- The engine runs one network process for every block, and one web process per block from its first load until
  it closes: navigating to another site stays in it, as do the pages it keeps for going back, and no process
  outlives its block. Only a document asking for cross-origin isolation (`Cross-Origin-Opener-Policy` with
  `Cross-Origin-Embedder-Policy`) moves its block to a process of its own.
- From the first `open` on, the engine also keeps one spare web process running, launched and initialized ahead
  of need: a block's first load starts in it at once instead of waiting about 70 ms (macOS) for a process to
  launch. Another is launched in its place when that load finishes or the next block opens. The spare belongs to
  the profile of the block that last opened or loaded (another profile's block replaces it with one of its own).
- `ABHost --mcp` speaks MCP on the standard streams instead of frames ([mcp.md](mcp.md)). Its scripts drive
  blocks with the ops below, handled in process.
- The host exits with status 0 when standard input ends, after closing every block. It reads no environment
  variables and finds the engine through its rpath, and its web process extension in `extensions/` beside its
  own executable.

## Envelope

- `{"hello":{}}` is answered
  `{"welcome":{"ops":["browser","dom","console","network","responsive","contextMenu","live","inspect","present","preconnect"],"revision":2,"build":{"commit":"dfd39ac3e5f","date":"2026-11-20T08:10:00Z"}}}`.
  `revision` is the protocol's revision: it goes up with each fix or change a client may need to rely on, so a
  client that needs one refuses an older host (one without `revision` is revision 0); a new capability is listed
  in `ops` instead. `build` names the host's build: `commit` is the source's commit (`-dirty` when it was built
  with changes to it, `unknown` without git), `date` when it was built (UTC). Revisions:
  - 1: a navigation after a process swap no longer waits out the [responsiveness](#responsiveness) timeout, ends
    a working web process and reloads; a dropped navigation, or a page that opens a media file, no longer fails
    the page; `build` is reported.
  - 2: `capture` with `full` honors a `rect` crop in document coordinates.
  `dom` says the `dom` op exists; `console` and `network` say those event families are reported; `responsive`
  says the host watches whether pages answer ([Responsiveness](#responsiveness)); `contextMenu` says blocks report
  the context menus their pages leave to the engine ([events.md](events.md)); `live` says `input` takes a user's
  steps as they come; `inspect` says the `inspect` op exists; `present` (macOS, Windows) says blocks can be
  presented to another process
  ([presentation.md](presentation.md)); `preconnect` says the `preconnect` op exists.
- `{"hello":{"clipboard":"system"}}`, from a client that shows the host's pages to its user, makes the clipboard
  of the host's pages the system's (macOS: the general pasteboard): what they copy goes there, what other apps
  put there they paste, and the `clipboard` op reads and writes it. The welcome then lists `systemClipboard`;
  without it (other systems) the clipboard stays the host's own. The hello is the first frame, and only it can ask.
- `{"id":N,"browser":{"op":NAME,…}}` is answered `{"id":N,"browser":{"ok":VALUE}}` or
  `{"id":N,"browser":{"error":{"kind":K,"message":M}}}`, in any order. Kinds: `invalid` (bad or missing field,
  unknown op), `not_found` (no such block), `unsupported`, `js` (an `eval` threw), `unresponsive` (the page's web
  process does not answer), `failed` (anything else).
- `{"id":N,"fork":…}` is answered with an `unsupported` error: the host has no sessions.

## Blocks

A block is one web view. Ids are positive integers, never reused in a process. Every op but `open`, `blocks`,
`clipboard`, `clear` and `preconnect` takes `block`.

| Op | Fields | Answer |
|---|---|---|
| `open` | `url` (default `about:blank`), `width`, `height` (CSS px, 1..16384, default 1280×800), `scale` (device px per CSS px, 0.25..8, default 1), `profile` (name, default `"agent"`; `null` for a store of its own); `owner` and `show` are accepted and ignored | `{"block","url"}` once the view exists |
| `close`, `release` | | `{}`; the view is destroyed, and the web process of an unresponsive page ended |
| `blocks` | | `{"blocks":[{"block","url","title","owner":null,"shown","driven":true}]}`; `shown` is true while the block is presented |
| `state` | | `{"url","title","loading","progress","back","forward","width","height","shown","focused","responsive","error"}`; `shown` is true while the block is presented, `focused` is what `focus` last said (default true), `responsive` is false while the page is unresponsive |
| `goto` | `url` | `{}` at once; the load is reported by events. An unresponsive page's web process is ended first |
| `nav` | `go`: `back`, `forward`, `reload`, `stop` | `{}` at once; as `goto` for an unresponsive page |
| `viewport` | `width`, `height`, `scale` (as for `open`; unchanged when left out) | `{}` |
| `events` | `after` (default 0), `wait` (default false) | `{"events":[…],"next","dropped"}`; each event has `seq`, counted from 1; the last 4096 are kept. With `wait`, answered only once there is an event after `after` (or with `not_found` when the block closes); one waiting call per block: a new `events` call answers the waiting one with what it has (possibly nothing). The events: [events.md](events.md) |
| `focus` | `value` (boolean) | `{}`; whether the view holds the keyboard. True (the default) is what a driven page must see: focused in an active window whatever happens. A presenting client sets false while its block does not have the keyboard |
| `present` | `to`: a target (macOS `{"mach":NAME}`, Windows `{"hwnd":N}`), or `null` to stop | `{}` once the target is reached; `failed` when it cannot be, `invalid` for a window that is none ([presentation.md](presentation.md)) |
| `inspect` | | `{"block"}`: the page's Web Inspector, opened in a block of its own (the one open already, when it is). That block takes `present`, `viewport`, `focus`, `input`, `events` and `menu` (others answer `unsupported`); `close` closes the inspector, and the block closes with the inspected one |
| `menu` | `item` (an `id`) | `{}`; the item chosen of the last menu a `contextMenu` event with `items` asked for ([events.md](events.md)) |
| `clear` | `profile` (a name) | `{}` once that profile's website data (cookies, storage, caches) is erased; a profile never opened, or without data, is no error; `null` is `invalid` (a store of a block's own goes with its block). Blocks open on the profile stay open and find the data gone |
| `preconnect` | `url` (`http` or `https`), `profile` (a name, default `"agent"`; `null` is `invalid`) | `{}` at once. The profile's network session resolves the URL's host and connects to it (TCP, and TLS for `https`) in the background, as a page does before it loads an address, so a page of that profile loading from the same origin soon after skips the lookup and the handshakes: for 10 s the page makes no connection of its own before its load, which takes the one made ahead, connected or still connecting. Nothing is requested from the server; a connection that fails is no error, and one left idle closes as the engine's idle connections do. A profile not opened yet gets its store, as `open` would make it |

`open` with `about:blank` loads nothing, so the first `goto` is the view's first history entry; `committed` and
`loaded` are still reported for it.

## Page

| Op | Fields | Answer |
|---|---|---|
| `dom` | a request of `webkit_web_view_run_interaction_query()` (`read`: `snapshot`, `resolve`, `query`, `wait`) | the engine's reply, verbatim, also when it is an `{"error":…}` reply |
| `eval` | `function` (source), `args` (array), `world` (`page` or `isolated`), `frame` (a frame's name) | `{}` for `undefined`, else `{"value"}`; a throw, or a result that is not JSON, is kind `js` |
| `resource` | | `{"data","mime"}`: the current page's loaded main resource, with `data` in base64; `{}` when its bytes are unavailable. Fails if the main resource is still loading or exceeds 64 MiB, or if the page navigates during the read. Does not send a new request. |
| `scripts` | `scripts`: `[{"source","world","frames":"main"\|"all","at":"start"\|"end"}]`, replacing the list | `{}` |
| `input` | `events`: steps `mouse` (`action` `move`\|`down`\|`up`, `x`, `y`, `button`, `clicks`, `mods`), `wheel` (`x`, `y`, `dx`, `dy`, `mods`; `precise: false` for a wheel notch outside any gesture, its `dx`/`dy` at 40 px a line; `stop: true` with no distance where a trackpad gesture and its momentum end), `key` (`action`, `key`, `code`, `mods`), `text` (`text`); `live` (boolean) | `{}` two frames after the last step. With `"live": true` (a user's input, forwarded by the client that shows the page) the steps go to the view at once, in order, with no round trips through the page between them, and `{}` comes once they went |
| `edit` | `action`: `copy`, `cut`, `paste`, `selectAll`, `undo`, `redo` | `{}` |
| `capture` | `format` (`png`, `jpeg`), `quality`, `scale` (image px per CSS px, default 1: the page renders the capture at it, whatever the block's own scale, as near as it renders (0.25..8, at most 16384 px a side) and the image is scaled the rest of the way), `full` (paint the entire document instead of the viewport; the page may receive scroll events as its scroll positions are restored), `rect` (optional crop `{x,y,width,height}` in document CSS px with `full`, or viewport CSS px otherwise) | `{"data","mime","width","height"}`: the page as it is when the capture begins, fully painted, also while it navigates (the page it leaves until the new one commits, then the new one as far as it has loaded) |
| `dialogs` | `policy`: `default` (alerts and beforeunload accepted, confirm and prompt held), `accept`, `dismiss` | `{}` |
| `dialog` | `accept`, `text` | `{}`; `failed` when no dialog is held |
| `files` | `paths` (array, or `null`) | `{}`; answers a held chooser or presets the next one |
| `cookies` | | `{"cookies":[{"name","value","domain","path","expires","httpOnly","secure","sameSite"}]}` |
| `setCookie`, `deleteCookie` | `cookie`; `name`, `domain`, `path` | `{}` |
| `agent` | `value` (string, or `null` for the host's default) | `{}` |
| `appearance` | `value`: `dark`, `light`, `null` | `{}`; applies to every block of the process. `null` (the default) is the system's appearance: on macOS the Mac's own, dark or light, as in Safari; light elsewhere |
| `allow` | `hosts` (exact names and `*.domain`, or `null`) | `{}` |
| `insecure` | `value` (boolean) | `{}`; `true` accepts invalid TLS certificates for this block's navigations and subresources, even when other blocks share its profile. `false` (the default) restores certificate verification for new requests |
| `fileAccess` | `value` | `{}`; `true` lets a `file:` document read other files (fetch, XHR, frames, canvas pixels) as if they shared its origin, as Chromium's `--allow-file-access-from-files` does. Off by default; documents loaded afterwards see the change |
| `muted` | `value` | `{}`; `true` silences the page's audio, every frame's, until `false` (the default) |
| `credentials` | `username`, `password`, or neither | `{}` |
| `downloads` | `dir` (or `null`: downloads are cancelled) | `{}` |
| `identity` | `seed`, `screen`, `window` ([page.md](page.md)) | `{}` |
| `clipboard` | `text` to write, nothing to read | `{}` or `{"text"}`; the host's own clipboard, not the system's, unless the hello asked for the system's |

## Responsiveness

A script that keeps a page's web process busy holds up every call into the page (`dom`, `eval`, `resource`, `capture`): the
process takes messages on the thread the script runs on. While such calls are pending the host makes round trips to
the process; one unanswered for 3 s (the engine's own responsiveness timeout; a held dialog does not count) makes
the page unresponsive until the process answers again, which the events `unresponsive` and `responsive` report.

- A `dom`, `eval`, `resource` or `capture` with `"failUnresponsive": true` fails with kind `unresponsive` once the page is
  found unresponsive, and at once while it is. Without it the call waits for the page, except `capture`, which
  fails after its own 4 s wait, with kind `unresponsive` when that is why it drew nothing.
- `goto` and `nav` (`back`, `forward`, `reload`) on an unresponsive page end its web process, failing the calls
  still pending in it with kind `unresponsive`, and navigate in a new one. A navigation the page has not taken up
  when it is found unresponsive starts again the same way.
- `close` of an unresponsive page (or of one whose round trip has gone unanswered for 1 s) ends its web process
  rather than letting it run on.

Input steps are trusted events sent through the view (`text` is an input-method commit, without key events).
Key names are DOM `key` values; a key the host cannot map fails the call with `input: unknown key "…"`.
`pdf` and `media` answer `unsupported`.
