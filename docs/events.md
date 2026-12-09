# Events

What the `events` op ([protocol.md](protocol.md)) returns for a block. Every event has `type` and `seq`.

## Page and navigation

`url`, `title`, `progress` (`value`), `history` (`back`, `forward`), `committed` (`url`), `loaded` (`url`),
`failed` (`message`), `newWindow` (`url`; nothing opens), `blocked` (`url`, a navigation `allow` refused),
`dialog` (`kind`, `message`, `default`, `url`, `handled`: `accepted`, `dismissed` or `null` while held),
`chooser` (`multiple`, `directories`, `handled`), `download` (`id`, `url`, `path`, `state`: `started`,
`finished`, `failed`, `error`), `message` (`body`, `world`, `main`, `url`; a script posted to
`webkit.messageHandlers.stencil`), `frame` (`name`, `main`, `url`; posted to `stencilFrame`) and `cursor`
(`name`, a CSS cursor keyword such as `default`, `pointer`, `text`: the page's cursor changed, reported only while
the block is presented, and once when a presentation starts).

`failed` with `gone` (`true`): the page's web process ended (it crashed, or went over its memory limit), and the
page that was showing with it; a navigation (`goto`, `nav`) starts another process. On Windows a page whose web
process crashed in the graphics stack reports none: it loads again, drawn in software
([presentation.md](presentation.md#windows)).

`contextMenu`: a right-click (or the Menu key) the page left to the engine, which shows no menu of its own: the
client may show one. `x`, `y` (CSS px, where the pointer last was), `link`, `image`, `media` (the addresses under
it, each only when there is one), `editable`, `selection` (a field, selected content), `back`, `forward` (history).
A page that handles `contextmenu` itself reports none. A page that brings items of its own (a Web Inspector's,
[protocol.md](protocol.md) `inspect`) reports them as `items`: each with `id`, `label`, `enabled`, `checked` and
`checkable`, and `submenu` (more items) when it opens one, or `{"separator":true}`; the client shows them and says
the item chosen with `menu`.

`unresponsive` and `responsive`, each with `ts`: the page's web process stopped answering (a script keeps it busy)
or answers again ([protocol.md](protocol.md#responsiveness)). A page whose process was ended reports neither again
for that process.

## Observed

Reported without any script in the page, each with `ts` (epoch milliseconds). The welcome's `console` and
`network` say these are reported.

- `console`: `level` (`log`, `info`, `warning`, `error`, `debug`), `text`, `source` (`javascript` for an
  uncaught exception, `console-api`, `network`, `security`, `other`), `url`, `line`.
- `request`: `id` (unique in the block), `url`, `method`, `headers`, `main`. A redirect repeats it with the
  same `id`. A document whose load continues in a different web process keeps its `id` and does not
  report a failure for the old process's part of the load.
- `response`: `id`, `url`, `status`, `mime`, `headers`, `main`.
- `requestFinished`: `id`, `length` (the declared `Content-Length`, 0 when there is none).
- `requestFailed`: `id`, `url`, `error`.
