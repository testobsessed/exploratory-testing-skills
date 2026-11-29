// Checks which elements the visual probes look at, what horizontalOverflow and
// offScaleSpacing report, how regions() reads a bare list, and the cost on many elements.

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

const withPage = (fixture, body) => async () => {
  const page = await session.context.newPage();
  try {
    await page.goto(`${session.origin}/tests/fixtures/${fixture}`);
    await evaluateFile(page, PROBES_PATH);
    await body(page);
  } finally {
    await page.close();
  }
};

const elements = (list) => list.map((entry) => entry.element);

// ---- Which elements count as rendered ---------------------------------------

test('text under a display: contents wrapper or a zero-size anchor is probed', withPage('probes-hidden-ancestors.html', async (page) => {
  const low = elements((await page.evaluate(() => globalThis.visualProbes.lowContrast())).low);
  assert.ok(low.some((name) => name.includes('p#in-contents')), `display: contents child missing from ${low}`);
  assert.ok(low.some((name) => name.includes('p#in-anchor')), `zero-size anchor child missing from ${low}`);
}));

test('content clipped away by a screen-reader-only box or a tiny clipping box stays skipped', withPage('probes-hidden-ancestors.html', async (page) => {
  const low = elements((await page.evaluate(() => globalThis.visualProbes.lowContrast())).low);
  assert.ok(!low.some((name) => name.includes('span#in-sr')), `sr-only text reported: ${low}`);
  assert.ok(!low.some((name) => name.includes('span#in-tiny')), `text inside a 1px clipping box reported: ${low}`);
}));

// ---- horizontalOverflow -----------------------------------------------------

test('horizontalOverflow skips content that a container clips', withPage('probes-overflow.html', async (page) => {
  const result = await page.evaluate(() => globalThis.visualProbes.horizontalOverflow());
  assert.equal(result.pageScrollsSideways, true);
  assert.deepEqual(elements(result.offenders), ['div#wide "wide"']);
}));

test('horizontalOverflow gives the same offenders, in document coordinates, on a page scrolled sideways', withPage('probes-overflow.html', async (page) => {
  const result = await page.evaluate(() => {
    scrollTo(1000, 0);
    return { scrollX, overflow: globalThis.visualProbes.horizontalOverflow() };
  });
  assert.equal(result.scrollX, 1000);
  assert.deepEqual(elements(result.overflow.offenders), ['div#wide "wide"']);
  assert.equal(result.overflow.offenders[0].left, 0);
  assert.equal(result.overflow.offenders[0].right, 3000);
  assert.deepEqual(result.overflow.offenders[0].box, [-1000, 40, 2000, 60]);
}));

// ---- offScaleSpacing --------------------------------------------------------

test('offScaleSpacing reports a fractional value next to a token, not the token itself', withPage('probes-overflow.html', async (page) => {
  const result = await page.evaluate(() => globalThis.visualProbes.offScaleSpacing('#frac'));
  assert.deepEqual(result.map((entry) => [entry.prop, entry.px]), [['paddingTop', 7.6]]);
}));

// ---- regions() with the probe option ----------------------------------------

test('regions() places a bare lowContrast part named with the probe option', withPage('regions-basic.html', async (page) => {
  const counts = await page.evaluate(() => {
    const result = globalThis.visualProbes.lowContrast('#contrast');
    const { regions } = globalThis.visualProbes;
    return {
      low: regions(result.low, { probe: 'lowContrast' }).regions.map((r) => r.id),
      unknown: regions(result.unknownBackground, { probe: 'lowContrast' }).regions.map((r) => r.id),
    };
  });
  assert.deepEqual(counts, { low: ['contrast1'], unknown: ['bg1'] });
}));

test('regions() places a bare reflow part named with the probe option', withPage('regions-basic.html', async (page) => {
  const ids = await page.evaluate(() => globalThis.visualProbes.regions(
    [{ element: 'div#s', box: [0, 0, 100, 20], scrollWidth: 900, clientWidth: 100, mayBeExempt: null }],
    { probe: 'reflow', margin: 0 },
  ).regions.map((r) => r.id));
  assert.deepEqual(ids, ['reflow1']);
}));

test('regions() refuses a probe name it does not know rather than return nothing', withPage('regions-basic.html', async (page) => {
  const message = await page.evaluate(() => {
    try {
      globalThis.visualProbes.regions([{ element: 'p', box: [0, 0, 1, 1] }], { probe: 'lowContrastt' });
      return '';
    } catch (error) {
      return error.message;
    }
  });
  assert.match(message, /lowContrastt/);
  assert.match(message, /lowContrast/);
}));

// ---- coveredControls --------------------------------------------------------

test('a control under a boxless shadow host is flagged as such, not as covered by an ordinary element', withPage('probes-shadow-cover.html', async (page) => {
  const covered = await page.evaluate(() => globalThis.visualProbes.coveredControls());
  const byHost = covered.find((entry) => entry.control.includes('#under-host'));
  const byBar = covered.find((entry) => entry.control.includes('#under-bar'));
  assert.ok(byHost, `the control under the host is listed: ${JSON.stringify(covered)}`);
  assert.equal(byHost.hostWithoutBox, true);
  assert.match(byHost.coveringLayer, /shadow root/);
  assert.match(byHost.coveringLayer, /extension/);
  assert.ok(byBar, 'the control under the fixed bar is listed');
  assert.equal(byBar.hostWithoutBox, undefined);
  assert.match(byBar.coveringLayer, /^fixed div#bar/);
}));

test('regions() labels a control under a boxless shadow host so it can be told apart', withPage('probes-shadow-cover.html', async (page) => {
  const labels = await page.evaluate(() => globalThis.visualProbes.regions(globalThis.visualProbes.coveredControls()).regions.map((r) => r.measure));
  assert.ok(labels.some((measure) => /boxless shadow host/.test(measure)), labels.join(' | '));
}));

// ---- Capture scale facts ----------------------------------------------------

test('lowContrast() and regions() state the window and viewport widths a capture must match', withPage('regions-basic.html', async (page) => {
  const facts = await page.evaluate(() => {
    const low = globalThis.visualProbes.lowContrast();
    const regions = globalThis.visualProbes.regions(low);
    return { origin: low.origin, regions, inner: innerWidth, client: document.documentElement.clientWidth };
  });
  assert.equal(facts.origin.windowWidth, facts.inner);
  assert.equal(facts.origin.viewportWidth, facts.client);
  assert.equal(facts.regions.windowWidth, facts.inner);
  assert.equal(facts.regions.viewportWidth, facts.client);
}));

// ---- Cost on many elements --------------------------------------------------

test('styleVariants stays fast with thousands of distinct variants', withPage('regions-basic.html', async (page) => {
  const { ms, count } = await page.evaluate(() => {
    const host = document.createElement('div');
    for (let i = 0; i < 4000; i += 1) {
      const item = document.createElement('span');
      item.className = 'variant';
      item.textContent = 'x';
      item.style.paddingTop = `${i / 10}px`;
      host.appendChild(item);
    }
    document.body.appendChild(host);
    const started = performance.now();
    const variants = globalThis.visualProbes.styleVariants('.variant');
    return { ms: performance.now() - started, count: variants.length };
  });
  assert.equal(count, 4000);
  assert.ok(ms < 500, `styleVariants took ${Math.round(ms)} ms`);
}));
