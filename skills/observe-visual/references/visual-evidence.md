# Visual Evidence

Load this reference when measuring a rendered interface, choosing visual variations, or reporting a visual finding.

## Measure, then look

A model reading a screenshot reliably notices gross problems (missing content, broken images, obvious overlap) and often misses small ones: an edge 20 pixels short, a 2-pixel misalignment, a slightly wrong color. Rendered geometry gives those exactly. Use both:

1. **Measure** with the [probes](../scripts/visual-probes.js): evaluate the file in the page, then call `await visualProbes.survey('<selector>')` on the region under the charter. Call individual probes to follow a lead.
2. **Look** at a screenshot of the same state to catch what geometry cannot express: wrong icon, unreadable image text, visual hierarchy, a mismatch with the mockup.
3. **Confirm** each surprise with the other method. A near-miss edge gets an annotated or cropped screenshot; a suspicion from a screenshot gets a measurement. Every candidate carries its box, and `visualProbes.regions()` turns candidates into regions to zoom on: see [visual tools](visual-tools.md).

What the main probes catch:

- `nearMissEdges`: sibling boxes on the same surface whose edges miss each other by 1 to 32 pixels, such as two fields in a row with different heights;
- `unevenFill`: a grid or flex item whose visible box stops short of its track while a sibling fills its own, such as a control sized to its content next to a full-width field;
- `clippedContent`, `overlappingText`, `horizontalOverflow`: content cut off, covered, or pushing the page sideways;
- `coveredControls`: buttons and links whose centre sits under another element at the current scroll position, with the fixed or sticky layer that covers them. `hostWithoutBox` marks a cover that has no box of its own, such as a browser extension's overlay, the automation tool's included: confirm it with a real click;
- `lowContrast`: text below the WCAG AA minimum (4.5:1, or 3:1 for large text), computed from the text colour, inherited opacity, and the translucent backgrounds behind it; text over an image, a gradient, or the browser's own dark canvas is listed under `unknownBackground`, to judge on a zoomed screenshot. `visualProbes.contrastRatio(foreground, background)` checks two CSS colours by hand;
- `offScaleSpacing`: margins, paddings, and gaps outside the spacing scale;
- `styleVariants`: instances of one component that render differently.

Probe results are candidates, not findings. `nearMissEdges` also reports boxes offset by design and overlapping layers; `clippedContent` also reports intended scroll regions (marked `scrolls`); `coveredControls` reports content passing under a fixed bar mid-scroll, which matters only when the control stays covered at every scroll position; `offScaleSpacing` uses a default 4-pixel-based scale unless the project's scale is supplied. Screen-reader-only elements, identical stacked text layers, line boxes that merely touch, and status dots or small icons are skipped. Use the oracle and the screenshot to decide which candidates matter.

Measure in a visible tab. A hidden or background tab can report a viewport 0 pixels wide; `settle()` warns when that happens.

When the browser window cannot be made narrow enough, use the width harness: it shows the page in a same-origin frame of the wanted size and installs the probes inside it. The frame shares cookies and storage with the tab; record the fidelity gaps it reports (desktop browser, no touch, a classic scrollbar may narrow the layout). The same harness carries the width sweep, which finds defects that exist only on a range of widths without spending a session per width. Both are described in [visual tools](visual-tools.md), with the capture diff and the measured checks for contrast over images, focus visibility, and reflow.

The probes only read the page. Injecting a third-party script such as axe-core for contrast checks adds code to the page under test; treat it as temporary instrumentation and follow the run's authorization for it.

## Control the rendering conditions

Rendering depends on more than the input data. Record the conditions with each measurement or screenshot, and let `visualProbes.settle()` wait for fonts and a quiet frame before measuring:

- viewport width and height, device pixel ratio, browser and engine;
- zoom level and default font size;
- color scheme, theme, and reduced motion preference;
- locale, language, and loaded fonts;
- the application state shown, and how it was reached.

Device emulation in a desktop browser approximates a phone; it does not reproduce a real device's fonts, safe areas, or on-screen keyboard. State that fidelity gap when it could change the conclusion.

## Visual variables

Vary one condition at a time around the current question, then combine after finding a signal:

- widths: the narrowest supported (often 320 or 375), each breakpoint and one pixel either side, a wide desktop;
- zoom at 200% and a larger default font size;
- light and dark themes, high contrast or forced colors when supported;
- text length: empty, one character, very long words, long translations, names with accents or apostrophes;
- numeric extremes: 0, 100%, negative values, very large numbers, many decimals;
- counts: none, one, many, and more items than the space allows;
- states: loading, empty, error, disabled, hover, focus, selected, and the transition between them;
- slow or failed font and image loading.

## Evidence for a visual finding

Keep, in the session log or linked from it:

- the screenshot of the affected region, cropped or annotated so the problem is visible without explanation;
- the probe output or measured values (for example, two right edges at 540 and 567 px);
- the rendering conditions above;
- the oracle and its source.

State the strength of the claim with the terms in [behavioral evidence](../../observe-behavior/references/behavioral-evidence.md). A visual problem seen once at one width is observed; seen again under the same conditions it is reproduced. Note the widths and themes where it does not occur, since that bounds the finding.
