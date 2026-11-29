// Checks how the width harness handles a classic scrollbar inside the frame: the
// warning when content lays out narrower than requested, and the contentWidth option
// that widens the frame so content lays out at the requested width.
// Headless Chromium hides scrollbars by default, so these tests launch it with them.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { evaluateFile, startServer } from './helpers/browser.mjs';

const HARNESS_PATH = 'skills/observe-visual/scripts/width-harness.js';
const NOTE = '/tests/fixtures/harness-note.txt';
const TALL = '/tests/fixtures/harness-page.html';
const SHORT_WIDE_TALL_NARROW = '/tests/fixtures/sweep-scrollbar.html';
const LAUNCH_ATTEMPTS = [{}, { channel: 'chrome' }, { channel: 'msedge' }];

let server;
let browser;

before(async () => {
  server = await startServer();
  for (const attempt of LAUNCH_ATTEMPTS) {
    try {
      browser = await chromium.launch({ headless: true, ignoreDefaultArgs: ['--hide-scrollbars'], ...attempt });
      break;
    } catch (error) {
      browser = null;
    }
  }
  assert.ok(browser, 'a browser launched');
});

after(async () => {
  await browser?.close();
  await server.close();
});

const withHarness = async (body) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await page.goto(`${server.origin}${NOTE}`);
    await evaluateFile(page, HARNESS_PATH);
    return await body(page);
  } finally {
    await context.close();
  }
};

test('conditions warn when a classic scrollbar makes content lay out narrower than requested', async () => {
  await withHarness(async (page) => {
    const conditions = await page.evaluate((url) => widthHarness.open(url, { width: 320, height: 600 }), TALL);
    assert.ok(conditions.actual.scrollbarWidth > 0, 'the tall page shows a classic scrollbar');
    assert.ok(conditions.warning, 'a warning is set');
    assert.match(conditions.warning, new RegExp(`lays out at ${conditions.actual.layoutWidth}px, not 320px`));
    assert.match(conditions.warning, /contentWidth: true/);
  });
});

test('no scrollbar warning when the page does not scroll', async () => {
  await withHarness(async (page) => {
    const conditions = await page.evaluate((url) => widthHarness.open(url, { width: 600, height: 600 }), SHORT_WIDE_TALL_NARROW);
    assert.equal(conditions.actual.scrollbarWidth, 0);
    assert.equal(conditions.warning, undefined);
  });
});

test('contentWidth widens the frame by the scrollbar so content lays out at the requested width', async () => {
  await withHarness(async (page) => {
    const conditions = await page.evaluate((url) => widthHarness.open(url, { width: 320, height: 600, contentWidth: true }), TALL);
    assert.ok(conditions.actual.scrollbarWidth > 0);
    assert.equal(conditions.actual.layoutWidth, 320);
    assert.equal(conditions.actual.width, 320 + conditions.actual.scrollbarWidth);
    assert.deepEqual(conditions.contentWidth, { requested: 320, layoutWidth: 320 });
    assert.equal(conditions.warning, undefined);
    assert.match(conditions.fidelityGaps.join(' | '), /media queries see \d+px/);
  });
});

test('contentWidth stays on for later setWidth calls and follows a scrollbar that appears or goes', async () => {
  await withHarness(async (page) => {
    const seen = await page.evaluate(async (url) => {
      await widthHarness.open(url, { width: 600, height: 600, contentWidth: true });
      const results = [];
      for (const width of [600, 375, 520]) {
        const c = await widthHarness.setWidth(width);
        results.push({ width, layout: c.actual.layoutWidth, scrollbar: c.actual.scrollbarWidth, content: c.contentWidth });
      }
      return results;
    }, SHORT_WIDE_TALL_NARROW);
    for (const { width, layout, content } of seen) {
      assert.equal(layout, width, `content lays out at ${width}`);
      assert.deepEqual(content, { requested: width, layoutWidth: width });
    }
    assert.equal(seen[0].scrollbar, 0, 'no scrollbar at 600');
    assert.ok(seen[1].scrollbar > 0, 'a scrollbar at 375');
  });
});

test('contentWidth: false turns the compensation off again', async () => {
  await withHarness(async (page) => {
    const conditions = await page.evaluate(async (url) => {
      await widthHarness.open(url, { width: 320, height: 600, contentWidth: true });
      return widthHarness.setWidth(320, { contentWidth: false });
    }, TALL);
    assert.equal(conditions.actual.width, 320);
    assert.equal(conditions.contentWidth, undefined);
    assert.ok(conditions.warning);
  });
});

test('a sweep with contentWidth on measures content widths and restores the content width it started from', async () => {
  await withHarness(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 320, height: 600, contentWidth: true }), TALL);
    await evaluateFile(page, 'skills/observe-visual/scripts/visual-probes.js');
    await evaluateFile(page, 'skills/observe-visual/scripts/width-sweep.js');
    const after = await page.evaluate(async () => {
      const summary = await widthSweep.run({ min: 320, max: 400, step: 40 });
      return { summary, conditions: widthHarness.conditions() };
    });
    assert.deepEqual(after.summary.errors, [], 'no width fails because the frame is wider than the content');
    assert.equal(after.summary.complete, true);
    assert.equal(after.summary.restored.width, 320);
    assert.deepEqual(after.conditions.contentWidth, { requested: 320, layoutWidth: 320 });
  });
});

test('a contentWidth that is not a boolean is invalid-option', async () => {
  await withHarness(async (page) => {
    const failure = await page.evaluate(async (url) => {
      try {
        await widthHarness.open(url, { width: 320, contentWidth: 'yes' });
        return null;
      } catch (error) {
        return { code: error.code, message: error.message };
      }
    }, TALL);
    assert.equal(failure?.code, 'invalid-option');
    assert.match(failure.message, /contentWidth/);
  });
});
