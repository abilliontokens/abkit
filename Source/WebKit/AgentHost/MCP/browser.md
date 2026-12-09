Drive headless WebKit browser tabs from JavaScript; start with `const tab = await browser.open({ name, url })`.

<instruction>
- `code` is a JavaScript cell: top-level `await` works, top-level declarations (`const`, `let`, `function`, `class`) persist into later cells, and so do tabs.
  - The value of the cell's last expression statement (or a top-level `return value`) is its result; a trailing assignment, or a last statement that is no expression (`if`, `try`, a loop), returns nothing.
  - `print(…)` and `console.log(…)` add text to the output.
- Globals: `browser`, `print`, `console`, `sleep(ms)`, `setTimeout`/`setInterval` (and their `clear*`), `URL`, `atob`/`btoa`. No Node, Bun or DOM APIs outside the page: the page is reached through a tab.
- `timeout` (the tool's argument): seconds for the whole cell (default 30, clamped to 1–300). A cell that runs over returns its output so far, then `cell timed out after Ns` and the names and elapsed times of pending browser calls. A call's own timeout names that call instead. Raise the cell timeout for long page work.
- `timeout` on `open`, `close`, `run` is in seconds too; on navigation and `waitFor*` helpers on a tab it is in milliseconds.

```
await browser.open({name, url, viewport, wait_until, dialogs, allowed_domains, init_scripts, downloads, user_agent, insecure, headed, timeout}) → BrowserTab
browser.tab(name) → handle of an open tab
await browser.tabs() → open tabs
await browser.close({name, all, timeout})

BrowserTab, every helper awaited:
navigation: url title goto back forward reload pushState
inspection: observe({selector?, compact?, viewportOnly?, includeAll?, filter?}) ariaSnapshot(selector?, {interactive?, compact?, urls?, diff?}) a11y extract("markdown"|"text"?, {selector?, outline?, filter?}) form(selector?) text html value attr count box styles isVisible isEnabled isChecked
capture: screenshot({selector?, fullPage?, silent?, annotate?, format?, quality?, ifChanged?, threshold?, path?}) diffScreenshot(baselinePath, {threshold?, output?})
interaction: click(selector, {button?, count?, waitUnobscured?}) dblclick(selector, {waitUnobscured?}) hover focus check uncheck type(selector, text) fill(selector, text) press(key, {selector?}) keyDown keyUp mouseMove(x, y, {steps?, css?}) mouseDown mouseUp clickAt(x, y, {button?, count?, css?}) wheel scroll(dx, dy) drag(from, to) highlight scrollIntoView select(selector, …values) uploadFile(selector, …paths)
waiting: waitFor waitForSelector waitForUrl(urlPattern, {timeout?}) waitForNavigation({waitUntil?, timeout?}) waitForText(textOrRegExp, {timeout?, selector?, exact?})
frames: frames() → frame tree; frame(selectorOrNameOrUrl) → handle with click fill type press text html value attr count isVisible ariaSnapshot evaluate waitFor waitForSelector screenshot
dialogs: dialog handleDialog setDialogs pageDialogs() → [{selector, text, buttons, frame?}]
emulation: emulate(options?) devices()
clipboard: clipboardRead() → {text, source}; clipboardWrite(text) clipboardCopy() clipboardPaste() → {source}
storage: cookies setCookies clearCookies storage setStorage clearStorage saveState loadState
init scripts: addInitScript removeInitScript initScripts
downloads: waitForDownload({timeout?}) downloads() → Download
diagnostics: console errors clearConsole metrics
recording: recordStart(path, options?) recordStop recordRestart(path, options?) recording
vitals, React: vitals reactEnable reactTree reactInspect reactRenders reactSuspense
network: route(urlGlob, {abort?, status?, headers?, contentType?, body?, delay?, resourceType?}) unroute routes requests({filter?, type?, method?, status?, since?, limit?, clear?}) → metadata request(id) → with bodies (Authorization/Cookie-style header values read `[redacted]`) clearRequests waitForResponse(pattern, {timeout?}) harStart harStop allowedDomains
execution: evaluate(fnOrExpression) run(fnOrCode, {args?, timeout?})
elements: id(n) ref("e5") → BrowserElement with click dblclick check uncheck highlight type fill press hover focus select uploadFile scrollIntoView boundingBox isVisible isHidden text html value attr styles isEnabled isChecked evaluate
close()

selectors: CSS, or Puppeteer aria/… text/… xpath/… pierce/… label/… placeholder/… testid/… alt/… title/… role/<role>[name="…"] (append " exact" inside the role name filter for exact matching)
```

- `console({level?, since?, limit?, clear?})` and `errors({since?, limit?, clear?})` return `{entries, nextSeq, dropped}`, not a list: read its `entries` field, and pass `nextSeq` as `since` to read only later entries. Console messages, uncaught exceptions and failed requests are recorded from the tab's open on; the last 500 are kept.
- `extract()` returns the main article when it holds most of the page's text, otherwise the whole visible page, as Markdown (default) or text. `selector` scopes extraction to one element, `outline: true` keeps only the headings, and `filter` keeps the sections whose heading contains it.
  - When the tab itself shows a PDF, `extract()` returns its text as Markdown with `<!-- Page N -->` markers, regardless of the requested format or HTML extraction options. It does not OCR scanned pages or convert PDFs embedded in an HTML page.
- `observe()` returns an object `{url, title, viewport, scroll, elements}`, not text: never call `.split()` on it. Use its `.elements` array.
  - `filter`: a case-insensitive substring in role, name, path or value, or a RegExp tested against role, name and path together. Element ids stay the same as without the filter.
  - `viewportOnly`: on-screen elements only. `includeAll`: non-interactive nodes too.
  - Look-alike elements and menu items get a `path` with their menu items, headings and named regions (`path="Kart › Kredi Kartı"`). Pass an element's `id` to `tab.id(id)`.
- `text()` and `html()` without a selector read `<body>`.
- Actions prefer the first visible match over a hidden duplicate. A click on a `pointer-events: none` child can land on its containing control; a hidden radio or checkbox can be clicked through its visible label.
- `click`: `button` presses another mouse button (`"right"` opens a context menu); `count` clicks more than once.
  - When an action such as `click`, `type` or `fill` refuses a covered target, the error names the cover (clipped to about 200 characters) and what it says, or, for a text-less backdrop, what the nearest dialog says, even a hidden one (`covered by <div.modal-backdrop.fade>; nearby dialog (hidden) says "…"`). It lists the cover's visible buttons when available (`its buttons: "Accept", "Reject all"`); click one to dismiss the cover, then retry.
  - `waitUnobscured: ms` (also `dblclick`, `frame.click`, `handle.click`) keeps waiting that long for the cover to clear before refusing; it extends the call's deadline, within the cell's timeout. A backdrop left by a closed dialog never clears: close what it belongs to, or reload.
- In-page dialogs (modals, `[role=dialog]`, `[aria-modal=true]`, open `<dialog>`; not alert/confirm): the page is watched while a call runs, and one it newly shows prints at once in the cell's output (`the page opened a dialog: "…" (selector; buttons: …)`), once per appearance; one shown between calls prints at the next call.
  - `pageDialogs()` lists the ones shown now with their visible text and button labels; `selector` scopes a click on one of its buttons (`` `${selector} button.close` ``).
- `<select>` elements: `select(selector, …choices)` or `handle.select(…choices)`, not `fill`. Choices mix strings (exact value, then label), `{label: "full text"}`, `{value: "exact value"}`, or `{index: 0}`; labels match exactly or full option text with whitespace collapsed and trimmed.
  - Returns what the page left chosen after its change handlers: `{value, label, index}` for a single select (null when none), an array of them for `multiple`.
- `form(selector?)`: the form `selector` names or sits in (any other element: its controls); none → every form, plus the controls outside forms (`selector: null`).
  - Each: `{selector, action, method, fields: [{selector, name, type, label, value, required, checked?, disabled?, hidden?, options?}], hidden: [{name, value}], submit: [{selector, text}]}`.
  - Labels resolve from aria-labelledby, aria-label, `<label>`, placeholder; values are current (passwords `********`); radios sharing a name are one field with `options`; custom elements with a `value` or form association are fields too.
- `scrollIntoView(selector)` tries wheel scrolling and falls back to scrolling the element's own container when needed, including inside modals.
- `clickAt`, `mouseMove`, `drag` `{x, y}` points: the position as read off the tab's latest screenshot.
  - That is viewport CSS pixels, unless the screenshot's line says it is scaled.
  - After a scaled screenshot, pass values measured on the page (`box`, `evaluate`) with `css: true` instead of scaling them: `clickAt(x, y, {css: true})`, `{x, y, css: true}`.
- `screenshot` attaches the image to the tool result and prints a line saying what it shows; `path` also saves the full-size capture to that file (cwd-relative), `silent: true` saves without attaching. With `ifChanged` or `threshold` it returns `{changed, revision, pixelChangeRatio, path?}` and attaches nothing when the page looks the same. If the page has not drawn a frame yet, capture retries once.
- `diffScreenshot(baselinePath, {threshold?, output?})` compares the viewport, captured at the tab's device scale, with a baseline image (cwd-relative; e.g. one `screenshot({path})` saved). It prints `Screenshot diff: <ratio> changed-pixel ratio (changed|unchanged); saved to <path>` and attaches the diff (changed pixels magenta over the dimmed page), saved to `output` or a temporary file. It returns `{pixelChangeRatio, changed, diffPath}`; `changed` means the ratio is above `threshold` (0–1, default 0).
- `waitFor*` resolve as soon as the condition holds: after a click or navigation wait for the expected text, URL, or selector, never a fixed sleep.
- `waitForText("text")` matches a case-insensitive substring of rendered text (`exact: true` requests an exact match). Check the wording with `text()` first. A RegExp tests the rendered text with its own flags; scope either form with `{selector}`.
- URL patterns (`waitForUrl`, `waitForResponse`, `requests({filter})`): a string with `*` is a glob (`*` within a path segment, `**` across: `"**/cart.php"`), any other string a substring; or a RegExp. `route` strings are always globs.
  - For `waitForUrl`, match a short distinctive part such as `"cart"` instead of guessing the full URL; trailing slashes and query strings can vary.
- `route` is declarative: matching requests are aborted or fulfilled from its options; it takes no handler. Routes apply to the page's `fetch`/XHR in every frame and in later documents until `unroute`.
  - Watching traffic: `requests({filter?, type?, method?, status?, since?, limit?, clear?})` lists metadata (newest `limit`; `status` an exact code, `"2xx"` or `"200-299"`); `request(id)` adds the response body where one is kept. Credential header values (`Authorization`, `Cookie`, `Set-Cookie`, `Proxy-Authorization`) read `[redacted]` in both. The last 200 requests are kept.
  - `waitForResponse(pattern | (response) => boolean, {timeout?})` resolves with the first matching response arriving after the call: `url()`, `status()`, `statusText()`, `ok()`, `headers()`, `request()` (`url()`, `method()`, `resourceType()`), `text()`, `json()`.
  - `harStart({content?: "none" | "text" | "all"})` records later requests; `harStop({path?})` writes a HAR 1.2 file (cwd-relative; a temporary file without `path`) and resolves its path.
- `allowedDomains()` returns the tab's normalised `allowed_domains`; a blocked navigation throws and is logged with `failureText: "blocked by allowed_domains"`.
- `metrics()` returns `{domContentLoaded, load, Nodes, Timestamp}` (navigation timing of the current document, ms).
- `goto(url)` resolves relative URLs against the current page. If `goto` or `reload` times out after the page committed, read it now or retry with `{waitUntil: "domcontentloaded"}` (`wait_until` on `browser.open`). This can finish even if the committed page's renderer is busy.
- Navigation and re-renders invalidate observed ids and refs: re-observe, then act in the same cell. `pushState(url)`: SPA navigation without a document load.
- No dialog policy: alerts and beforeunload prompts auto-accept; confirms and prompts stay pending for `handleDialog`, and page calls fail naming them until answered.
- `emulate` merges device/viewport, geolocation, offline, media, credentials, UA and locale overrides.
- `devices()` lists valid device names.
- Cookie imports accept objects, arrays of them (`setCookies(await other.cookies())` copies a session), raw `Cookie:` headers, DevTools cURL dumps, or JSON array strings.
- `waitForDownload` holds the tab until a file arrives, so start it and the downloading click in one `tab.run`:
  `const download = tab.waitForDownload(); await tab.click(selector); return await download;`.
  - Resolves with the tab's next download that finished and no wait took yet, even one clicked earlier: Download is `{path, suggestedFilename, filename, url, finalUrl, mimeType, bytes, state}` (`state: "complete"`; `mimeType` is `""`). A download that fails while it waits fails it (`Download of <url> failed: …`).
  - Files go to the folder `browser.open({ downloads })` names, else to a folder of the tab's own that is removed when this server exits: open the tab with `downloads` to keep them.
  - `downloads()` lists every download the tab finished.
- Recording: `recordStart(path, {fps?, quality?, cursor?, contactSheet?, contactSheetThreshold?})` resolves `{path, fps}` and records from repeated captures until `recordStop()`, across cells. `.mp4` is H.264, `.webm` VP9/VP8; it needs `ffmpeg` (on `PATH`, `/opt/homebrew/bin` or `/usr/local/bin`). `recordStop()` encodes it and resolves `{path, durationMs, frames, bytes, contactSheet?}`.
  - `cursor: true` draws the pointer and click ripples in the page.
  - `contactSheet: true` also writes `<path>.contact.png` and attaches it: the first, the last and the most changed frames (at most 12, labeled with their times).
  - `recordRestart(path, options?)` finishes the running recording and starts another; `recording()` is `{active, path?, fps?, durationMs?, frames?}`. Closing the tab finishes its recording.
- `reactEnable` installs the hook and reloads; call it before other `react*` helpers.
- `headed: true` (macOS) shows the tab in a window of its own; the user can click and type there too, and the page goes on as before. `headed: false` takes the window away. On a live tab either takes effect at once, without reopening it. The open line then says `on ABKit's WebKit browser (in a window)`. Without the engine's viewer (other systems) `headed: true` throws.
- Prefer `evaluate(() => …)` over a source string. A template literal unescapes sequences like `\n`, `\/` and `\d` before the page parses the code, which can break `split('\n')` or a regex.
- `evaluate(string)`:
  - a page-global expression; top-level `return` is invalid (pass a function or an IIFE string).
  - On a `BrowserElement`, the string is a function expression invoked with the element as its first argument.
  - Functions are sent as source: they cannot close over the cell's variables; pass data as extra arguments (`tab.evaluate((a, b) => a + b, 1, 2)`).
- `tab.run` runs a function or code string.
  - A function receives `{ tab, page, browser, wait, assert }`, then each `args` item (plain data, functions, `RegExp`).
  - It runs in this same JavaScript runtime, not in the page; `page`/`browser` are a Puppeteer-like subset: goto, evaluate, content, $, $$, locator, waits (`waitForSelector`, `waitForFunction`, `waitForNavigation`, `waitForResponse`), screenshot, keyboard, mouse, cookies, setCookie, setViewport, setUserAgent; no event listeners (`page.on`).
  - `wait(ms | predicate)` sleeps or polls; `assert(cond, message)` throws when `cond` is falsy.
- `allowed_domains`: exact hosts and `*.example.com` patterns (bare domain included); other navigation, subresource, fetch, and WebSocket requests abort.

WebKit:
- Off screen unless shown with `headed` (there the user can click and type too); the page always sees a visible, focused window and no automation flag.
- Has WebGL, WebGPU, silent video and audio playback (no sound leaves the machine), Web Audio, WebRTC; camera and microphone requests are denied.
- The page cannot tell it is driven:
  `observe`, selectors, input, `console`, `errors`, `requests`, HAR and network-idle waits come from the engine, not from script in the page.
- These do put detectable code in the page's world; AVOID them on a site that fingerprints:
  - `route` (wraps `fetch`/`XMLHttpRequest`/`console`; gone from new documents after the last `unroute`)
  - `emulate` with `geolocation`, `locale` or `offline` (until cleared)
  - `vitals` and `reactEnable` (for the tab's life)
  - `init_scripts`
  - a recording's cursor overlay
  - whatever `evaluate` code leaves behind
- Input is trusted native mouse/keyboard events at element centres; `evaluate` runs in the page world.
- Frames inside CSS-scaled/rotated elements cannot be driven.
- `console`, `requests`, HAR: every resource load (XHR reads as `fetch`), but no response bodies
  (`request(id)` returns no `body`, `response.text()` throws): read a body in the page with `evaluate`. Only a request a route fulfilled keeps its body.
- `route` accepts only `resourceType` `fetch`/`xhr`.
- `emulate`:
  - supports viewport/device, userAgent, colorScheme, credentials, geolocation, locale, offline (JS-visible);
  - `device` and `viewport.scale` also set the page's `devicePixelRatio`;
  - timezone, headers, any reducedMotion, CPU and network throttling throw;
  - `emulate({ colorScheme })` applies to every tab at once, the last call winning.
- `a11y` covers the main frame. `loadState` restores storage for the current origin only.
- `pdf`, `traceStart`/`traceStop`, `profileStart`/`profileStop`, `webmcp*` and `fetchFile` throw: the web view has no such protocol.
- Clipboard helpers use the browser's own clipboard, not the system's.

Lifetime:
- Tabs live until `close` or until this server exits; nothing is frozen or closed while idle.
- `browser.close({ all: true })` closes every tab.
</instruction>

<examples>
```javascript
const tab = await browser.open({ name: "docs", url: "https://example.com" });
const observed = await tab.observe();
await tab.id(observed.elements[0].id).click();
const title = await tab.run(async ({ tab }, suffix) => (await tab.title()) + suffix, { args: ["!"] });
await tab.close();
```
</examples>

<critical>
- MUST open a tab before direct use; `browser.tab(name)` does not open one.
- Default to `tab.observe()`; use screenshots for visual confirmation.
- Report a step as done only when the page did it.
- NEVER alter the page with scripts to make a step look done (inserting controls, writing app state, revealing hidden elements).
- When a step cannot be done through the page, say so.
- When the user asks you to change the page with a script, do it.
</critical>
