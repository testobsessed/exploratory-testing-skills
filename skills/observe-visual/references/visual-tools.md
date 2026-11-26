# Visual Tools

Load this reference when you need to zoom on a probe candidate, see the page at another width, compare two captures, or measure contrast, focus visibility, or reflow.

| Need | Tool | Runs |
|------|------|------|
| Zoom on a candidate | `visualProbes.regions()`, [crop-regions.py](../scripts/crop-regions.py) | page, shell |
| Phone or tablet width without resizing the window | [width-harness.js](../scripts/width-harness.js) | outer page |
| Defects that exist only on a range of widths | [width-sweep.js](../scripts/width-sweep.js) | outer page |
| What an action changed on screen | [diff-captures.py](../scripts/diff-captures.py) | shell |
| Contrast of text over an image or gradient | [pixel-contrast.py](../scripts/pixel-contrast.py) | shell |
| Focus visibility, reflow at 320 pixels | [a11y-probes.js](../scripts/a11y-probes.js) | page |

The in-page scripts are evaluated with the browser's JavaScript tool, return plain data, and change nothing on the page under test. The Python scripts need Python 3.9 and Pillow 10.1 or newer. They read PNG files, never modify them, write images to an output directory, and print one line of JSON. A failure is one `error:` line with exit code 2.

Boxes are `[x0, y0, x1, y1]`, with x1 and y1 excluded. The in-page tools give CSS pixels. The Python tools report image pixels, which are CSS pixels times `devicePixelRatio`. Read `warnings`, `dropped`, `truncated`, and `staleFiles` when a result carries them: no tool cuts its output silently, and none deletes files left by an earlier run.

## Zoom on a candidate

```js
const result = visualProbes.regions(await visualProbes.survey('main'));
```

The result is `{ devicePixelRatio, scroll, total, dropped, regions }`, with at most 30 regions unless `max` says otherwise. The noisiest probe is cut first, and `dropped` counts what was left out by probe. Pass one probe's result to see only that probe.

Each region has an `id`, the `probe`, a `label`, the measurement as text, a `viewport` box with 12 pixels of margin, and a `page` box in document coordinates. The viewport box is in the top-level viewport, even when the probes run inside a same-origin frame. A pair of boxes far apart comes as two regions (`edge3a`, `edge3b`).

- `offscreen` means the box is fully outside the view, `clipped` partly outside. Both carry `scrollTo`. Scroll there, then call `regions()` again: viewport boxes are stale after a scroll.
- A top-level `warning` means a frame is transformed. Do not trust its boxes.

With a browser tool that can zoom on a region, zoom on `viewport`. With saved screenshots:

```
python crop-regions.py shot.png --regions regions.json --out crops
```

It writes one zoomed crop per region and `overview.png` with numbered outlines, and prints an index. Use `--space page` for a full-page capture. The script cannot tell a viewport capture from a full-page one, so a wrong `--space` gives wrong crops below the first screen.

## See another width

When the window cannot be made narrow enough, the width harness shows the page in a same-origin frame of the wanted size. It is temporary instrumentation: follow the run's authorization for it.

1. Open a same-origin document that is not the application, such as a static asset or a 404 page. When hosting a file is authorized, [width-harness.html](../assets/width-harness.html) can serve instead. Do not leave it deployed: it frames any same-origin path given in its query string.
2. Evaluate `width-harness.js`, then `visual-probes.js`, in that outer page.
3. `await widthHarness.open('/path', { width: 390 })`. Check `title`, `url`, and `visibility` in the returned conditions: an error page or a login redirect loads like any page, and a hidden tab can leave script-driven layout stale.
4. Change size with `await widthHarness.setWidth(px)`. Measure with `widthHarness.probes()`, which returns `visualProbes` installed inside the frame.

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
4. `always`: candidates present at every width. They need no sweep to study.
5. `breakpoints`: where the set of candidates changes most. Pick extra widths there.

Range edges are known only to the step. Rerun on a narrower range with `refine: true` for exact edges; `exact` is set only when proven, and `openStart` or `openEnd` means the candidate may extend past the swept range. When `truncated` appears, `detail(id)` and `at(width)` return the rest. Report the width range with each finding.

A candidate is identified across widths by its probe and its element description. Text that changes with width splits one element into two candidates, and identical siblings can merge into one. Check `detail(id)` before concluding from a range.

## Compare two captures

```
python diff-captures.py before.png after.png --out diff
```

Take both captures at the same viewport and scroll position. Each `region-NN.png` shows before, after, and the difference side by side, zoomed. Open those instead of rereading two full screenshots. `--ignore x0,y0,x1,y1` (image pixels, repeatable) hides clocks, carets, and animations.

When the sizes differ, only the shared area is compared. `warnings` says so and `uncompared` lists the strips with a file for each: a page that grew taller shows its new content there, not in `regions`.

## Contrast from pixels

`lowContrast` lists text over an image, a gradient, or the browser's dark canvas under `unknownBackground`, without a verdict. To measure it, save the `lowContrast()` result (it carries the `origin` the script needs) and a screenshot at the same scroll position:

```
python pixel-contrast.py shot.png --entries lowcontrast.json --out crops
```

Each result has a verdict: `passes`, `below`, or `uncertain` with a `code` and a reason. `worstRatio` is the lowest ratio over the background sampled behind the text, `typicalRatio` the median, and `observedRatio` uses the text colour found in the pixels.

- Over flat backgrounds and smooth gradients the ratio is exact to about 0.02.
- Over thin lines, icons, photos near the threshold, or text rendered in another colour than declared (a filter, a blend mode), the tool answers `uncertain`. That is a prompt to look, not a result.
- One blind spot remains: a thin line close to the text colour that lies only under the letters reads as part of the text.

Open the crop before filing a contrast finding, and record the verdict's `code` when it is `uncertain`.

## Focus visibility

Programmatic `focus()` does not reliably show the focus indicator, so the key press comes from the browser tool.

1. Capture.
2. Press Tab with the real keyboard.
3. Capture again, then run `a11yProbes.focusState()` (evaluate `a11y-probes.js` after `visual-probes.js`).
4. `python diff-captures.py before.png after.png --out diff --expect-change-in <expectChangeIn.arg>`.

`expectedChange: false` means nothing visible marks the focus (WCAG 2.4.7). `focusState()` also reports the outline and box shadow as computed, and whether the element matches `:focus-visible`. If the Tab scrolled the page, the two captures differ everywhere and the check proves nothing: capture again at the new scroll position, moving focus away and back.

## Reflow at 320 CSS pixels

WCAG 1.4.10 asks that content at 320 CSS pixels wide needs no scrolling in two dimensions, except content that needs a two-dimensional layout.

```js
await widthHarness.open('/path', { width: 320 });
const report = a11yProbes.installIn(widthHarness.frame).reflow();
```

Evaluate `a11y-probes.js` in the outer page first. The report lists `offenders` (blocks that stick out sideways), `sideScrollers` (nested containers that scroll sideways), and `contentLoss` (text cut off with no way to reach it). `mayBeExempt` marks tables, media, code, and toolbars: it is a mark for the explorer to judge, not an excuse. `outcome` summarises, and `warning` appears when the measured width is not 320. `visualProbes.regions(report)` gives the boxes to zoom on.

Fixed-position elements are skipped, and the probe cannot know whether cut text is reachable another way, such as a tooltip or an expand control.
