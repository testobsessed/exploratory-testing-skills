// Checks the rectangles the probes return and visualProbes.regions().
// Fixtures use absolute positioning so every expected rectangle is exact.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { PROBES_PATH, evaluateFile, startSession } from './helpers/browser.mjs';

let session;

before(async () => {
  session = await startSession();
});

after(async () => {
  await session.close();
});

const open = async (fixture, context = session.context) => {
  const page = await context.newPage();
  await page.goto(`${session.origin}/tests/fixtures/${fixture}`);
  await evaluateFile(page, PROBES_PATH);
  return page;
};

const withPage = (fixture, body) => async () => {
  const page = await open(fixture);
  try {
    await body(page);
  } finally {
    await page.close();
  }
};

// ---- Rectangles in probe results -------------------------------------------

test('nearMissEdges returns both rectangles of the pair', withPage('regions-basic.html', async (page) => {
  const result = await page.evaluate(() => globalThis.visualProbes.nearMissEdges('#edges'));
  assert.equal(result.length, 1);
  assert.equal(result[0].side, 'bottom');
  assert.equal(result[0].gap, 6);
  assert.deepEqual(result[0].boxes, [[20, 20, 120, 70], [140, 20, 240, 76]]);
}));

test('single-element probes return a box', withPage('regions-basic.html', async (page) => {
  const probes = await page.evaluate(() => ({
    clipped: globalThis.visualProbes.clippedContent('#clip'),
    contrast: globalThis.visualProbes.lowContrast('#contrast'),
    covered: globalThis.visualProbes.coveredControls('#cover'),
    spacing: globalThis.visualProbes.offScaleSpacing('#spacing'),
  }));
  assert.deepEqual(probes.clipped[0].box, [20, 120, 120, 140]);
  assert.deepEqual(probes.contrast.low[0].box, [300, 120, 500, 150]);
  assert.deepEqual(probes.contrast.unknownBackground[0].box, [300, 170, 500, 200]);
  assert.deepEqual(probes.covered[0].box, [20, 400, 120, 430]);
  assert.deepEqual(probes.spacing[0].box, [20, 500, 120, 540]);
}));

test('overlappingText returns both rectangles', withPage('regions-basic.html', async (page) => {
  const result = await page.evaluate(() => globalThis.visualProbes.overlappingText('#overlap'));
  assert.deepEqual(result[0].boxes, [[20, 300, 140, 320], [80, 310, 200, 330]]);
}));

test('existing fields keep their meaning next to the new ones', withPage('regions-basic.html', async (page) => {
  const [edges, spacing] = await page.evaluate(() => [
    globalThis.visualProbes.nearMissEdges('#edges'),
    globalThis.visualProbes.offScaleSpacing('#spacing'),
  ]);
  assert.match(edges[0].first, /^div#ea @70$/);
  const left = spacing.find((entry) => entry.prop === 'paddingLeft');
  assert.equal(left.px, 13);
}));

// ---- regions() --------------------------------------------------------------

test('regions() maps a pair to the union of both rectangles plus the margin', withPage('regions-basic.html', async (page) => {
  const result = await page.evaluate(() => globalThis.visualProbes.regions(globalThis.visualProbes.nearMissEdges('#edges')));
  const { regions } = result;
  assert.deepEqual(Object.keys(result), ['devicePixelRatio', 'windowWidth', 'viewportWidth', 'scroll', 'total', 'dropped', 'regions']);
  assert.equal(result.devicePixelRatio, 1);
  assert.deepEqual(result.scroll, { x: 0, y: 0 });
  assert.equal(result.total, 1);
  assert.deepEqual(result.dropped, { count: 0, byProbe: {} });
  assert.equal(regions.length, 1);
  assert.deepEqual(regions[0], {
    id: 'edge1',
    probe: 'nearMissEdges',
    label: regions[0].label,
    measure: 'bottom edges 6px apart',
    viewport: [8, 8, 252, 88],
    page: [8, 8, 252, 88],
  });
  assert.match(regions[0].label, /div#ea/);
  assert.match(regions[0].label, /div#eb/);
}));

test('regions() honours the margin option, including zero', withPage('regions-basic.html', async (page) => {
  const [zero, wide] = await page.evaluate(() => {
    const result = globalThis.visualProbes.offScaleSpacing('#spacing');
    return [
      globalThis.visualProbes.regions(result, { margin: 0 }).regions[0].viewport,
      globalThis.visualProbes.regions(result, { margin: 20 }).regions[0].viewport,
    ];
  });
  assert.deepEqual(zero, [20, 500, 120, 540]);
  assert.deepEqual(wide, [0, 480, 140, 560]);
}));

test('regions() splits lowContrast into low and unknown background, and reads one probe result', withPage('regions-basic.html', async (page) => {
  const { regions } = await page.evaluate(() => globalThis.visualProbes.regions(globalThis.visualProbes.lowContrast('#contrast')));
  assert.deepEqual(regions.map((r) => [r.id, r.probe]), [['contrast1', 'lowContrast'], ['bg1', 'lowContrast']]);
  assert.match(regions[0].measure, /^ratio 1\.\d+ \(needs 4\.5\)$/);
  assert.match(regions[1].measure, /gradient/);
}));

test('regions() reads a bare horizontalOverflow result', withPage('regions-scroll.html', async (page) => {
  const { regions } = await page.evaluate(() => globalThis.visualProbes.regions(globalThis.visualProbes.horizontalOverflow()));
  assert.equal(regions.length, 1);
  assert.equal(regions[0].probe, 'horizontalOverflow');
  assert.match(regions[0].label, /side/);
}));

test('regions() on a survey keeps probe order, then top to bottom, and honours max', withPage('regions-basic.html', async (page) => {
  const [all, capped] = await page.evaluate(async () => {
    const survey = await globalThis.visualProbes.survey('body', { settleMs: 0 });
    return [globalThis.visualProbes.regions(survey, { max: Infinity }).regions, globalThis.visualProbes.regions(survey, { max: 3 })];
  });
  const order = ['nearMissEdges', 'unevenFill', 'clippedContent', 'horizontalOverflow', 'overlappingText',
    'coveredControls', 'lowContrast', 'offScaleSpacing'];
  const probeIndexes = all.map((r) => order.indexOf(r.probe));
  assert.ok(probeIndexes.every((i) => i >= 0), 'only known probes');
  assert.deepEqual(probeIndexes, [...probeIndexes].sort((a, b) => a - b));
  all.forEach((region, i) => {
    const previous = all[i - 1];
    const sameGroup = previous && previous.probe === region.probe && previous.id.replace(/\d+$/, '') === region.id.replace(/\d+$/, '');
    if (sameGroup) assert.ok(previous.page[1] <= region.page[1], 'top to bottom within a probe');
  });
  for (const probe of ['nearMissEdges', 'clippedContent', 'overlappingText', 'coveredControls', 'lowContrast', 'offScaleSpacing']) {
    // A candidate with the same box as another is merged into it and listed in `also`.
    assert.ok(all.some((r) => r.probe === probe || (r.also || []).some((note) => note.startsWith(`${probe}:`))), `survey regions include ${probe}`);
  }
  assert.deepEqual(capped.regions, all.slice(0, 3));
  assert.equal(capped.total, all.length);
  assert.equal(capped.dropped.count, all.length - 3);
  assert.equal(Object.values(capped.dropped.byProbe).reduce((a, b) => a + b, 0), all.length - 3);
  assert.equal(new Set(all.map((r) => r.id)).size, all.length, 'ids are unique');
}));

test('regions() dedupes regions that are the same box and notes the other probe', withPage('regions-basic.html', async (page) => {
  const { regions } = await page.evaluate(() => {
    const entry = globalThis.visualProbes.offScaleSpacing('#spacing')[0];
    const result = { offScaleSpacing: [entry, { ...entry, prop: 'marginTop', px: 7 }], clippedContent: [{ ...entry, hiddenWidth: 1, hiddenHeight: 0 }] };
    return globalThis.visualProbes.regions(result, { margin: 0 });
  });
  assert.equal(regions.length, 1);
  assert.equal(regions[0].probe, 'clippedContent');
  assert.equal(regions[0].also.length, 1);
  assert.match(regions[0].also[0], /^offScaleSpacing: paddingRight 13px, marginTop 7px$/);
}));

test('regions() returns an empty list for a clean result and rejects non-results', withPage('regions-basic.html', async (page) => {
  const [empty, error] = await page.evaluate(() => {
    let message = '';
    try {
      globalThis.visualProbes.regions(null);
    } catch (e) {
      message = e.message;
    }
    return [globalThis.visualProbes.regions([]).regions, message];
  });
  assert.deepEqual(empty, []);
  assert.match(error, /visualProbes\.regions/);
}));

test('regions() does not mutate its input', withPage('regions-basic.html', async (page) => {
  const same = await page.evaluate(() => {
    const result = globalThis.visualProbes.offScaleSpacing('#spacing');
    const before = JSON.stringify(result);
    globalThis.visualProbes.regions(result);
    return before === JSON.stringify(result);
  });
  assert.ok(same);
}));

// ---- Scroll, off-screen, devicePixelRatio ------------------------------------

test('regions() flags a region below the fold and gives the scroll that shows it', withPage('regions-scroll.html', async (page) => {
  const { regions } = await page.evaluate(() => globalThis.visualProbes.regions(globalThis.visualProbes.offScaleSpacing('body')));
  const byLabel = (name) => regions.find((r) => r.label.includes(name));
  const top = byLabel('div#top');
  assert.equal(top.offscreen, undefined);
  assert.equal(top.scrollTo, undefined);
  const far = byLabel('div#far');
  assert.deepEqual(far.viewport, [88, 1488, 312, 1552]);
  assert.deepEqual(far.page, [88, 1488, 312, 1552]);
  assert.equal(far.offscreen, true);
  assert.deepEqual(far.scrollTo, { x: 0, y: 1120 });
  const side = byLabel('div#side');
  assert.equal(side.offscreen, true);
  assert.deepEqual(side.scrollTo, { x: 820, y: 0 });
}));

test('regions() separates viewport and document coordinates after scrolling', withPage('regions-scroll.html', async (page) => {
  const { regions } = await page.evaluate(() => {
    window.scrollTo(0, 1300);
    return globalThis.visualProbes.regions(globalThis.visualProbes.offScaleSpacing('body'));
  });
  const far = regions.find((r) => r.label.includes('div#far'));
  assert.deepEqual(far.viewport, [88, 188, 312, 252]);
  assert.deepEqual(far.page, [88, 1488, 312, 1552]);
  assert.equal(far.offscreen, undefined);
  const top = regions.find((r) => r.label.includes('div#top'));
  assert.equal(top.offscreen, true, 'scrolled away above the viewport');
  assert.deepEqual(top.scrollTo, { x: 0, y: 0 });
}));

test('regions() reports the devicePixelRatio of the page', async () => {
  const context = await session.browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  try {
    const page = await open('regions-basic.html', context);
    const result = await page.evaluate(() => globalThis.visualProbes.regions(globalThis.visualProbes.offScaleSpacing('#spacing')));
    assert.equal(result.devicePixelRatio, 2);
    assert.equal(result.regions[0].devicePixelRatio, undefined, 'the ratio is stated once');
    assert.deepEqual(result.regions[0].viewport, [8, 488, 132, 552], 'coordinates stay in CSS pixels');
  } finally {
    await context.close();
  }
});

// ---- Frames ------------------------------------------------------------------

test('regions() adds the frame offset, borders included, for probes running in an iframe', async () => {
  const page = await session.context.newPage();
  try {
    await page.goto(`${session.origin}/tests/fixtures/regions-frame.html`);
    const frame = page.frames().find((f) => f.name() === 'inner');
    await evaluateFile(frame, PROBES_PATH);
    const [spacing, { regions }] = await frame.evaluate(() => {
      const result = globalThis.visualProbes.offScaleSpacing('body');
      return [result, globalThis.visualProbes.regions(result)];
    });
    assert.deepEqual(spacing[0].box, [20, 30, 120, 70], 'probe boxes stay in the frame viewport');
    assert.equal(regions.length, 1);
    // frame at (100, 50) plus a 3 px border on each side
    assert.deepEqual(regions[0].viewport, [111, 71, 235, 135]);
    assert.deepEqual(regions[0].page, [111, 71, 235, 135]);
  } finally {
    await page.close();
  }
});

test('regions() in an iframe accounts for the scroll of the top page', async () => {
  const page = await session.context.newPage();
  try {
    await page.setViewportSize({ width: 1280, height: 200 });
    await page.goto(`${session.origin}/tests/fixtures/regions-frame.html`);
    const frame = page.frames().find((f) => f.name() === 'inner');
    await evaluateFile(frame, PROBES_PATH);
    const { regions } = await frame.evaluate(() => {
      window.top.scrollTo(0, 40);
      return globalThis.visualProbes.regions(globalThis.visualProbes.offScaleSpacing('body'));
    });
    assert.deepEqual(regions[0].viewport, [111, 31, 235, 95]);
    assert.deepEqual(regions[0].page, [111, 71, 235, 135]);
  } finally {
    await page.close();
  }
});

// ---- Review fixes ---------------------------------------------------------------

// A synthetic probe result: `count` off-scale spacing entries, each with its own box.
const SYNTHETIC = `(count, extra = {}) => ({
  offScaleSpacing: Array.from({ length: count }, (_, i) => ({
    element: 'div#n' + i, box: [10 + (i % 50) * 20, 10 + Math.floor(i / 50) * 20, 25 + (i % 50) * 20, 25 + Math.floor(i / 50) * 20], prop: 'paddingLeft', px: 13,
  })),
  ...extra,
})`;
const synthetic = (page, count, options = {}, extra = '{}') => page.evaluate(
  ([make, n, opts, more]) => globalThis.visualProbes.regions(eval(make)(n, eval(`(${more})`)), opts),
  [SYNTHETIC, count, options, extra],
);

test('regions() caps the list at 30 by default and says what it cut', withPage('regions-basic.html', async (page) => {
  const result = await synthetic(page, 100);
  assert.equal(result.regions.length, 30);
  assert.equal(result.total, 100);
  assert.deepEqual(result.dropped, { count: 70, byProbe: { offScaleSpacing: 70 } });
  const all = await synthetic(page, 100, { max: Infinity });
  assert.equal(all.regions.length, 100);
  assert.deepEqual(all.dropped, { count: 0, byProbe: {} });
}));

test('regions() cuts the noisiest probe (offScaleSpacing) first', withPage('regions-basic.html', async (page) => {
  const result = await synthetic(page, 5, { max: 2 }, `{ clippedContent: [{ element: 'div#c', box: [900, 600, 950, 640], hiddenWidth: 5, hiddenHeight: 0 }] }`);
  assert.deepEqual(result.regions.map((r) => r.probe), ['clippedContent', 'offScaleSpacing']);
  assert.deepEqual(result.dropped, { count: 4, byProbe: { offScaleSpacing: 4 } });
}));

test('regions() stays fast on thousands of candidates', withPage('regions-basic.html', async (page) => {
  const started = Date.now();
  const { elapsed, result } = await page.evaluate(([make]) => {
    const input = eval(make)(4000);
    const extra = Array.from({ length: 1500 }, (_, i) => ({ element: 'p#t' + i, box: [10 + (i % 40) * 30, 5, 30 + (i % 40) * 30, 25], hiddenWidth: 1, hiddenHeight: 1 }));
    const t0 = performance.now();
    const out = globalThis.visualProbes.regions({ ...input, clippedContent: extra }, { max: Infinity });
    return { elapsed: performance.now() - t0, result: { total: out.total, length: out.regions.length } };
  }, [SYNTHETIC]);
  assert.ok(elapsed < 2000, `regions() took ${elapsed} ms`);
  assert.ok(Date.now() - started < 8000);
  assert.ok(result.length > 3000 && result.length === result.total, JSON.stringify(result));
}));

test('regions() splits a pair of far-apart boxes into two strips and keeps close pairs whole', withPage('regions-basic.html', async (page) => {
  const { regions } = await page.evaluate(() => globalThis.visualProbes.regions({
    nearMissEdges: [
      { side: 'top', gap: 5, first: 'div#a', second: 'div#b', boxes: [[20, 20, 320, 220], [900, 25, 1200, 225]] },
      { side: 'bottom', gap: 6, first: 'div#c', second: 'div#d', boxes: [[20, 300, 120, 350], [140, 300, 240, 356]] },
    ],
  }, { max: Infinity }));
  assert.deepEqual(regions.map((r) => r.id), ['edge1a', 'edge1b', 'edge2']);
  assert.deepEqual(regions[0].viewport, [8, 8, 332, 232]);
  assert.deepEqual(regions[1].viewport, [888, 13, 1212, 237]);
  assert.equal(regions[0].measure, regions[1].measure);
  assert.equal(regions[0].measure, 'top edges 5px apart');
  assert.deepEqual(regions[2].viewport, [8, 288, 252, 368]);
}));

test('regions() keeps the label of an element that shares its box with another', withPage('regions-basic.html', async (page) => {
  const { regions } = await page.evaluate(() => globalThis.visualProbes.regions({
    offScaleSpacing: [
      { element: 'div#wrapper', box: [10, 10, 110, 60], prop: 'paddingLeft', px: 13 },
      { element: 'span#only-child', box: [10, 10, 110, 60], prop: 'marginTop', px: 7 },
    ],
  }));
  assert.equal(regions.length, 1);
  assert.deepEqual(regions[0].also, ['offScaleSpacing: marginTop 7px (span#only-child)']);
}));

test('offScaleSpacing in a survey states the box once per element, and regions() inherits it', withPage('regions-basic.html', async (page) => {
  const { direct, shared, regions } = await page.evaluate(async () => {
    const survey = await globalThis.visualProbes.survey('#spacing', { settleMs: 0 });
    return {
      direct: globalThis.visualProbes.offScaleSpacing('#spacing'),
      shared: survey.offScaleSpacing,
      regions: globalThis.visualProbes.regions(survey, { margin: 0 }).regions,
    };
  });
  assert.equal(direct.length, 2);
  assert.ok(direct.every((entry) => entry.box.length === 4), 'a direct call keeps a box on every entry');
  assert.equal(shared.length, 2);
  assert.deepEqual(shared[0].box, [20, 500, 120, 540]);
  assert.equal(shared[1].box, undefined);
  const space = regions.filter((r) => r.probe === 'offScaleSpacing');
  assert.equal(space.length, 1);
  assert.equal(space[0].measure, 'paddingRight 13px, paddingLeft 13px');
  assert.deepEqual(space[0].viewport, [20, 500, 120, 540]);
}));

test('regions() marks a partly visible region as clipped and a fully hidden one as offscreen', withPage('regions-scroll.html', async (page) => {
  const { regions } = await page.evaluate(() => {
    window.scrollTo(0, 1520);
    return globalThis.visualProbes.regions(globalThis.visualProbes.offScaleSpacing('body'));
  });
  const far = regions.find((r) => r.label.includes('div#far'));
  assert.equal(far.clipped, true);
  assert.equal(far.offscreen, undefined);
  assert.ok(far.scrollTo);
  const top = regions.find((r) => r.label.includes('div#top'));
  assert.equal(top.offscreen, true);
  assert.equal(top.clipped, undefined);
}));

test('regions() in an iframe flags a candidate below the visible part of the frame', async () => {
  const page = await session.context.newPage();
  try {
    await page.goto(`${session.origin}/tests/fixtures/regions-frame.html`);
    const frame = page.frames().find((f) => f.name() === 'inner');
    await evaluateFile(frame, PROBES_PATH);
    await page.evaluate(() => { document.querySelector('iframe').style.height = '40px'; });
    const partly = await frame.evaluate(() => globalThis.visualProbes.regions(globalThis.visualProbes.offScaleSpacing('body')).regions[0]);
    assert.deepEqual(partly.viewport, [111, 71, 235, 135]);
    assert.equal(partly.clipped, true, 'frame shows only y 53 to 93; the box spans 83 to 123');
    await frame.evaluate(() => { document.getElementById('pad').style.top = '200px'; });
    const hidden = await frame.evaluate(() => globalThis.visualProbes.regions(globalThis.visualProbes.offScaleSpacing('body')).regions[0]);
    assert.equal(hidden.offscreen, true);
    assert.equal(hidden.clipped, undefined);
  } finally {
    await page.close();
  }
});

test('regions() warns when a frame is transformed or zoomed', async () => {
  const page = await session.context.newPage();
  try {
    await page.goto(`${session.origin}/tests/fixtures/regions-frame.html`);
    const frame = page.frames().find((f) => f.name() === 'inner');
    await evaluateFile(frame, PROBES_PATH);
    const read = () => frame.evaluate(() => globalThis.visualProbes.regions(globalThis.visualProbes.offScaleSpacing('body')));
    assert.equal((await read()).warning, undefined);
    await page.evaluate(() => { document.querySelector('iframe').style.transform = 'scale(0.5)'; });
    assert.match((await read()).warning, /transform/);
  } finally {
    await page.close();
  }
});

test('regions() rounds outwards once at a fractional frame offset', async () => {
  const page = await session.context.newPage();
  try {
    await page.goto(`${session.origin}/tests/fixtures/regions-frame.html`);
    const frame = page.frames().find((f) => f.name() === 'inner');
    await evaluateFile(frame, PROBES_PATH);
    await page.evaluate(() => { document.querySelector('iframe').style.left = '100.5px'; });
    const { regions } = await frame.evaluate(() => globalThis.visualProbes.regions(globalThis.visualProbes.offScaleSpacing('body'), { margin: 0 }));
    assert.deepEqual(regions[0].viewport, [123, 83, 224, 123], 'x 123.5 floors to 123 and 223.5 ceils to 224');
  } finally {
    await page.close();
  }
});

test('regions() reads the shapes of reflow and lowContrast parts', withPage('regions-basic.html', async (page) => {
  const read = (list) => page.evaluate((entries) => globalThis.visualProbes.regions(entries, { margin: 0 }).regions, list);
  const [scroller] = await read([{ element: 'div#s', box: [0, 0, 100, 20], scrollWidth: 900, clientWidth: 100, mayBeExempt: null }]);
  assert.equal(scroller.probe, 'reflow');
  assert.match(scroller.measure, /^scrolls sideways inside itself, 900 in 100px$/);
  const [loss] = await read([{ element: 'div#c', box: [0, 0, 100, 20], hiddenWidth: 40, ellipsis: false, reason: 'cut' }]);
  assert.equal(loss.probe, 'reflow');
  assert.equal(loss.measure, 'text cut off by 40px, no way to reach it');
  const [offender] = await read([{ element: 'div#w', box: [0, 0, 600, 40], left: 0, right: 600, mayBeExempt: 'table' }]);
  assert.equal(offender.measure, 'spans 0 to 600, may be exempt (table)');
  const [low] = await read([{ kind: 'low', element: 'p#p', box: [0, 0, 100, 20], ratio: 2.1, required: 4.5 }]);
  assert.equal(low.probe, 'lowContrast');
  assert.equal(low.measure, 'ratio 2.1 (needs 4.5)');
  const [unknown] = await read([{ kind: 'unknown', element: 'p#q', box: [0, 0, 100, 20], behind: 'image or gradient on div' }]);
  assert.equal(unknown.id, 'bg1');
  assert.ok([scroller, loss, offender, low, unknown].every((r) => !/undefined/.test(r.measure)));
}));

test('regions() names the shape of an array it cannot place', withPage('regions-basic.html', async (page) => {
  const message = await page.evaluate(() => {
    try {
      globalThis.visualProbes.regions([{ foo: 1, bar: 2 }]);
      return '';
    } catch (error) {
      return error.message;
    }
  });
  assert.match(message, /foo, bar/);
  assert.match(message, /probe/);
}));

test('the text box of text over an unknown background stays inside clipping boxes', withPage('regions-clip.html', async (page) => {
  const [ellipsis, wrapped] = await page.evaluate(() => [
    globalThis.visualProbes.lowContrast('#ell').unknownBackground[0],
    globalThis.visualProbes.lowContrast('#wrap').unknownBackground[0],
  ]);
  assert.deepEqual(ellipsis.box, [20, 20, 100, 38]);
  assert.ok(ellipsis.textBox[0] >= 20 && ellipsis.textBox[2] <= 100, `ellipsis text box ${ellipsis.textBox}`);
  assert.ok(wrapped.textBox[0] >= 20 && wrapped.textBox[2] <= 80, `ancestor-clipped text box ${wrapped.textBox}`);
  assert.ok(wrapped.textBox[3] <= 110);
}));

test('the helpers for a11y-probes.js live under internals', withPage('regions-basic.html', async (page) => {
  const api = await page.evaluate(() => ({
    keys: Object.keys(globalThis.visualProbes),
    internals: Object.keys(globalThis.visualProbes.internals).sort(),
    frozen: Object.isFrozen(globalThis.visualProbes.internals),
  }));
  assert.deepEqual(api.internals, ['renderedElements', 'textBoxOf', 'topLevelOrigin']);
  assert.ok(api.frozen);
  for (const name of api.internals) assert.ok(!api.keys.includes(name), `${name} is no longer public`);
}));
