// Width sweep: measures the page at many widths outside the model and returns a
// compact summary of what changes from one width to another. Responsive failures
// often exist on a narrow range of widths between the ones a person checks; the
// explorer reads the summary and visits only the widths that matter.
//
// Evaluate this file in the OUTER harness page, after visual-probes.js and
// width-harness.js, and after widthHarness.open(url, { width }) has loaded the
// page under test. It reads those globals when a sweep starts, not before.
//
// API (globalThis.widthSweep, frozen). Widths are integer CSS pixels, 1 to 10000.
//   run(options?) -> Promise<summary>
//       Sweeps and resolves with the summary. For Playwright or any tool that can wait.
//   start(options?) -> status
//       Returns at once and sweeps in the background. For a browser extension whose
//       JavaScript calls time out after a few seconds. Poll status(), then result().
//       Throws if a sweep is already running (code already-running).
//   status() -> { state, phase, processed, total, current, etaMs, refinement, errors, note, ... }
//       state: idle, running, done, incomplete (some widths failed), cancelled or failed
//       (no width measured, or the frame was lost). etaMs only while sweeping.
//       Do not call widthHarness.setWidth, setSize, open or reload while a sweep runs:
//       a width changed by someone else is reported as a width-changed error and that
//       width is dropped, but the sweep cannot tell who changed it.
//   result(caps?) -> summary of the last finished sweep. Throws while it still runs.
//       caps (maxPartial, maxAlways, maxRanges, maxSideways, maxBreakpoints, maxErrors)
//       replace the caps of the sweep, to list what the first call had to drop.
//   cancel() -> Promise<status>   stops after the width being measured; keeps what was measured.
//   detail(idOrSignature) -> one candidate in full: every range, every width it is present
//       at, its measurement and box at each, the widths where it is absent.
//   at(width) -> everything measured at one width: sideways scroll and every candidate.
//   defaults -> the default options; probeNames -> every probe that can be swept.
//
// Options (all optional):
//   min 320, max 1440, step 40   the grid; max is always sampled (at most 400 widths)
//   probes   names from probeNames. Default: horizontalOverflow, clippedContent,
//            overlappingText, coveredControls, unevenFill, nearMissEdges (what a width
//            change can affect). Width-independent probes (lowContrast, offScaleSpacing)
//            are available by name. Page-level sideways scroll is always measured.
//   root 'body'   selector of the region probed inside the frame
//   settleMs 100  quiet time after each resize
//   refine false, refineBudget 24   bisect range edges down to 1 px; the budget caps the
//            extra measurements (sideways scroll edges first, then the widest gaps)
//   maxPartial 15, maxAlways 10, maxRanges 4, maxSideways 6, maxBreakpoints 5, maxErrors 5
//
// Summary: { status, complete, warning?, durationMs, analysisMs, msPerWidth, visibility,
//   sampled, scrollsSideways, scrollbar, partial, always, breakpoints, errors, restored,
//   conditions, fidelityGaps, truncated?, error?, note }
//   complete         every width of the grid was measured. When false, warning says why:
//                    absence of findings proves nothing for the widths that are missing.
//   visibility       'hidden' if the tab was hidden at the start or at any measurement:
//                    measurements can then be stale; show the tab and rerun.
//   scrollbar        { minPx, maxPx, nonZero: ranges }: widths where a classic scrollbar
//                    takes room. A sideways overflow equal to maxPx is the 100vw case.
//   restored         { width, applied, settled }: the original width was set, and layout settled.
//   scrollsSideways  ranges where the page scrolls sideways, with the worst overflow
//   partial          candidates on part of the range, narrowest first: ranges, and a
//                    representative width, box and frame scroll to go to and crop
//   always           candidates present at every width: count and one line each
//   breakpoints      grid gaps where the candidate set changes most
//   truncated        only when something was dropped: how many, and how to get it
// A range lists measured widths where the candidate was present. Unless exact is true,
// the real edge lies between the range and the next measured width outside it. A range
// touching the first or last measured width has openStart or openEnd: the candidate may
// exist beyond the swept range. exact is set (with refine) only when every closed edge
// has a measured neighbour 1 px away.
//
// A candidate is identified across widths by its probe and element descriptions,
// without coordinates or measured values. Known limits, until the probes give a DOM path:
//   - the description embeds the first 40 characters of text and two classes, so text that
//     changes with the width splits one element into two candidates;
//   - identical descriptions in one probe result are numbered by order among the reported
//     entries, so identical elements that are reported at different widths can merge.
// Refinement assumes one flip inside a gap.
// Boxes are viewport-relative: restore representative.scroll before cropping. The sweep
// never scrolls the page. The frame width is restored when the sweep ends, fails or is
// cancelled. A failure at one width goes to errors and the sweep goes on; the frame
// leaving the page under test (navigated-away) ends it and keeps the widths measured.
//
// Errors are Error objects named WidthSweepError with a code: harness-missing,
// probes-missing, not-open, navigated-away, invalid-range, invalid-option,
// already-running, not-finished, no-sweep, unknown-candidate, not-measured. Harness codes
// eval-blocked, frame-loading and probes-failed pass through from probes(). One width can
// fail with width-changed, not-measurable or a probe error; those are listed in errors.
// Evaluating this script again keeps the running sweep: the session lives outside the copy.

(function installWidthSweep() {
  const MAX_WIDTH = 10000;
  const MAX_SAMPLES = 400;
  const LABEL_MAX = 90;
  const ERROR_MAX = 200;
  const FATAL = new Set(['navigated-away', 'not-open']);
  const PREFLIGHT_CODES = new Set(['not-open', 'navigated-away', 'eval-blocked', 'frame-loading', 'probes-failed', 'probes-missing']);
  const HOLDER_KEY = '__widthSweepHolder';
  const NOTE = 'A range lists measured widths where the candidate was present; unless exact is true the real edge lies between it and the next measured width outside it. Boxes are viewport-relative in the frame: restore representative.scroll before cropping. Candidates are identified by description: text that changes with width splits one element in two, and identical elements reported at different widths can merge.';
  const BUSY_NOTE = 'do not call widthHarness.setWidth, setSize, open or reload while the sweep runs';
  const DEFAULTS = Object.freeze({
    min: 320, max: 1440, step: 40, root: 'body', settleMs: 100, refine: false, refineBudget: 24,
    probes: Object.freeze(['horizontalOverflow', 'clippedContent', 'overlappingText', 'coveredControls', 'unevenFill', 'nearMissEdges']),
    maxPartial: 15, maxAlways: 10, maxRanges: 4, maxSideways: 6, maxBreakpoints: 5, maxErrors: 5,
  });
  const CAP_NAMES = ['maxPartial', 'maxAlways', 'maxRanges', 'maxSideways', 'maxBreakpoints', 'maxErrors'];

  const fail = (code, message) => Object.assign(new Error(`widthSweep: ${message}`), { name: 'WidthSweepError', code });

  const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 3)}...` : text);
  const now = () => Date.now();
  // The session lives outside this copy, so evaluating the script again adopts it.
  const holder = globalThis[HOLDER_KEY] || Object.defineProperty(globalThis, HOLDER_KEY, { value: { session: null } })[HOLDER_KEY];

  // ---- What each probe contributes ------------------------------------------
  // parts: descriptions that identify the candidate; value: number to compare across
  // widths; worst: which end of the values is the worst case.

  const stripCoords = (text) => String(text).replace(/ @-?\d+/g, '');
  const boxOf = (raw) => {
    const boxes = raw.boxes || (raw.box ? [raw.box] : []);
    if (!boxes.length) return null;
    return [Math.min(...boxes.map((b) => b[0])), Math.min(...boxes.map((b) => b[1])),
      Math.max(...boxes.map((b) => b[2])), Math.max(...boxes.map((b) => b[3]))];
  };
  const areaOf = (size) => size.split('x').map(Number).reduce((a, b) => a * b, 1);

  // Each probe: run(probes, root, overflow) lists raw entries; parts identify, value compares.
  const extractor = (run, parts, value, text, worst = 'max') => ({ run, parts, value, text, worst });
  const EXTRACTORS = {
    horizontalOverflow: extractor((p, root, overflow) => overflow.offenders || [], (e) => [e.element], (e) => e.right, (e) => `spans ${e.left} to ${e.right}`),
    clippedContent: extractor((p, root) => p.clippedContent(root), (e) => [e.element], (e) => e.hiddenWidth + e.hiddenHeight, (e) => `hidden ${e.hiddenWidth}x${e.hiddenHeight}px`),
    overlappingText: extractor((p, root) => p.overlappingText(root), (e) => [e.first, e.second], (e) => areaOf(e.overlap), (e) => `overlap ${e.overlap}`),
    coveredControls: extractor((p, root) => p.coveredControls(root), (e) => [e.control, e.coveredBy], () => 1, (e) => `covered by ${e.coveredBy}`),
    unevenFill: extractor((p, root) => p.unevenFill(root), (e) => [e.container, e.item], (e) => e.emptyLeft + e.emptyRight, (e) => `empty ${e.emptyLeft} left, ${e.emptyRight} right`),
    nearMissEdges: extractor((p, root) => p.nearMissEdges(root), (e) => [e.first, e.second, e.side], (e) => e.gap, (e) => `${e.side} edges ${e.gap}px apart`, 'min'),
    lowContrast: extractor((p, root) => p.lowContrast(root).low, (e) => [e.element], (e) => e.ratio, (e) => `ratio ${e.ratio} (needs ${e.required})`, 'min'),
    offScaleSpacing: extractor((p, root) => p.offScaleSpacing(root), (e) => [e.element, e.prop], (e) => e.px, (e) => `${e.prop} ${e.px}px`),
  };
  const PROBE_NAMES = Object.freeze(Object.keys(EXTRACTORS));

  // ---- Options ---------------------------------------------------------------

  const integerOption = (value, fallback, label, max = Infinity) => {
    if (value === undefined) return fallback;
    if (!Number.isInteger(value) || value < 0 || value > max) {
      throw fail('invalid-option', `${label} must be an integer from 0 to ${max}, got ${String(value)}`);
    }
    return value;
  };

  const gridOf = (min, max, step) => {
    const grid = [];
    for (let width = min; width < max; width += step) grid.push(width);
    return [...grid, max];
  };

  const resolveRange = (options) => {
    const range = {
      min: options.min === undefined ? DEFAULTS.min : options.min,
      max: options.max === undefined ? DEFAULTS.max : options.max,
      step: options.step === undefined ? DEFAULTS.step : options.step,
    };
    Object.entries(range).forEach(([label, value]) => {
      if (!Number.isInteger(value) || value < 1 || value > MAX_WIDTH) {
        throw fail('invalid-range', `${label} must be an integer from 1 to ${MAX_WIDTH} CSS pixels, got ${String(value)}`);
      }
    });
    if (range.min > range.max) throw fail('invalid-range', `min (${range.min}) is above max (${range.max})`);
    const count = Math.ceil((range.max - range.min) / range.step) + 1;
    if (count > MAX_SAMPLES) throw fail('invalid-range', `${count} widths is too many (limit ${MAX_SAMPLES}); raise step or narrow min and max`);
    return { ...range, grid: gridOf(range.min, range.max, range.step) };
  };

  const resolveProbes = (names) => {
    if (names === undefined) return DEFAULTS.probes;
    const unknown = Array.isArray(names) ? names.filter((name) => !PROBE_NAMES.includes(name)) : [String(names)];
    if (unknown.length || !Array.isArray(names)) {
      throw fail('invalid-option', `unknown probes ${unknown.join(', ')}; choose from ${PROBE_NAMES.join(', ')}`);
    }
    return [...new Set(names)];
  };

  const resolveCaps = (options, base) => Object.fromEntries(
    CAP_NAMES.map((name) => [name, integerOption(options[name], base[name], name)]),
  );

  const asOptions = (input) => {
    if (input === undefined) return {};
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw fail('invalid-option', 'options must be an object such as { min: 320, max: 800, step: 60 }');
    }
    return input;
  };

  const normalize = (input) => {
    const options = asOptions(input);
    if (options.root !== undefined && (typeof options.root !== 'string' || !options.root)) {
      throw fail('invalid-option', 'root must be a CSS selector string');
    }
    return Object.freeze({
      ...resolveRange(options),
      probes: resolveProbes(options.probes),
      root: options.root || DEFAULTS.root,
      settleMs: integerOption(options.settleMs, DEFAULTS.settleMs, 'settleMs', 60000),
      refine: Boolean(options.refine),
      refineBudget: integerOption(options.refineBudget, DEFAULTS.refineBudget, 'refineBudget', MAX_SAMPLES),
      ...resolveCaps(options, DEFAULTS),
    });
  };

  const checkRoot = (harness, root) => {
    const doc = frameDocument(harness);
    if (!doc) throw fail('navigated-away', 'the frame is not readable; call widthHarness.open(url, { width }) again');
    let found;
    try {
      found = doc.querySelector(root);
    } catch (error) {
      throw fail('invalid-option', `root "${root}" is not a valid CSS selector`);
    }
    if (!found) throw fail('invalid-option', `root "${root}" matches nothing in the page under test`);
  };

  // Everything that must be true before a sweep starts, with a message that says what to do.
  const preflight = (config) => {
    const harness = globalThis.widthHarness;
    if (!harness) throw fail('harness-missing', 'widthHarness is not defined in this page; evaluate width-harness.js here and call widthHarness.open(url, { width }) first');
    if (!globalThis.visualProbes) throw fail('probes-missing', 'visualProbes is not defined in this page; evaluate visual-probes.js here first');
    let conditions;
    try {
      conditions = harness.conditions();
      harness.probes();
    } catch (error) {
      throw fail(PREFLIGHT_CODES.has(error.code) ? error.code : 'probes-failed', String(error.message).replace(/^widthHarness: /, ''));
    }
    checkRoot(harness, config.root);
    return { harness, conditions };
  };

  // ---- Measuring one width ---------------------------------------------------

  const withSignatures = (entries) => {
    const counts = new Map();
    return entries.map(({ base, ...rest }) => {
      const seen = (counts.get(base) || 0) + 1;
      counts.set(base, seen);
      return { signature: seen === 1 ? base : `${base}#${seen}`, ...rest };
    });
  };

  const entriesOf = (probes, config, overflow) => withSignatures(config.probes.flatMap((name) => {
    const spec = EXTRACTORS[name];
    return spec.run(probes, config.root, overflow).map((raw) => {
      const parts = spec.parts(raw).map(stripCoords);
      return {
        probe: name,
        base: `${name}|${parts.join('|')}`,
        label: clip(parts.join(' | '), LABEL_MAX),
        value: spec.value(raw),
        text: spec.text(raw),
        box: boxOf(raw),
      };
    });
  }));

  const frameDocument = (harness) => {
    try {
      return harness.frame ? harness.frame.contentDocument : null;
    } catch (error) {
      return null;
    }
  };

  const assertSameDocument = (s, width) => {
    if (frameDocument(s.harness) !== s.document) {
      throw fail('navigated-away', `the frame left the page under test while measuring ${width}px; the sweep stops and keeps the widths already measured`);
    }
  };

  // After the probes ran: same document, and still the frame width the harness set. With
  // contentWidth on, that frame is wider than the content width by the scrollbar.
  const assertUnchanged = (s, width, frameWidth) => {
    assertSameDocument(s, width);
    const win = s.harness.frame.contentWindow;
    if (win.innerWidth !== frameWidth) {
      throw fail('width-changed', `the frame is ${win.innerWidth}px wide, not ${frameWidth}px: something else resized it while this width was measured, so it is dropped`);
    }
    return win;
  };

  const measureAt = async (s, width) => {
    const started = now();
    const applied = await s.harness.setWidth(width, { settleMs: s.config.settleMs });
    assertSameDocument(s, width);
    const probes = s.harness.probes();
    const overflow = probes.horizontalOverflow();
    if (overflow.measurable === false) throw fail('not-measurable', overflow.reason);
    const entries = entriesOf(probes, s.config, overflow);
    const win = assertUnchanged(s, width, applied.actual.width);
    return Object.freeze({
      width,
      scrolls: overflow.pageScrollsSideways,
      overflowBy: Math.max(0, overflow.pageScrollWidth - overflow.viewportWidth),
      scrollbar: Math.max(0, win.innerWidth - overflow.viewportWidth),
      scroll: { x: win.scrollX, y: win.scrollY },
      visibility: document.visibilityState,
      entries,
      sigs: new Set(entries.map((entry) => entry.signature)),
      ms: now() - started,
    });
  };

  const errorInfo = (error, width) => ({
    width,
    code: error.code || 'probe-failed',
    message: clip(String(error.message), ERROR_MAX),
  });

  // A failure at one width is recorded and the sweep goes on; losing the frame ends it.
  const attempt = async (s, width) => {
    try {
      s.measurements.set(width, await measureAt(s, width));
    } catch (error) {
      if (FATAL.has(error.code)) throw error;
      s.errors.push(errorInfo(error, width));
    }
  };

  // ---- Analysis --------------------------------------------------------------

  const orderedOf = (s) => [...s.measurements.values()].sort((a, b) => a.width - b.width);

  const runsOf = (flags) => {
    const runs = [];
    let start = -1;
    flags.forEach((on, index) => {
      if (on && start < 0) start = index;
      if (!on && start >= 0) {
        runs.push([start, index - 1]);
        start = -1;
      }
    });
    return start >= 0 ? [...runs, [start, flags.length - 1]] : runs;
  };

  // Hits are in index order; a run is a stretch of consecutive indexes.
  const hitRuns = (hits) => {
    const runs = [];
    hits.forEach((hit) => {
      const last = runs[runs.length - 1];
      if (last && last[last.length - 1].index === hit.index - 1) last.push(hit);
      else runs.push([hit]);
    });
    return runs;
  };

  const proven = (ordered, index, direction) => {
    const next = ordered[index + direction];
    return Boolean(next) && Math.abs(ordered[index].width - next.width) === 1;
  };

  // openStart and openEnd: the run touches the swept range, so it may continue beyond it.
  // exact: every closed edge has a measured neighbour 1 px away.
  const rangeOf = (ordered, first, last, extra, refined) => {
    const openStart = first === 0;
    const openEnd = last === ordered.length - 1;
    return {
      from: ordered[first].width,
      to: ordered[last].width,
      samples: last - first + 1,
      ...extra,
      ...(openStart ? { openStart: true } : {}),
      ...(openEnd ? { openEnd: true } : {}),
      ...(refined ? { exact: !(openStart && openEnd) && (openStart || proven(ordered, first, -1)) && (openEnd || proven(ordered, last, 1)) } : {}),
    };
  };

  const valueRange = (entries) => {
    const sorted = [...entries].sort((a, b) => a.value - b.value);
    const low = sorted[0].text;
    const high = sorted[sorted.length - 1].text;
    return low === high ? low : `${low} to ${high}`;
  };

  const worstHit = (hits, mode) => hits.reduce((best, hit) => {
    if (!best) return hit;
    return (mode === 'min' ? hit.entry.value < best.entry.value : hit.entry.value > best.entry.value) ? hit : best;
  }, null);

  const groupHits = (ordered) => {
    const bySignature = new Map();
    ordered.forEach((measurement, index) => measurement.entries.forEach((entry) => {
      const known = bySignature.get(entry.signature) || { signature: entry.signature, probe: entry.probe, label: entry.label, hits: [] };
      known.hits.push({ index, width: measurement.width, entry });
      bySignature.set(entry.signature, known);
    }));
    return [...bySignature.values()];
  };

  const candidateOf = (group, ordered, refined) => {
    const ranges = hitRuns(group.hits).map((run) => rangeOf(
      ordered,
      run[0].index,
      run[run.length - 1].index,
      { measure: valueRange(run.map((hit) => hit.entry)) },
      refined,
    ));
    const worst = worstHit(group.hits, EXTRACTORS[group.probe].worst);
    return {
      signature: group.signature,
      probe: group.probe,
      label: group.label,
      always: group.hits.length === ordered.length,
      samples: group.hits.length,
      span: ranges.reduce((total, range) => total + range.to - range.from, 0),
      measure: valueRange(group.hits.map((hit) => hit.entry)),
      ranges,
      representative: { width: worst.width, box: worst.entry.box, measure: worst.entry.text, scroll: ordered[worst.index].scroll },
      hits: group.hits,
    };
  };

  const byNarrowest = (a, b) => a.span - b.span || a.samples - b.samples
    || a.ranges[0].from - b.ranges[0].from || a.signature.localeCompare(b.signature);

  const withIds = (list, prefix) => list.map((candidate, index) => ({ id: `${prefix}${index + 1}`, ...candidate }));

  const sidewaysRanges = (ordered, refined) => runsOf(ordered.map((m) => m.scrolls)).map(([first, last]) => rangeOf(
    ordered,
    first,
    last,
    { maxOverflowPx: Math.max(...ordered.slice(first, last + 1).map((m) => m.overflowBy)) },
    refined,
  ));

  const scrollbarOf = (ordered) => ({
    minPx: ordered.length ? Math.min(...ordered.map((m) => m.scrollbar)) : 0,
    maxPx: ordered.length ? Math.max(...ordered.map((m) => m.scrollbar)) : 0,
    nonZero: runsOf(ordered.map((m) => m.scrollbar > 0)).map(([first, last]) => ({ from: ordered[first].width, to: ordered[last].width })),
  });

  const breakpointsOf = (grid) => grid.slice(0, -1).map((a, index) => {
    const b = grid[index + 1];
    const appeared = [...b.sigs].filter((sig) => !a.sigs.has(sig)).length;
    const disappeared = [...a.sigs].filter((sig) => !b.sigs.has(sig)).length;
    const sideways = a.scrolls === b.scrolls ? null : (b.scrolls ? 'starts' : 'stops');
    return { between: [a.width, b.width], appeared, disappeared, ...(sideways ? { sideways } : {}), changes: appeared + disappeared + (sideways ? 1 : 0) };
  }).filter((entry) => entry.changes > 0)
    .sort((x, y) => y.changes - x.changes || x.between[0] - y.between[0]);

  const EMPTY_ANALYSIS = Object.freeze({
    ordered: [], partial: [], always: [], byKey: new Map(), sideways: [], breakpoints: [], scrollbar: { minPx: 0, maxPx: 0, nonZero: [] }, analysisMs: 0,
  });

  const analyze = (s) => {
    const started = now();
    const ordered = orderedOf(s);
    const gridSet = new Set(s.grid);
    const candidates = groupHits(ordered).map((group) => candidateOf(group, ordered, s.config.refine));
    const partial = withIds(candidates.filter((c) => !c.always).sort(byNarrowest), 'p');
    const always = withIds(candidates.filter((c) => c.always), 'a');
    const byKey = new Map([...partial, ...always].flatMap((c) => [[c.id, c], [c.signature, c]]));
    return {
      ordered,
      partial,
      always,
      byKey,
      sideways: sidewaysRanges(ordered, s.config.refine),
      breakpoints: breakpointsOf(ordered.filter((m) => gridSet.has(m.width))),
      scrollbar: scrollbarOf(ordered),
      analysisMs: now() - started,
    };
  };

  // ---- Refinement by bisection ----------------------------------------------

  // Memoised: the signature sets of two measurements are compared once.
  const differs = (cache, a, b) => {
    const key = `${a.width}:${b.width}`;
    if (!cache.has(key)) cache.set(key, [...a.sigs].some((sig) => !b.sigs.has(sig)) || [...b.sigs].some((sig) => !a.sigs.has(sig)));
    return cache.get(key);
  };

  // Gaps worth bisecting; a gap whose midpoint already failed once cannot be refined.
  const gapsOf = (ordered, s) => ordered.slice(0, -1).flatMap((a, index) => {
    const b = ordered[index + 1];
    const sideways = a.scrolls !== b.scrolls;
    const unrefinable = b.width - a.width < 2 || s.failedMids.has(Math.floor((a.width + b.width) / 2));
    return !unrefinable && (sideways || differs(s.diffs, a, b)) ? [{ lo: a.width, hi: b.width, sideways }] : [];
  });

  // Sideways scroll edges first, then the widest gap, lowest width on a tie.
  const pickGap = (s) => gapsOf(orderedOf(s), s).sort((x, y) => Number(y.sideways) - Number(x.sideways)
    || (y.hi - y.lo) - (x.hi - x.lo) || x.lo - y.lo)[0];

  const refine = async (s) => {
    s.phase = 'refining';
    while (s.extra < s.config.refineBudget && !s.cancelRequested) {
      const gap = pickGap(s);
      if (!gap) return;
      const width = Math.floor((gap.lo + gap.hi) / 2);
      s.currentWidth = width;
      s.extra += 1;
      await attempt(s, width);
      if (!s.measurements.has(width)) s.failedMids.add(width);
    }
  };

  // ---- Summary ---------------------------------------------------------------

  const partialView = (candidate, maxRanges) => ({
    id: candidate.id,
    probe: candidate.probe,
    label: candidate.label,
    ranges: candidate.ranges.slice(0, maxRanges),
    ...(candidate.ranges.length > maxRanges ? { rangesDropped: candidate.ranges.length - maxRanges } : {}),
    representative: candidate.representative,
  });

  const alwaysLine = (c) => `${c.id} ${c.probe}: ${c.label} (${c.measure})`;

  const droppedNote = (total, shown, ids) => (total > shown
    ? `${total - shown} of ${total} not listed${ids ? ` (ids ${ids(shown + 1)} to ${ids(total)})` : ''}`
    : null);

  const truncationOf = (a, caps, errors) => {
    const notes = {
      partial: droppedNote(a.partial.length, caps.maxPartial, (n) => `p${n}`),
      always: droppedNote(a.always.length, caps.maxAlways, (n) => `a${n}`),
      scrollsSideways: droppedNote(a.sideways.length, caps.maxSideways),
      breakpoints: droppedNote(a.breakpoints.length, caps.maxBreakpoints),
      errors: droppedNote(errors.length, caps.maxErrors),
      ranges: a.partial.slice(0, caps.maxPartial).some((c) => c.ranges.length > caps.maxRanges)
        ? `some candidates list only their first ${caps.maxRanges} ranges (see rangesDropped)` : null,
    };
    const present = Object.fromEntries(Object.entries(notes).filter(([, note]) => note));
    return Object.keys(present).length
      ? { ...present, howToGetMore: 'widthSweep.result({ maxPartial: 40, maxAlways: 40, maxRanges: 20 }) lists more; widthSweep.detail("p4") returns one candidate with every range and width; widthSweep.at(640) returns everything measured at one width' }
      : null;
  };

  const measuredGrid = (s) => s.grid.filter((width) => s.measurements.has(width)).length;

  const sampledOf = (s, a) => ({
    count: measuredGrid(s),
    of: s.grid.length,
    first: s.grid[0],
    last: s.grid[s.grid.length - 1],
    step: s.config.step,
    refinementMeasurements: a.ordered.length - measuredGrid(s),
  });

  const isHidden = (s, a) => s.startVisibility === 'hidden' || a.ordered.some((m) => m.visibility === 'hidden');

  const warningsOf = (s, a) => {
    const measured = measuredGrid(s);
    const total = s.grid.length;
    const missing = total - measured;
    const proof = 'absence of findings proves nothing for the missing widths';
    return [
      missing > 0 && s.state === 'cancelled' ? `cancelled: ${measured} of ${total} widths measured; ${proof}.` : null,
      missing > 0 && s.error ? `stopped early (${s.error.code}): ${measured} of ${total} widths measured; ${proof}.` : null,
      missing > 0 && !s.error && s.state !== 'cancelled' ? `${missing} of ${total} widths failed: ${proof}.` : null,
      s.error && missing === 0 ? `stopped during refinement (${s.error.code}): edges may be coarse.` : null,
      isHidden(s, a) ? 'the tab was hidden: layout and measurements can be stale; show the tab and rerun.' : null,
    ].filter(Boolean);
  };

  const summarize = (s, caps) => {
    const a = s.analysis;
    const truncated = truncationOf(a, caps, s.errors);
    const total = a.ordered.reduce((sum, m) => sum + m.ms, 0);
    const warnings = warningsOf(s, a);
    return {
      status: s.state,
      complete: measuredGrid(s) === s.grid.length && !s.error,
      ...(warnings.length ? { warning: warnings.join(' ') } : {}),
      ...(s.error ? { error: s.error } : {}),
      durationMs: s.endedAt - s.startedAt,
      analysisMs: a.analysisMs,
      msPerWidth: a.ordered.length ? Math.round(total / a.ordered.length) : 0,
      visibility: isHidden(s, a) ? 'hidden' : 'visible',
      sampled: sampledOf(s, a),
      scrollsSideways: a.sideways.slice(0, caps.maxSideways),
      scrollbar: {
        ...a.scrollbar,
        ...(a.scrollbar.maxPx > 0 ? { note: 'a classic scrollbar takes this much width; a sideways overflow of exactly this size is the 100vw case' } : {}),
      },
      partial: a.partial.slice(0, caps.maxPartial).map((c) => partialView(c, caps.maxRanges)),
      always: { count: a.always.length, listed: a.always.slice(0, caps.maxAlways).map(alwaysLine) },
      breakpoints: a.breakpoints.slice(0, caps.maxBreakpoints),
      errors: s.errors.slice(0, caps.maxErrors),
      restored: s.restored,
      conditions: s.conditions,
      fidelityGaps: s.fidelityGaps,
      ...(truncated ? { truncated } : {}),
      note: NOTE,
    };
  };

  // ---- Sweep control ---------------------------------------------------------

  const appliedWidth = (harness) => (harness.frame ? harness.frame.clientWidth : null);

  // applied: the frame has the original width; settled: the harness confirmed the layout settled.
  const restore = async (s) => {
    const width = s.originalWidth;
    try {
      await s.harness.setWidth(width, { settleMs: s.config.settleMs });
      return { width, applied: true, settled: true };
    } catch (error) {
      return { width, applied: appliedWidth(s.harness) === width, settled: false, message: clip(String(error.message), ERROR_MAX) };
    }
  };

  const sweepGrid = async (s) => {
    for (const width of s.grid) {
      if (s.cancelRequested) return;
      s.currentWidth = width;
      await attempt(s, width);
      s.processed += 1;
    }
  };

  const outcomeOf = (s, cancelled) => {
    if (cancelled) return 'cancelled';
    if (!measuredGrid(s)) return 'failed';
    return measuredGrid(s) < s.grid.length ? 'incomplete' : 'done';
  };

  const execute = async (s) => {
    let outcome = 'failed';
    try {
      await sweepGrid(s);
      if (!s.cancelRequested && s.config.refine) await refine(s);
      outcome = outcomeOf(s, s.cancelRequested);
    } catch (error) {
      s.error = errorInfo(error, s.currentWidth);
    }
    s.phase = 'restoring';
    try {
      s.restored = await restore(s);
      s.analysis = analyze(s);
    } catch (error) {
      outcome = 'failed';
      s.error = s.error || errorInfo(error, s.currentWidth);
      s.analysis = EMPTY_ANALYSIS;
    } finally {
      s.endedAt = now();
      s.phase = 'finished';
      s.state = outcome;
    }
  };

  const createSession = (config, { harness, conditions }) => ({
    config,
    harness,
    grid: config.grid,
    document: frameDocument(harness),
    // With contentWidth on, setWidth takes the content width, not the wider frame's.
    originalWidth: conditions.contentWidth ? conditions.contentWidth.requested : conditions.requested.width,
    startVisibility: conditions.visibility || document.visibilityState,
    conditions: {
      url: conditions.url,
      ...(conditions.title ? { title: conditions.title } : {}),
      devicePixelRatio: conditions.devicePixelRatio,
      scrollbarWidth: conditions.actual.scrollbarWidth,
      probes: config.probes,
      root: config.root,
    },
    fidelityGaps: conditions.fidelityGaps,
    measurements: new Map(),
    diffs: new Map(),
    failedMids: new Set(),
    errors: [],
    state: 'running',
    phase: 'sweeping',
    processed: 0,
    extra: 0,
    currentWidth: null,
    cancelRequested: false,
    startedAt: now(),
    endedAt: null,
    error: null,
    restored: null,
    analysis: EMPTY_ANALYSIS,
    ended: null,
  });

  const statusOf = (s) => {
    if (!s) return { state: 'idle' };
    const elapsedMs = (s.endedAt || now()) - s.startedAt;
    const remaining = s.grid.length - s.processed;
    const sweeping = s.state === 'running' && s.phase === 'sweeping' && s.processed;
    return {
      state: s.state,
      phase: s.phase,
      processed: s.processed,
      total: s.grid.length,
      current: s.currentWidth,
      elapsedMs,
      ...(sweeping ? { etaMs: Math.round((elapsedMs / s.processed) * remaining) } : {}),
      refinement: { used: s.extra, budget: s.config.refine ? s.config.refineBudget : 0 },
      errors: s.errors.length,
      ...(s.error ? { error: s.error } : {}),
      ...(s.state === 'running' ? { note: BUSY_NOTE } : {}),
    };
  };

  const start = (options) => {
    if (holder.session && holder.session.state === 'running') {
      throw fail('already-running', 'a sweep is already running; read status(), wait for it to end or call cancel()');
    }
    const config = normalize(options);
    const created = createSession(config, preflight(config));
    holder.session = created;
    created.ended = execute(created).catch((error) => {
      created.error = created.error || errorInfo(error, created.currentWidth);
      created.endedAt = created.endedAt || now();
      created.state = 'failed';
    });
    return statusOf(created);
  };

  const run = async (options) => {
    start(options);
    const current = holder.session;
    await current.ended;
    return summarize(current, current.config);
  };

  const finished = (action) => {
    const s = holder.session;
    if (!s) throw fail('no-sweep', `no sweep has run; call start() or run() before ${action}`);
    if (s.state === 'running') throw fail('not-finished', `the sweep is still running (${s.processed} of ${s.grid.length} widths); poll status() and call ${action} when it is done`);
    return s;
  };

  const result = (caps) => {
    const s = finished('result()');
    return summarize(s, resolveCaps(asOptions(caps), s.config));
  };

  const cancel = async () => {
    const s = holder.session;
    if (!s || s.state !== 'running') return statusOf(s);
    s.cancelRequested = true;
    await s.ended;
    return statusOf(s);
  };

  const detail = (key) => {
    const s = finished('detail()');
    const found = s.analysis.byKey.get(key);
    if (!found) throw fail('unknown-candidate', `no candidate "${String(key)}"; use an id from result() such as p1 or a1, or a signature`);
    const present = new Set(found.hits.map((hit) => hit.width));
    const { hits, ...rest } = found;
    return {
      ...rest,
      presentAt: hits.map((hit) => ({ width: hit.width, measure: hit.entry.text, box: hit.entry.box })),
      absentAt: s.analysis.ordered.map((m) => m.width).filter((width) => !present.has(width)),
    };
  };

  const at = (width) => {
    const s = finished('at()');
    const found = s.measurements.get(width);
    if (!found) {
      const known = s.analysis.ordered.map((m) => m.width);
      throw fail('not-measured', `width ${String(width)} was not measured; measured widths: ${known.join(', ') || 'none'}`);
    }
    return {
      width,
      scrollsSideways: found.scrolls,
      overflowBy: found.overflowBy,
      scrollbar: found.scrollbar,
      scroll: found.scroll,
      candidates: found.entries.map((entry) => ({
        id: (s.analysis.byKey.get(entry.signature) || {}).id,
        probe: entry.probe,
        label: entry.label,
        measure: entry.text,
        box: entry.box,
      })),
    };
  };

  globalThis.widthSweep = Object.freeze({
    run,
    start,
    status: () => statusOf(holder.session),
    result,
    cancel,
    detail,
    at,
    defaults: DEFAULTS,
    probeNames: PROBE_NAMES,
  });
}());
