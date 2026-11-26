// Checks the width sweep: ranges found, the always-present split, sideways scroll,
// refinement, caps and the way to get what they drop, background mode, restoring
// the frame width, and errors.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { PROBES_PATH, evaluateFile, startSession } from './helpers/browser.mjs';

const HARNESS_PATH = 'skills/observe-visual/scripts/width-harness.js';
const SWEEP_PATH = 'skills/observe-visual/scripts/width-sweep.js';
const NOTE = '/tests/fixtures/harness-note.txt';
const RANGES = '/tests/fixtures/sweep-ranges.html';
const MANY = '/tests/fixtures/sweep-many.html';
const NAV = '/tests/fixtures/sweep-nav.html';
const START_WIDTH = 600;
const RESTORED = { width: START_WIDTH, applied: true, settled: true };
// Grid 320, 390, 460, 530, 600, 670, 740, 800. Truth in sweep-ranges.html:
// sideways scroll and #wide from 500 to 700, overlapping labels below 400.
const GRID = { min: 320, max: 800, step: 70, settleMs: 20 };

let session;

before(async () => {
  session = await startSession();
});

after(async () => {
  await session.close();
});

// An outer page with the three scripts loaded and the fixture open at START_WIDTH.
const withSweep = async (body, { fixture = RANGES, scripts = [HARNESS_PATH, PROBES_PATH, SWEEP_PATH], open = true, newPage = () => session.newPage() } = {}) => {
  const page = await newPage();
  try {
    await page.goto(`${session.origin}${NOTE}`);
    for (const script of scripts) await evaluateFile(page, script);
    if (open) await page.evaluate(({ url, width }) => widthHarness.open(url, { width, height: 500 }), { url: fixture, width: START_WIDTH });
    return await body(page);
  } finally {
    await page.close();
  }
};

const sweep = (page, options) => page.evaluate((o) => widthSweep.run(o), { ...GRID, ...options });
const frameWidth = (page) => page.evaluate(() => widthHarness.frame.contentWindow.innerWidth);

// Run an in-page action and return the error it raised, or null.
const failureOf = (page, source, arg) => page.evaluate(async ({ source: code, arg: argument }) => {
  const action = (0, eval)(code);
  try {
    await action(globalThis.widthSweep, argument);
    return null;
  } catch (error) {
    return { name: error.name, code: error.code, message: error.message };
  }
}, { source, arg });

const waitUntilEnded = (page) => page.evaluate(async () => {
  while (widthSweep.status().state === 'running') await new Promise((resolve) => setTimeout(resolve, 25));
  return widthSweep.status();
});

const findPartial = (summary, probe, pattern) => summary.partial.find((c) => c.probe === probe && pattern.test(c.label));

test('ranges found match the fixture within one step and the frame width is restored', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page);
    assert.equal(summary.status, 'done');
    assert.equal(summary.sampled.count, 8);
    assert.deepEqual(summary.restored, RESTORED);
    assert.equal(await frameWidth(page), START_WIDTH);

    const overflow = findPartial(summary, 'horizontalOverflow', /div#wide/);
    assert.ok(overflow, 'the element that overflows only between 500 and 700 is a partial candidate');
    assert.equal(overflow.ranges.length, 1);
    assert.deepEqual([overflow.ranges[0].from, overflow.ranges[0].to], [530, 670]);
    assert.ok(overflow.ranges[0].from - 500 < 70 && 700 - overflow.ranges[0].to < 70);
    assert.ok(overflow.representative.box.length === 4);
    assert.ok(overflow.ranges[0].measure.includes('spans'));

    const overlap = findPartial(summary, 'overlappingText', /Alpha.*Beta/);
    assert.ok(overlap, 'labels that overlap only below 400 px are a partial candidate');
    assert.deepEqual([overlap.ranges[0].from, overlap.ranges[0].to], [320, 390]);
    assert.ok([320, 390].includes(overlap.representative.width));
  });
});

test('a candidate present at every width is counted apart, and narrowest ranges come first', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page);
    assert.ok(summary.always.count >= 1);
    assert.ok(summary.always.listed.some((line) => /nearMissEdges: .*div#m1.*div#m2/.test(line)), summary.always.listed.join('\n'));
    assert.ok(!summary.partial.some((c) => c.probe === 'nearMissEdges'));
    const spans = summary.partial.map((c) => c.ranges[0].to - c.ranges[0].from);
    assert.deepEqual(spans, [...spans].sort((a, b) => a - b));
    assert.equal(summary.partial[0].id, 'p1');
    assert.equal(summary.truncated, undefined);
  });
});

test('width-independent probes are off by default and selectable by name', async () => {
  await withSweep(async (page) => {
    const byDefault = await sweep(page);
    assert.ok(![...byDefault.partial.map((c) => c.probe), ...byDefault.always.listed].some((x) => /lowContrast/.test(x)));
    const chosen = await sweep(page, { probes: ['lowContrast'] });
    assert.ok(chosen.always.listed.some((line) => /lowContrast: .*faint/.test(line)));
    assert.equal(chosen.partial.length, 0);
    assert.equal(chosen.scrollsSideways.length, 1, 'sideways scroll is measured whatever the probes');
  });
});

test('the widths where the page scrolls sideways come out as a range, and breakpoints name the changes', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page);
    assert.equal(summary.scrollsSideways.length, 1);
    const [range] = summary.scrollsSideways;
    assert.deepEqual([range.from, range.to], [530, 670]);
    assert.ok(range.maxOverflowPx >= 200, `overflow ${range.maxOverflowPx}`);
    const gaps = summary.breakpoints.map((b) => b.between.join('-'));
    assert.deepEqual([...gaps].sort(), ['390-460', '460-530', '670-740']);
    const started = summary.breakpoints.find((b) => b.between[0] === 460);
    assert.equal(started.sideways, 'starts');
    assert.equal(summary.breakpoints.find((b) => b.between[0] === 670).sideways, 'stops');
  });
});

test('the summary reports conditions, fidelity gaps and timing once', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page);
    assert.match(summary.conditions.url, /sweep-ranges\.html/);
    assert.equal(typeof summary.conditions.devicePixelRatio, 'number');
    assert.match(summary.fidelityGaps.join(' '), /touch/);
    assert.ok(summary.durationMs > 0 && summary.msPerWidth > 0);
    assert.ok(JSON.stringify(summary).length < 6000);
  });
});

test('refinement narrows range edges to the exact pixel within its budget', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page, { refine: true, refineBudget: 40 });
    const [range] = summary.scrollsSideways;
    assert.deepEqual([range.from, range.to, range.exact], [500, 700, true]);
    const overflow = findPartial(summary, 'horizontalOverflow', /div#wide/);
    assert.deepEqual([overflow.ranges[0].from, overflow.ranges[0].to, overflow.ranges[0].exact], [500, 700, true]);
    const overlap = findPartial(summary, 'overlappingText', /Alpha.*Beta/);
    assert.deepEqual([overlap.ranges[0].from, overlap.ranges[0].to], [320, 399]);
    assert.ok(summary.sampled.refinementMeasurements > 0 && summary.sampled.refinementMeasurements <= 40);
    assert.equal(await frameWidth(page), START_WIDTH);
  });
});

test('a small refinement budget is respected and the edges say they are not exact', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page, { refine: true, refineBudget: 2 });
    assert.ok(summary.sampled.refinementMeasurements <= 2);
    assert.equal(summary.scrollsSideways[0].exact, false);
    assert.ok(summary.scrollsSideways[0].from <= 530 && summary.scrollsSideways[0].from > 500 - 1);
  });
});

test('caps never truncate silently and detail and at return what was dropped', async () => {
  await withSweep(async (page) => {
    const capped = await sweep(page, { probes: ['horizontalOverflow'], maxPartial: 3 });
    assert.equal(capped.partial.length, 3);
    assert.match(capped.truncated.partial, /5 of 8 not listed \(ids p4 to p8\)/);
    assert.match(capped.truncated.howToGetMore, /detail\("p4"\)/);
    assert.match(capped.truncated.howToGetMore, /at\(640\)/);

    const dropped = await page.evaluate(() => widthSweep.detail('p4'));
    assert.equal(dropped.id, 'p4');
    assert.equal(dropped.probe, 'horizontalOverflow');
    assert.deepEqual(dropped.presentAt.map((p) => p.width), [530, 600, 670]);
    assert.deepEqual(dropped.absentAt, [320, 390, 460, 740, 800]);
    const bySignature = await page.evaluate((signature) => widthSweep.detail(signature).id, dropped.signature);
    assert.equal(bySignature, 'p4');

    const everything = await page.evaluate(() => widthSweep.result({ maxPartial: 20 }));
    assert.equal(everything.partial.length, 8);
    assert.equal(everything.truncated, undefined);

    const atWidth = await page.evaluate(() => widthSweep.at(600));
    assert.equal(atWidth.scrollsSideways, true);
    assert.equal(atWidth.candidates.length, 8);
    assert.ok(atWidth.candidates.every((c) => /^p\d$/.test(c.id)));
    assert.equal((await page.evaluate(() => widthSweep.at(320))).scrollsSideways, false);
  }, { fixture: MANY });
});

test('range, error and breakpoint caps report what they dropped', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page, { maxBreakpoints: 1, maxAlways: 0, maxSideways: 0 });
    assert.equal(summary.breakpoints.length, 1);
    assert.match(summary.truncated.breakpoints, /2 of 3 not listed/);
    assert.match(summary.truncated.always, /not listed/);
    assert.match(summary.truncated.scrollsSideways, /1 of 1 not listed/);
    assert.equal(summary.always.count >= 1, true);
  });
});

test('detail and at refuse unknown candidates and widths clearly', async () => {
  await withSweep(async (page) => {
    await sweep(page);
    const unknown = await failureOf(page, '(w) => w.detail("p99")');
    assert.equal(unknown.code, 'unknown-candidate');
    const unmeasured = await failureOf(page, '(w) => w.at(641)');
    assert.equal(unmeasured.code, 'not-measured');
    assert.match(unmeasured.message, /320, 390/);
  });
});

test('start returns at once, status shows progress, result is refused until done', async () => {
  await withSweep(async (page) => {
    const started = await page.evaluate((o) => {
      const t0 = performance.now();
      const status = widthSweep.start(o);
      return { status, elapsed: performance.now() - t0 };
    }, GRID);
    assert.equal(started.status.state, 'running');
    assert.ok(started.elapsed < 100, `start took ${started.elapsed} ms`);

    const early = await failureOf(page, '(w) => w.result()');
    assert.equal(early.code, 'not-finished');
    assert.match(early.message, /status\(\)/);
    for (const source of ['(w) => w.detail("p1")', '(w) => w.at(320)']) {
      assert.equal((await failureOf(page, source)).code, 'not-finished');
    }

    const mid = await page.evaluate(() => widthSweep.status());
    assert.equal(mid.total, 8);
    assert.ok(mid.processed <= 8);

    const ended = await waitUntilEnded(page);
    assert.equal(ended.state, 'done');
    assert.equal(ended.processed, 8);
    const summary = await page.evaluate(() => widthSweep.result());
    assert.equal(summary.status, 'done');
    assert.equal(summary.scrollsSideways.length, 1);
    assert.equal(await frameWidth(page), START_WIDTH);
  });
});

test('a second start while one runs is refused and the first one finishes', async () => {
  await withSweep(async (page) => {
    await page.evaluate((o) => widthSweep.start(o), GRID);
    const second = await failureOf(page, '(w) => w.start({ min: 400, max: 500, step: 50 })');
    assert.equal(second.code, 'already-running');
    assert.match(second.message, /cancel\(\)/);
    const runWhileRunning = await failureOf(page, '(w) => w.run({ min: 400, max: 500, step: 50 })');
    assert.equal(runWhileRunning.code, 'already-running');
    assert.equal((await waitUntilEnded(page)).state, 'done');
    const again = await page.evaluate((o) => widthSweep.start(o).state, GRID);
    assert.equal(again, 'running', 'a new sweep may start once the last one ended');
    await waitUntilEnded(page);
  });
});

test('cancel stops the sweep, keeps what was measured and restores the width', async () => {
  await withSweep(async (page) => {
    const outcome = await page.evaluate(async () => {
      widthSweep.start({ min: 320, max: 1440, step: 20, settleMs: 20 });
      while (widthSweep.status().processed < 2) await new Promise((resolve) => setTimeout(resolve, 10));
      const status = await widthSweep.cancel();
      return { status, summary: widthSweep.result(), idle: await widthSweep.cancel() };
    });
    assert.equal(outcome.status.state, 'cancelled');
    assert.equal(outcome.summary.status, 'cancelled');
    assert.ok(outcome.summary.sampled.count >= 2 && outcome.summary.sampled.count < 57);
    assert.equal(outcome.summary.sampled.of, 57);
    assert.equal(outcome.idle.state, 'cancelled', 'cancelling when nothing runs changes nothing');
    assert.deepEqual(outcome.summary.restored, RESTORED);
    assert.equal(await frameWidth(page), START_WIDTH);
  });
});

test('run is awaitable and leaves the last result available', async () => {
  await withSweep(async (page) => {
    const same = await page.evaluate(async (o) => {
      const summary = await widthSweep.run(o);
      return JSON.stringify(summary) === JSON.stringify(widthSweep.result());
    }, GRID);
    assert.equal(same, true);
  });
});

test('a failure at one width is reported and the other widths are kept', async () => {
  await withSweep(async (page) => {
    await page.evaluate(() => {
      const win = widthHarness.frame.contentWindow;
      const original = win.getComputedStyle.bind(win);
      win.getComputedStyle = (...args) => {
        if (win.innerWidth === 600) throw new Error('boom at 600');
        return original(...args);
      };
    });
    const summary = await sweep(page);
    assert.equal(summary.status, 'incomplete');
    assert.equal(summary.complete, false);
    assert.match(summary.warning, /1 of 8 widths failed: absence of findings proves nothing/);
    assert.equal(summary.errors.length, 1);
    assert.equal(summary.errors[0].width, 600);
    assert.match(summary.errors[0].message, /boom at 600/);
    assert.equal(summary.sampled.count, 7);
    const overflow = findPartial(summary, 'horizontalOverflow', /div#wide/);
    assert.deepEqual([overflow.ranges[0].from, overflow.ranges[0].to], [530, 670].map((w) => w), 'ranges are merged over measured widths');
    assert.equal(await frameWidth(page), START_WIDTH);
  });
});

test('the frame leaving the page ends the sweep, keeps the widths measured and restores the width', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page, { min: 320, max: 800, step: 80 });
    assert.equal(summary.status, 'failed');
    assert.equal(summary.complete, false);
    assert.match(summary.warning, /stopped early/);
    assert.equal(summary.error.code, 'navigated-away');
    assert.ok(summary.error.width >= 560, `stopped at ${summary.error.width}`);
    assert.match(summary.error.message, /left the page|another origin/);
    assert.ok(summary.sampled.count >= 3 && summary.sampled.count < summary.sampled.of);
    assert.deepEqual(summary.restored, RESTORED);
    assert.equal(await frameWidth(page), START_WIDTH);
    assert.equal((await page.evaluate(() => widthSweep.status())).state, 'failed');
  }, { fixture: NAV });
});

test('a missing harness, a closed frame and missing probes are explicit errors', async () => {
  await withSweep(async (page) => {
    assert.equal((await failureOf(page, '(w) => w.run()')).code, 'harness-missing');
    assert.equal((await failureOf(page, '(w) => w.start()')).code, 'harness-missing');
  }, { scripts: [SWEEP_PATH], open: false });

  await withSweep(async (page) => {
    const closed = await failureOf(page, '(w) => w.run()');
    assert.equal(closed.code, 'not-open');
    assert.match(closed.message, /open\(/);
    assert.equal((await page.evaluate(() => widthSweep.status())).state, 'idle');
  }, { open: false });

  await withSweep(async (page) => {
    const missing = await failureOf(page, '(w) => w.run()');
    assert.equal(missing.code, 'probes-missing');
    assert.match(missing.message, /visual-probes\.js/);
  }, { scripts: [HARNESS_PATH, SWEEP_PATH] });
});

test('invalid ranges, steps, probes and caps are rejected before anything moves', async () => {
  await withSweep(async (page) => {
    const cases = [
      [{ min: 800, max: 320 }, 'invalid-range', /min/],
      [{ step: 0 }, 'invalid-range', /step/],
      [{ step: 1.5 }, 'invalid-range', /step/],
      [{ min: '320' }, 'invalid-range', /min/],
      [{ max: 20000 }, 'invalid-range', /max/],
      [{ min: 1, max: 1000, step: 1 }, 'invalid-range', /too many/],
      [{ probes: ['nope'] }, 'invalid-option', /nope/],
      [{ probes: 'lowContrast' }, 'invalid-option', /probes/],
      [{ maxPartial: -1 }, 'invalid-option', /maxPartial/],
      [{ refineBudget: 1.5 }, 'invalid-option', /refineBudget/],
      [{ root: '' }, 'invalid-option', /root/],
      [42, 'invalid-option', /options/],
    ];
    for (const [options, code, message] of cases) {
      const failure = await failureOf(page, '(w, o) => w.run(o)', options);
      assert.equal(failure?.code, code, JSON.stringify(options));
      assert.match(failure.message, message);
    }
    const startFailure = await failureOf(page, '(w) => w.start({ step: 0 })');
    assert.equal(startFailure.code, 'invalid-range', 'start throws synchronously');
    assert.equal(await frameWidth(page), START_WIDTH);
    assert.equal((await page.evaluate(() => widthSweep.status())).state, 'idle');
    assert.equal((await failureOf(page, '(w) => w.result()')).code, 'no-sweep');
  });
});

test('max is always sampled and a single width works', async () => {
  await withSweep(async (page) => {
    const uneven = await sweep(page, { min: 320, max: 800, step: 200, probes: [] });
    assert.equal(uneven.sampled.of, 4);
    const single = await sweep(page, { min: 500, max: 500, probes: [] });
    assert.equal(single.sampled.count, 1);
    assert.deepEqual(single.scrollsSideways.map((r) => [r.from, r.to]), [[500, 500]]);
  });
});

test('the public object is frozen and the page under test is not changed by the sweep', async () => {
  await withSweep(async (page) => {
    assert.equal(await page.evaluate(() => Object.isFrozen(widthSweep) && Object.isFrozen(widthSweep.defaults)), true);
    const snapshot = () => page.evaluate(() => widthHarness.frame.contentWindow.document.documentElement.outerHTML);
    await page.evaluate(() => widthHarness.probes());
    const before = await snapshot();
    await sweep(page);
    assert.equal(await snapshot(), before);
  });
});

// ---- Review fixes ---------------------------------------------------------

const DEFECTS = '/tests/fixtures/sweep-defects.html';
const SIGNATURES = '/tests/fixtures/sweep-signatures.html';
const SCROLLBAR = '/tests/fixtures/sweep-scrollbar.html';
const SCROLL = '/tests/fixtures/sweep-scroll.html';
const RELOAD = '/tests/fixtures/sweep-reload.html';
const BIG = '/tests/fixtures/sweep-big.html';
const rangesOf = (summary, probe, pattern) => findPartial(summary, probe, pattern).ranges.map((r) => [r.from, r.to]);

test('a width changed by something else during a width is reported, never measured', async () => {
  await withSweep(async (page) => {
    await page.evaluate(() => {
      const frame = widthHarness.frame;
      const win = frame.contentWindow;
      const original = win.getComputedStyle.bind(win);
      let done = false;
      win.getComputedStyle = (...args) => {
        if (!done && win.innerWidth === 530) {
          done = true;
          frame.style.width = '1111px';
        }
        return original(...args);
      };
    });
    const summary = await sweep(page);
    assert.equal(summary.status, 'incomplete');
    assert.deepEqual(summary.errors.map((e) => [e.width, e.code]), [[530, 'width-changed']]);
    assert.match(summary.errors[0].message, /1111/);
    assert.equal(summary.sampled.count, 7);
    assert.deepEqual([summary.scrollsSideways[0].from, summary.scrollsSideways[0].to], [600, 670]);
    assert.equal(await frameWidth(page), START_WIDTH);
    assert.match(await page.evaluate(() => JSON.stringify(widthSweep.status())), /"state":"incomplete"/);
  });
});

test('a sweep where every width failed is a failed sweep with a warning, not a clean one', async () => {
  await withSweep(async (page) => {
    await page.evaluate(() => {
      const win = widthHarness.frame.contentWindow;
      win.getComputedStyle = () => { throw new Error('always broken'); };
    });
    const summary = await sweep(page);
    assert.equal(summary.status, 'failed');
    assert.equal(summary.complete, false);
    assert.match(summary.warning, /8 of 8 widths failed: absence of findings proves nothing/);
    assert.equal(summary.errors.length, 5);
    assert.match(summary.truncated.errors, /3 of 8 not listed/);
    assert.equal(summary.partial.length, 0);
  });
});

test('a complete sweep says so and has no warning', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page);
    assert.equal(summary.complete, true);
    assert.equal(summary.warning, undefined);
    assert.equal(summary.visibility, 'visible');
  });
});

test('a root that matches nothing or is not a selector fails fast', async () => {
  await withSweep(async (page) => {
    const missing = await failureOf(page, '(w) => w.run({ root: "#nope" })');
    assert.equal(missing.code, 'invalid-option');
    assert.match(missing.message, /#nope/);
    const syntax = await failureOf(page, '(w) => w.run({ root: "div[" })');
    assert.equal(syntax.code, 'invalid-option');
    assert.equal((await page.evaluate(() => widthSweep.status())).state, 'idle');
  });
});

test('a refinement midpoint that fails is recorded once and other gaps are still refined', async () => {
  await withSweep(async (page) => {
    await page.evaluate(() => {
      const win = widthHarness.frame.contentWindow;
      const original = win.getComputedStyle.bind(win);
      win.getComputedStyle = (...args) => {
        if (win.innerWidth === 495) throw new Error('boom at 495');
        return original(...args);
      };
    });
    const summary = await sweep(page, { refine: true, refineBudget: 30 });
    assert.equal(summary.errors.filter((e) => e.width === 495).length, 1);
    assert.equal(summary.errors.length, 1);
    assert.equal(summary.status, 'done', 'the grid is complete; a failed refinement width does not fail the sweep');
    assert.deepEqual(rangesOf(summary, 'overlappingText', /Alpha/)[0], [320, 399], 'other gaps are refined');
    const sideways = summary.scrollsSideways[0];
    assert.equal(sideways.to, 700);
    assert.ok(sideways.from > 495 && sideways.from <= 530);
  });
});

test('evaluating the script twice keeps the running sweep', async () => {
  await withSweep(async (page) => {
    await page.evaluate((o) => widthSweep.start(o), GRID);
    await evaluateFile(page, SWEEP_PATH);
    assert.equal((await page.evaluate(() => widthSweep.status())).state, 'running');
    assert.equal((await failureOf(page, '(w) => w.start()')).code, 'already-running');
    assert.equal((await waitUntilEnded(page)).state, 'done');
    assert.equal((await page.evaluate(() => widthSweep.result())).status, 'done');
  });
});

test('harness error codes pass through preflight and nothing is turned into not-open', async () => {
  await withSweep(async (page) => {
    const cases = [
      ['eval-blocked', 'eval-blocked'],
      ['frame-loading', 'frame-loading'],
      [undefined, 'probes-failed'],
    ];
    for (const [thrown, expected] of cases) {
      const failure = await page.evaluate(async (code) => {
        const real = globalThis.widthHarness;
        globalThis.widthHarness = {
          ...real,
          probes: () => {
            const error = new Error('widthHarness: refused');
            if (code) error.code = code;
            throw error;
          },
        };
        try {
          await widthSweep.run({ min: 400, max: 500, step: 100 });
          return null;
        } catch (error) {
          return error.code;
        } finally {
          globalThis.widthHarness = real;
        }
      }, thrown);
      assert.equal(failure, expected);
    }
  });
});

test('ranges touching the sweep ends are open, and only edges proven 1 px away are exact', async () => {
  await withSweep(async (page) => {
    const refined = await sweep(page, { refine: true, refineBudget: 40 });
    const overlap = findPartial(refined, 'overlappingText', /Alpha/).ranges[0];
    assert.equal(overlap.openStart, true);
    assert.equal(overlap.openEnd, undefined);
    assert.equal(overlap.exact, true, 'its one closed edge is proven');

    const narrow = await sweep(page, { min: 480, max: 600, step: 60, refine: true, refineBudget: 0, probes: [] });
    const [range] = narrow.scrollsSideways;
    assert.equal(range.openEnd, true);
    assert.equal(range.exact, false, 'the closed edge is not proven without budget');
    const bisected = await sweep(page, { min: 480, max: 600, step: 60, refine: true, refineBudget: 10, probes: [] });
    assert.deepEqual([bisected.scrollsSideways[0].from, bisected.scrollsSideways[0].exact, bisected.scrollsSideways[0].openEnd], [500, true, true]);
    const plain = await sweep(page);
    assert.equal(plain.scrollsSideways[0].exact, undefined);
  });
});

test('known limit: responsive text splits one element into two candidates', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page, { min: 320, max: 560, step: 80, probes: ['clippedContent'] });
    const parts = summary.partial.filter((c) => /div#t/.test(c.label));
    assert.equal(parts.length, 2);
    assert.deepEqual(parts.map((c) => c.ranges[0].from).sort(), [320, 560]);
    assert.match(summary.note, /text/);
    assert.match(summary.note, /identical/);
  }, { fixture: SIGNATURES });
});

test('known limit: identical elements are numbered by order among the reported ones and can merge', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page, { min: 320, max: 560, step: 80, probes: ['clippedContent'] });
    const cells = summary.partial.filter((c) => /div\.cell/.test(c.label));
    // Real defects: first cell clipped at 320 only, second at 320 to 480. The second one
    // is reported alone from 400, so it is counted as the first.
    assert.deepEqual(cells.map((c) => [c.ranges[0].from, c.ranges[0].to]), [[320, 320], [320, 480]]);
  }, { fixture: SIGNATURES });
});

test('classic scrollbars: their width range and the widths where they appear are reported', async () => {
  const browser = await (async () => {
    for (const options of [{}, { channel: 'chrome' }, { channel: 'msedge' }]) {
      try {
        return await chromium.launch({ headless: true, ignoreDefaultArgs: ['--hide-scrollbars'], ...options });
      } catch (error) {
        // try the next launcher
      }
    }
    throw new Error('no browser with classic scrollbars could be launched');
  })();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await withSweep(async (page) => {
      const summary = await sweep(page, { min: 320, max: 620, step: 100, probes: [] });
      assert.ok(summary.scrollbar.maxPx > 0, JSON.stringify(summary.scrollbar));
      assert.equal(summary.scrollbar.minPx, 0);
      assert.deepEqual(summary.scrollbar.nonZero.map((r) => [r.from, r.to]), [[320, 420]]);
      assert.match(summary.scrollbar.note, /100vw/);
    }, { fixture: SCROLLBAR, newPage: () => context.newPage() });
  } finally {
    await browser.close();
  }
});

test('without scrollbars the summary says so briefly', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page, { probes: [] });
    assert.deepEqual(summary.scrollbar, { minPx: 0, maxPx: 0, nonZero: [] });
  });
});

test('the frame scroll is recorded in each measurement and in the representative', async () => {
  await withSweep(async (page) => {
    await page.evaluate(() => widthHarness.frame.contentWindow.scrollTo(0, 150));
    const summary = await sweep(page, { probes: ['horizontalOverflow'] });
    const overflow = findPartial(summary, 'horizontalOverflow', /div#wide/);
    assert.deepEqual(overflow.representative.scroll, { x: 0, y: 150 });
    assert.equal(overflow.representative.box[1], -50, 'boxes are viewport-relative');
    assert.match(summary.note, /scroll/);
    assert.deepEqual((await page.evaluate(() => widthSweep.at(600))).scroll, { x: 0, y: 150 });
  }, { fixture: SCROLL });
});

test('a hidden tab is reported as a warning', async () => {
  await withSweep(async (page) => {
    await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true }));
    const summary = await sweep(page, { probes: [] });
    assert.equal(summary.visibility, 'hidden');
    assert.match(summary.warning, /hidden/);
    assert.equal(summary.complete, true);
  });
});

test('a failure while building the result ends in a failed state that carries the error', async () => {
  await withSweep(async (page) => {
    const outcome = await page.evaluate(async (o) => {
      const original = Array.prototype.sort;
      Array.prototype.sort = () => { throw new Error("analysis boom"); };
      try {
        widthSweep.start(o);
        while (widthSweep.status().state === 'running') await new Promise((resolve) => setTimeout(resolve, 20));
      } finally {
        Array.prototype.sort = original;
      }
      return { status: widthSweep.status(), summary: widthSweep.result() };
    }, GRID);
    assert.equal(outcome.status.state, 'failed');
    assert.match(outcome.status.error.message, /analysis boom/);
    assert.equal(outcome.summary.status, 'failed');
    assert.match(outcome.summary.error.message, /analysis boom/);
    assert.equal(outcome.summary.restored.settled, true);
    assert.equal(await frameWidth(page), START_WIDTH);
  });
});

test('status carries no ETA during refinement and tells the explorer not to touch the harness', async () => {
  await withSweep(async (page) => {
    const seen = await page.evaluate(async (o) => {
      widthSweep.start(o);
      const states = [];
      while (widthSweep.status().state === 'running') {
        states.push(widthSweep.status());
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return states;
    }, { ...GRID, refine: true, refineBudget: 20 });
    const refining = seen.filter((s) => s.phase === 'refining');
    assert.ok(refining.length > 0);
    assert.ok(refining.every((s) => s.etaMs === undefined));
    assert.match(seen[0].note, /setWidth/);
  });
});

test('restored reports applied and settled separately', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page, { min: 320, max: 800, step: 80 });
    assert.equal(summary.restored.applied, true);
    assert.equal(summary.restored.settled, true);
  }, { fixture: RELOAD });
  await withSweep(async (page) => {
    const summary = await sweep(page);
    assert.deepEqual(summary.restored, RESTORED);
  });
});

test('the clipped, covered and uneven-fill probes each find a defect limited to a range', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page, { min: 320, max: 800, step: 120 });
    assert.deepEqual(rangesOf(summary, 'clippedContent', /div#clip/), [[320, 440]]);
    assert.deepEqual(rangesOf(summary, 'coveredControls', /button#buy/), [[320, 560]]);
    assert.deepEqual(rangesOf(summary, 'unevenFill', /div\.it/), [[560, 680]]);
  }, { fixture: DEFECTS });
});

test('a page that reloads itself mid-sweep, staying on the origin, ends the sweep and keeps the widths', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page, { min: 320, max: 800, step: 80 });
    assert.equal(summary.status, 'failed');
    assert.equal(summary.error.code, 'navigated-away');
    assert.ok(summary.sampled.count >= 4 && summary.sampled.count < summary.sampled.of);
    assert.equal(summary.restored.settled, true);
    assert.equal(await frameWidth(page), START_WIDTH);
  }, { fixture: RELOAD });
});

test('hundreds of candidates and a flickering one are analysed quickly', async () => {
  await withSweep(async (page) => {
    const summary = await sweep(page, { min: 320, max: 615, step: 5, settleMs: 0, probes: ['horizontalOverflow'], maxPartial: 1000, maxRanges: 2 });
    assert.equal(summary.status, 'done');
    assert.ok(summary.partial.length >= 300, `${summary.partial.length} candidates`);
    const flicker = summary.partial.find((c) => /div#flick/.test(c.label));
    assert.ok(flicker.rangesDropped > 10, 'a flickering candidate has many ranges');
    assert.ok(summary.analysisMs < 1500, `analysis took ${summary.analysisMs} ms`);
  }, { fixture: BIG });
});
