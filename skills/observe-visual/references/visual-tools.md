# Visual Tools

Load this reference when you need to load the in-page scripts, zoom on a probe candidate, see the page at another width, sweep widths, or check focus visibility or reflow.

| Need | Tool | Runs |
|------|------|------|
| Load the in-page scripts, save long results | [serve-tools.py](../scripts/serve-tools.py) | shell |
| Zoom on a candidate | `visualProbes.regions()` | page |
| Phone or tablet width without resizing the window | [width-harness.js](../scripts/width-harness.js) | outer page |
| Defects that exist only on a range of widths | [width-sweep.js](../scripts/width-sweep.js) | outer page |
| Focus visibility, reflow at 320 pixels | [a11y-probes.js](../scripts/a11y-probes.js) | page |

The in-page scripts are evaluated with the browser's JavaScript tool, return plain data, and change nothing on the page under test. Boxes are `[x0, y0, x1, y1]` in CSS pixels, with x1 and y1 excluded. Read `warning`, `dropped`, and `truncated` when a result carries them: no tool cuts its output silently.

## Load the scripts into the page

The in-page scripts are several hundred lines long: too long to paste into a browser tool's JavaScript call, whose long results also come back cut. Serve them from the shell instead:

```
python serve-tools.py --allow-origin http://localhost:3000 --records <run records folder>
```

It prints one JSON line. In the page, evaluate its `load` line, with the script name changed as needed, and send any result too long to read inline to its `save` URL: it lands in the records folder, never overwriting an earlier file. Read it from the shell. Stop the server when the run ends.

- Only the `.js` files of this folder are served, under a random token, to the `--allow-origin` page only.
- By default it listens on the application's own address when that is an IP address or localhost. A page on a LAN address that fetches from `127.0.0.1` can meet a browser prompt or a block for local network access.
- When the page's content security policy forbids eval or connections to the server, evaluate the files with the automation tool in parts instead, and say so in the log.

## Zoom on a candidate

```js
const result = visualProbes.regions(await visualProbes.survey('main'));
```

The result is `{ devicePixelRatio, windowWidth, viewportWidth, scroll, total, dropped, regions }`, with at most 30 regions unless `max` says otherwise. The noisiest probe is cut first, and `dropped` counts what was left out by probe. Pass one probe's result to see only that probe.

Each region has an `id`, the `probe`, a `label`, the measurement as text, a `viewport` box with 12 pixels of margin, and a `page` box in document coordinates. The viewport box is in the top-level viewport, even when the probes run inside a same-origin frame. Zoom on it with the browser tool. A pair of boxes far apart comes as two regions (`edge3a`, `edge3b`).

- `offscreen` means the box is fully outside the view, `clipped` partly outside. Both carry `scrollTo`. Scroll there, then call `regions()` again: viewport boxes are stale after a scroll.
- A top-level `warning` means a frame is transformed. Do not trust its boxes.

Screenshots from a browser extension are often scaled copies, not device pixels: a 1536 CSS pixel window at ratio 1.25 can come back 1523 pixels wide instead of 1920. Check the image width against `windowWidth` times `devicePixelRatio` before placing a box on a saved screenshot by hand.

## See another width

When the window cannot be made narrow enough, the width harness shows the page in a same-origin frame of the wanted size. It is temporary instrumentation: follow the run's authorization for it.

1. Open a same-origin document that is not the application, such as a static asset or a 404 page. When hosting a file is authorized, [width-harness.html](../assets/width-harness.html) can serve instead. Do not leave it deployed: it frames any same-origin path given in its query string.
2. Evaluate `width-harness.js`, then `visual-probes.js`, in that outer page.
3. `await widthHarness.open('/path', { width: 390 })`. Check `title`, `url`, `visibility`, and `warning` in the returned conditions: an error page or a login redirect loads like any page, a hidden tab can leave script-driven layout stale, and a classic scrollbar makes content lay out narrower than asked.
4. Change size with `await widthHarness.setWidth(px)`. Measure with `widthHarness.probes()`, which returns `visualProbes` installed inside the frame.

A desktop scrollbar inside the frame takes about 15 pixels on a long page, so a 320 pixel frame lays out content at 305 pixels; phones overlay their scrollbar. Each `open()`, `setWidth()`, and `conditions()` then sets `warning`. Pass `{ contentWidth: true }` to `open()` or `setWidth()` to widen the frame by the scrollbar: content lays out at the asked width, but media queries see the wider frame (`fidelityGaps` says by how much). The option stays on for later calls until one passes `contentWidth: false`, and a sweep then measures content widths. Check the warning again after each navigation: a short page has no scrollbar, a long one does.

Neither setting matches a phone exactly. Before reporting a finding that depends on a breakpoint, such as the height of a fixed bar or a label that changes with width, measure it both ways or on a page short enough to show no scrollbar, and report the setting with the finding.

Regions computed by the frame's probes are already in the outer viewport, so capture the outer page. `frameOffset()` gives the offset and scale for a box translated by hand.

Record `conditions().fidelityGaps` with the evidence: a desktop engine, no touch, unchanged hover and pointer media features, cookies and storage shared with the tab, and a scrollbar that may take part of the width (`actual.layoutWidth`). Each resize fires the application's resize handlers, which can send analytics or API calls.

Errors carry a `code`. `frame-refused` means the page forbids framing. `eval-blocked` means its content security policy forbids eval: evaluate `visual-probes.js` inside the frame with the automation tool. If the page navigates the top window to leave its frame, open it with `{ blockTopNavigation: true }` and record that the frame was sandboxed.

## Sweep widths

Sweep when a layout might break only between the widths usually checked, or before calling a responsive page clean. The sweep runs in the browser; only its summary reaches the explorer. It takes about 120 milliseconds per width.

Evaluate `width-sweep.js` in the harness page after `open()`, then:

```js
widthSweep.start({ min: 320, max: 1440, step: 40 });
widthSweep.status();   // poll until state is not "running"
widthSweep.result();
```

`await widthSweep.run(options)` does the same in one call when the tool has no time limit. Do not touch the harness while a sweep runs.

Read the summary in this order:

1. `status`, `complete`, and `warning`. When widths failed, the absence of findings proves nothing for them.
2. `scrollsSideways`: the width ranges where the page scrolls sideways. An overflow equal to the scrollbar width is the `100vw` case (see `scrollbar`).
3. `partial`: candidates present on only part of the range, narrowest ranges first. For each, `setWidth(representative.width)`, restore `representative.scroll`, zoom on its box, and look.
4. `always`: `{ count, listed }`, with one line per candidate present at every width (up to `maxAlways`). They need no sweep to study.
5. `breakpoints`: where the set of candidates changes most. Pick extra widths there.

Range edges are known only to the step. Rerun on a narrower range with `refine: true` for exact edges; `exact` is set only when proven, and `openStart` or `openEnd` means the candidate may extend past the swept range. When `truncated` appears, `detail(id)` and `at(width)` return the rest. Report the width range with each finding.

A candidate is identified across widths by its probe and its element description. Text that changes with width splits one element into two candidates, and identical siblings can merge into one. Check `detail(id)` before concluding from a range.

The sweep measures the page at its current scroll position. A control under a fixed bar at the end of a long page shows only when the page is scrolled to the bottom: run `coveredControls()` again there.

## Focus visibility

Programmatic `focus()` does not reliably show the focus indicator, so the key press comes from the browser tool.

1. Capture.
2. Press Tab with the real keyboard.
3. Capture again, then run `a11yProbes.focusState()` (evaluate `a11y-probes.js` after `visual-probes.js`).
4. Zoom on `expectChangeIn.css` in both captures and compare.

If nothing visible changes there, nothing marks the focus (WCAG 2.4.7). `focusState()` also reports the outline and box shadow as computed, and whether the element matches `:focus-visible`. If the Tab scrolled the page, the two captures differ everywhere and the check proves nothing: capture again at the new scroll position, moving focus away and back.

## Reflow at 320 CSS pixels

WCAG 1.4.10 asks that content at 320 CSS pixels wide needs no scrolling in two dimensions, except content that needs a two-dimensional layout.

```js
await widthHarness.open('/path', { width: 320 });
const report = a11yProbes.installIn(widthHarness.frame).reflow();
```

Evaluate `a11y-probes.js` in the outer page first. The report lists `offenders` (blocks that stick out sideways), `sideScrollers` (nested containers that scroll sideways), and `contentLoss` (text cut off with no way to reach it). `mayBeExempt` marks tables, media, code, and toolbars: it is a mark for the explorer to judge, not an excuse. `outcome` summarises, and `warning` appears when the measured width is not 320, which is the case with `contentWidth` on: run reflow with it off. `visualProbes.regions(report)` gives the boxes to zoom on.

Fixed-position elements are skipped, and the probe cannot know whether cut text is reachable another way, such as a tooltip or an expand control.
