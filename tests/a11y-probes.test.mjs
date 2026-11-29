// Measured accessibility: contrast from pixels (probe fields plus pixel-contrast.py),
// focus visibility (focusState plus diff-captures.py) and reflow at 320 CSS pixels.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROBES_PATH, REPO_ROOT, evaluateFile, startServer, startSession } from './helpers/browser.mjs';

const A11Y_PATH = 'skills/observe-visual/scripts/a11y-probes.js';
const HARNESS_PATH = 'skills/observe-visual/scripts/width-harness.js';
const SCRIPTS = join(REPO_ROOT, 'skills', 'observe-visual', 'scripts');
const PYTHON = process.env.PYTHON || 'python';

let session;
let workDir;

before(async () => {
  session = await startSession();
  workDir = await mkdtemp(join(tmpdir(), 'a11y-probes-'));
});

after(async () => {
  await session.close();
  await rm(workDir, { recursive: true, force: true });
});

const open = async (fixture, { context = session.context, width } = {}) => {
  const page = await context.newPage();
  if (width) await page.setViewportSize({ width, height: 700 });
  await page.goto(`${session.origin}/tests/fixtures/${fixture}`);
  await evaluateFile(page, PROBES_PATH);
  await evaluateFile(page, A11Y_PATH);
  return page;
};

const withPage = (fixture, body, options) => async () => {
  const page = await open(fixture, options);
  try {
    await body(page);
  } finally {
    await page.close();
  }
};

// Run a Python script; resolves with { code, stdout, stderr }.
const python = (script, args, input) => new Promise((resolve) => {
  const child = execFile(PYTHON, [join(SCRIPTS, script), ...args], { maxBuffer: 1 << 24 }, (error, stdout, stderr) => {
    resolve({ code: error ? error.code : 0, stdout, stderr });
  });
  if (input !== undefined) child.stdin.end(input);
});

// ---- A. Contrast from pixels -------------------------------------------------

test('unknownBackground entries carry what pixel-contrast.py needs and keep their old fields', withPage('a11y-contrast.html', async (page) => {
  const result = await page.evaluate(() => globalThis.visualProbes.lowContrast('#bar'));
  const [entry] = result.unknownBackground;
  assert.equal(entry.kind, 'unknown');
  assert.match(entry.behind, /gradient/);
  assert.equal(entry.textColor, 'rgba(255, 255, 255, 1)');
  assert.equal(entry.fontSize, 16);
  assert.equal(entry.required, 4.5);
  assert.equal(entry.box.length, 4);
  const [x0, y0, x1, y1] = entry.textBox;
  assert.ok(x0 >= 40 && x1 > x0 + 100 && y1 - y0 <= 24, `tight box ${entry.textBox}`);
  assert.deepEqual(Object.keys(entry).sort(), ['behind', 'box', 'element', 'fontSize', 'kind', 'required', 'textBox', 'textColor'],
    'the entry is slim: no fontWeight, viewport, page or devicePixelRatio');
  assert.deepEqual(result.origin, { x: 0, y: 0, scrollX: 0, scrollY: 0, devicePixelRatio: 1 }, 'stated once for all entries');
}));

test('unknownBackground folds opacity into the text colour; the origin carries the scroll', withPage('a11y-contrast.html', async (page) => {
  const result = await page.evaluate(() => {
    document.body.style.height = '3000px';
    window.scrollTo(0, 100);
    return globalThis.visualProbes.lowContrast('#fade');
  });
  assert.equal(result.unknownBackground[0].textColor, 'rgba(0, 0, 0, 0.5)');
  assert.equal(result.origin.scrollY, 100);
  assert.equal(result.origin.scrollX, 0);
}));

test('the origin of lowContrast inside an iframe is the frame offset in the top-level viewport', async () => {
  const page = await session.context.newPage();
  try {
    await page.goto(`${session.origin}/tests/fixtures/regions-frame.html`);
    const frame = page.frames().find((f) => f.name() === 'inner');
    await evaluateFile(frame, PROBES_PATH);
    const origin = await frame.evaluate(() => globalThis.visualProbes.lowContrast('body').origin);
    assert.deepEqual(origin, { x: 103, y: 53, scrollX: 0, scrollY: 0, devicePixelRatio: 1 });
  } finally {
    await page.close();
  }
});

test('a large size sets the lower required ratio', withPage('a11y-contrast.html', async (page) => {
  const entry = await page.evaluate(() => {
    document.getElementById('bar').style.fontSize = '24px';
    return globalThis.visualProbes.lowContrast('#bar').unknownBackground[0];
  });
  assert.equal(entry.required, 3);
}));

test('end to end: the probe output piped to pixel-contrast.py on a real screenshot', withPage('a11y-contrast.html', async (page) => {
  const probe = await page.evaluate(() => globalThis.visualProbes.lowContrast('body'));
  assert.equal(probe.unknownBackground.length, 3);
  const shot = join(workDir, 'contrast.png');
  await page.screenshot({ path: shot });
  const done = await python('pixel-contrast.py', [shot], JSON.stringify(probe));
  assert.equal(done.code, 0, done.stderr);
  const { results } = JSON.parse(done.stdout);
  const byName = (name) => results.find((r) => r.element.includes(name));
  const bar = byName('#bar');
  assert.equal(bar.verdict, 'below', JSON.stringify(bar));
  assert.ok(bar.worstRatio < 4.5 && bar.worstRatio >= 3, `worst ${bar.worstRatio}`);
  assert.ok(bar.typicalRatio > bar.worstRatio);
  assert.equal(byName('#safe').verdict, 'passes', JSON.stringify(byName('#safe')));
  assert.ok(byName('#safe').worstRatio > 9);
  assert.equal(byName('#fade').verdict, 'below', JSON.stringify(byName('#fade')));
}));

test('end to end at a device pixel ratio of 2 uses the ratio from the probe', async () => {
  const context = await session.browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  try {
    const page = await open('a11y-contrast.html', { context });
    const probe = await page.evaluate(() => globalThis.visualProbes.lowContrast('#bar'));
    const shot = join(workDir, 'contrast2x.png');
    await page.screenshot({ path: shot });
    const done = await python('pixel-contrast.py', [shot], JSON.stringify(probe));
    assert.equal(done.code, 0, done.stderr);
    const [result] = JSON.parse(done.stdout).results;
    assert.equal(result.verdict, 'below');
    assert.equal(result.box[0], probe.unknownBackground[0].textBox[0] * 2);
  } finally {
    await context.close();
  }
});

// ---- B. Focus visibility -----------------------------------------------------

const focusState = (page) => page.evaluate(() => globalThis.a11yProbes.focusState());

test('focusState reports that nothing is focused when the body is active', withPage('a11y-focus.html', async (page) => {
  const state = await focusState(page);
  assert.equal(state.focused, false);
  assert.equal(state.element, 'body');
  assert.match(state.note, /Tab/);
}));

test('focusState after a real Tab: element, :focus-visible, outline and the padded box', withPage('a11y-focus.html', async (page) => {
  await page.keyboard.press('Tab');
  const state = await focusState(page);
  assert.equal(state.focused, true);
  assert.match(state.element, /^button#ring/);
  assert.deepEqual(state.box, [40, 40, 160, 80]);
  assert.equal(state.focusVisible, true);
  assert.match(state.outline, /^3px solid rgb\(255, 0, 255\)/);
  assert.match(state.outline, /offset 2px/);
  assert.equal(state.boxShadow, 'none');
  assert.deepEqual(state.expectChangeIn.css, [33, 33, 167, 87]);
  assert.deepEqual(state.expectChangeIn.image, [33, 33, 167, 87]);
  assert.equal(state.expectChangeIn.arg, '33,33,167,87');
}));

test('focusState reports no outline for outline: none and still gives a box', withPage('a11y-focus.html', async (page) => {
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  const state = await focusState(page);
  assert.match(state.element, /^button#bare/);
  assert.equal(state.focusVisible, true);
  assert.equal(state.outline, 'none');
  assert.deepEqual(state.expectChangeIn.css, [38, 238, 162, 282]);
}));

test('focusState: a mouse click does not match :focus-visible on a button', withPage('a11y-focus.html', async (page) => {
  await page.mouse.click(60, 260);
  const state = await focusState(page);
  assert.match(state.element, /^button#bare/);
  assert.equal(state.focusVisible, false);
}));

test('focusState pads for a box-shadow ring and for the device pixel ratio', async () => {
  const context = await session.browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  try {
    const page = await open('a11y-focus-edge.html', { context });
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    const state = await focusState(page);
    assert.match(state.element, /^button#shadowed/);
    assert.match(state.boxShadow, /0px 0px 0px 4px/);
    assert.deepEqual(state.expectChangeIn.css, [14, 74, 126, 116]);
    assert.deepEqual(state.expectChangeIn.image, [28, 148, 252, 232]);
    assert.equal(state.expectChangeIn.devicePixelRatio, 2);
  } finally {
    await context.close();
  }
});

test('focusState finds focus inside an open shadow root', withPage('a11y-focus-edge.html', async (page) => {
  await page.evaluate(() => document.getElementById('host').shadowRoot.getElementById('deep').focus());
  const state = await focusState(page);
  assert.match(state.element, /^button#deep/);
  assert.equal(state.inShadowRoot, true);
  assert.deepEqual(state.box, [205, 25, 325, 55]);
}));

test('focusState follows focus into a same-origin iframe and translates its box', withPage('a11y-focus-edge.html', async (page) => {
  await page.evaluate(() => document.getElementById('inner').contentDocument.getElementById('innerbtn').focus());
  const state = await focusState(page);
  assert.match(state.element, /^button#innerbtn/);
  assert.match(state.frame, /iframe#inner/);
  // frame at (100, 150) + 3 px border + 5 px padding
  assert.deepEqual(state.box, [118, 178, 198, 208]);
}));

test('focusState run inside the iframe gives the same top-level box', async () => {
  const page = await session.context.newPage();
  try {
    await page.goto(`${session.origin}/tests/fixtures/a11y-focus-edge.html`);
    const frame = page.frames().find((f) => f !== page.mainFrame());
    await evaluateFile(frame, PROBES_PATH);
    await evaluateFile(frame, A11Y_PATH);
    await frame.evaluate(() => document.getElementById('innerbtn').focus());
    const state = await frame.evaluate(() => globalThis.a11yProbes.focusState());
    assert.deepEqual(state.box, [118, 178, 198, 208]);
  } finally {
    await page.close();
  }
});

test('focusState flags a focused element outside the viewport', withPage('a11y-focus-edge.html', async (page) => {
  await page.evaluate(() => document.getElementById('far').focus({ preventScroll: true }));
  const state = await focusState(page);
  assert.equal(state.offscreen, true);
  assert.match(state.note, /scroll/i);
  assert.deepEqual(state.box, [20, 2000, 120, 2030]);
}));

test('focusState on a cross-origin iframe says it cannot look inside', async () => {
  const other = await startServer();
  const page = await open('a11y-focus-edge.html');
  try {
    await page.evaluate((url) => new Promise((resolve) => {
      const frame = document.createElement('iframe');
      frame.id = 'foreign';
      frame.style.cssText = 'position:absolute;left:500px;top:20px;width:200px;height:80px';
      frame.addEventListener('load', resolve);
      frame.src = url;
      document.body.append(frame);
    }), `${other.origin}/tests/fixtures/a11y-focus-edge-inner.html`);
    await page.evaluate(() => document.getElementById('foreign').focus());
    const state = await focusState(page);
    assert.equal(state.crossOrigin, true);
    assert.match(state.element, /iframe#foreign/);
    assert.match(state.note, /cross-origin/);
  } finally {
    await page.close();
    await other.close();
  }
});

test('focusState changes nothing: same focus, same markup, same scroll', withPage('a11y-focus-edge.html', async (page) => {
  await page.keyboard.press('Tab');
  const snapshot = () => page.evaluate(() => ({
    active: document.activeElement.id,
    html: document.documentElement.outerHTML,
    scroll: [scrollX, scrollY],
  }));
  const before = await snapshot();
  await focusState(page);
  assert.deepEqual(await snapshot(), before);
}));

test('end to end: focus ring shows a change, outline: none does not', withPage('a11y-focus.html', async (page) => {
  const shot = (name) => join(workDir, `${name}.png`);
  const diff = async (before, after, state) => {
    const done = await python('diff-captures.py', [before, after, '--out', join(workDir, 'diff'),
      '--expect-change-in', state.expectChangeIn.arg, '--scale-factor', String(state.expectChangeIn.devicePixelRatio)]);
    assert.equal(done.code, 0, done.stderr);
    return JSON.parse(done.stdout);
  };

  await page.screenshot({ path: shot('start') });
  await page.keyboard.press('Tab');
  await page.screenshot({ path: shot('ring') });
  const ringState = await focusState(page);
  assert.match(ringState.element, /button#ring/);
  assert.equal((await diff(shot('start'), shot('ring'), ringState)).expectedChange, true);

  await page.keyboard.press('Tab');
  await page.screenshot({ path: shot('bare') });
  const bareState = await focusState(page);
  assert.match(bareState.element, /button#bare/);
  assert.equal((await diff(shot('ring'), shot('bare'), bareState)).expectedChange, false);
}));

// ---- C. Reflow at 320 CSS pixels ---------------------------------------------

const reflow = (page) => page.evaluate(() => globalThis.a11yProbes.reflow());
const names = (list) => list.map((entry) => entry.element);
const find = (list, text) => list.find((entry) => entry.element.includes(text));

test('reflow finds the sideways scroll, marks exempt kinds, and lists nested scrollers and cut text', withPage('a11y-reflow-bad.html', async (page) => {
  const result = await reflow(page);
  assert.equal(result.measuredWidth, 320);
  assert.equal(result.atExpectedWidth, true);
  assert.equal(result.warning, undefined);
  assert.equal(result.pageScrollsSideways, true);
  assert.equal(find(result.offenders, 'div#wide').mayBeExempt, null);
  assert.deepEqual(find(result.offenders, 'div#wide').box, [0, 0, 600, 40]);
  assert.equal(find(result.offenders, 'table#grid').mayBeExempt, 'table');
  assert.ok(!names(result.offenders).some((n) => /^(tbody|tr|td)/.test(n)), 'only the outermost offender is listed');
  assert.ok(!names(result.offenders).some((n) => n.includes('scroller')), 'content inside a scroller is not a page offender');
  assert.equal(find(result.sideScrollers, 'div#scroller').mayBeExempt, null);
  assert.equal(find(result.sideScrollers, 'div#tablescroll').mayBeExempt, 'table');
  assert.ok(find(result.sideScrollers, 'div#scroller').scrollWidth >= 900);
  assert.equal(find(result.contentLoss, 'div#cut').ellipsis, false);
  assert.equal(find(result.contentLoss, 'div#ell').ellipsis, true);
  assert.ok(find(result.contentLoss, 'div#cut').hiddenWidth > 0);
  assert.equal(result.outcome, 'fails');
}, { width: 320 }));

test('reflow warns when the page is not 320 CSS pixels wide', withPage('a11y-reflow-bad.html', async (page) => {
  const result = await reflow(page);
  assert.equal(result.measuredWidth, 1280);
  assert.equal(result.atExpectedWidth, false);
  assert.match(result.warning, /320/);
  assert.match(result.warning, /1280/);
}));

test('reflow passes a fluid page; a scrolling data table is only maybe exempt', withPage('a11y-reflow-ok.html', async (page) => {
  const result = await reflow(page);
  assert.equal(result.pageScrollsSideways, false);
  assert.deepEqual(result.offenders, []);
  assert.deepEqual(result.contentLoss, []);
  assert.equal(result.sideScrollers.length, 1);
  assert.equal(result.sideScrollers[0].mayBeExempt, 'table');
  assert.equal(result.outcome, 'maybe-exempt');
  await page.evaluate(() => document.getElementById('tablescroll').remove());
  const clean = await reflow(page);
  assert.equal(clean.outcome, 'passes');
  assert.deepEqual(clean.sideScrollers, []);
}, { width: 320 }));

test('reflow reports content that overflow-x hidden on the page makes unreachable', withPage('a11y-reflow-clip.html', async (page) => {
  const result = await reflow(page);
  assert.equal(result.pageScrollsSideways, false);
  assert.equal(result.contentLoss.length, 1);
  assert.match(result.contentLoss[0].element, /div#wide/);
  assert.match(result.contentLoss[0].reason, /page/);
  assert.equal(result.outcome, 'fails');
}, { width: 320 }));

test('reflow results carry a box and work with visualProbes.regions()', withPage('a11y-reflow-bad.html', async (page) => {
  const { regions } = await page.evaluate(() => globalThis.visualProbes.regions(globalThis.a11yProbes.reflow()));
  assert.ok(regions.length >= 5);
  assert.ok(regions.every((r) => r.probe === 'reflow' && /^reflow\d+$/.test(r.id)));
  assert.ok(regions.some((r) => r.label.includes('div#wide') && /may be exempt|spans/.test(r.measure)));
  assert.ok(regions.some((r) => r.label.includes('div#cut') && /cut off/.test(r.measure)));
}, { width: 320 }));

test('reflow changes nothing on the page', withPage('a11y-reflow-bad.html', async (page) => {
  const snapshot = () => page.evaluate(() => ({ html: document.documentElement.outerHTML, scroll: [scrollX, scrollY] }));
  const before = await snapshot();
  await reflow(page);
  assert.deepEqual(await snapshot(), before);
}, { width: 320 }));

test('reflow runs in a 320 px frame made by the width harness', async () => {
  const page = await session.context.newPage();
  try {
    await page.goto(`${session.origin}/tests/fixtures/harness-other.html`);
    await evaluateFile(page, HARNESS_PATH);
    await evaluateFile(page, PROBES_PATH);
    await evaluateFile(page, A11Y_PATH);
    const result = await page.evaluate(async (url) => {
      await globalThis.widthHarness.open(url, { width: 320, height: 700 });
      const inFrame = globalThis.a11yProbes.installIn(globalThis.widthHarness.frame);
      return inFrame.reflow();
    }, '/tests/fixtures/a11y-reflow-bad.html');
    assert.equal(result.measuredWidth, 320);
    assert.equal(result.atExpectedWidth, true);
    assert.equal(result.pageScrollsSideways, true);
  } finally {
    await page.close();
  }
});

test('a11yProbes is frozen and exposes the documented probes', withPage('a11y-focus.html', async (page) => {
  const api = await page.evaluate(() => ({
    frozen: Object.isFrozen(globalThis.a11yProbes),
    keys: Object.keys(globalThis.a11yProbes).sort(),
  }));
  assert.equal(api.frozen, true);
  assert.deepEqual(api.keys, ['focusState', 'installIn', 'reflow']);
}));

test('the probe script files exist where the skill expects them', async () => {
  for (const name of ['a11y-probes.js', 'visual-probes.js', 'pixel-contrast.py']) {
    assert.ok((await readFile(join(SCRIPTS, name), 'utf8')).length > 0);
  }
  await writeFile(join(workDir, 'ok'), '');
});

// ---- Review fixes ---------------------------------------------------------------

test('a small icon, code or role=img inside a wide block does not excuse it', withPage('a11y-reflow-icon.html', async (page) => {
  const result = await reflow(page);
  for (const id of ['div#icon', 'div#inlinecode', 'div#roleimg']) {
    assert.equal(find(result.offenders, id).mayBeExempt, null, id);
  }
  assert.equal(find(result.offenders, 'table').mayBeExempt, 'table', 'a data table that is itself too wide stays exempt');
  assert.equal(result.outcome, 'fails');
}, { width: 320 }));

test('reflow ignores the children of an off-canvas fixed drawer', withPage('a11y-reflow-fixed.html', async (page) => {
  const result = await reflow(page);
  assert.equal(result.pageScrollsSideways, false);
  assert.deepEqual(result.offenders, []);
  assert.equal(result.outcome, 'passes');
}, { width: 320 }));

test('reflow still lists an offender when the page is scrolled sideways', withPage('a11y-reflow-bad.html', async (page) => {
  const result = await page.evaluate(() => {
    window.scrollTo(280, 0);
    return { scrollX: window.scrollX, reflow: globalThis.a11yProbes.reflow() };
  });
  assert.equal(result.scrollX, 280);
  const wide = find(result.reflow.offenders, 'div#wide');
  assert.ok(wide, 'the 600 px block is still an offender at scrollX 280');
  assert.deepEqual([wide.left, wide.right], [0, 600], 'left and right are document coordinates');
  assert.deepEqual(wide.box, [-280, 0, 320, 40], 'the box stays in the viewport, where a capture would show it');
}, { width: 320 }));

test('a11yProbes.installIn reinstalls an old visualProbes in the frame', async () => {
  const page = await open('regions-frame.html');
  try {
    const frame = page.frames().find((f) => f.name() === 'inner');
    await frame.evaluate(() => { globalThis.visualProbes = Object.freeze({ describe: () => 'old' }); });
    const result = await page.evaluate(() => {
      const inFrame = globalThis.a11yProbes.installIn(document.querySelector('iframe'));
      return { hasReflow: typeof inFrame.reflow, internals: Object.keys(document.querySelector('iframe').contentWindow.visualProbes.internals || {}) };
    });
    assert.equal(result.hasReflow, 'function');
    assert.equal(result.internals.length, 3);
  } finally {
    await page.close();
  }
});

test('a11yProbes.installIn names the version mismatch when the frame cannot be updated', async () => {
  const page = await open('regions-frame.html');
  try {
    const frame = page.frames().find((f) => f.name() === 'inner');
    await frame.evaluate(() => Object.defineProperty(globalThis, 'visualProbes', { value: Object.freeze({ describe: () => 'old' }), writable: false, configurable: false }));
    const message = await page.evaluate(() => {
      try {
        globalThis.a11yProbes.installIn(document.querySelector('iframe'));
        return '';
      } catch (error) {
        return error.message;
      }
    });
    assert.match(message, /version/i);
    assert.match(message, /internals/);
    assert.doesNotMatch(message, /content security policy/);
  } finally {
    await page.close();
  }
});

test('the origin reports the window size, scrollbar included, next to the content area', withPage('a11y-focus-edge.html', async (page) => {
  const origin = await page.evaluate(() => ({ ...globalThis.visualProbes.internals.topLevelOrigin(), inner: [innerWidth, innerHeight] }));
  assert.deepEqual([origin.windowWidth, origin.windowHeight], origin.inner);
  assert.ok(origin.viewportWidth <= origin.windowWidth);
}));

test('reflow lists only the outermost offender when a narrow box sits between two wide ones', withPage('a11y-reflow-nested.html', async (page) => {
  const result = await reflow(page);
  assert.deepEqual(names(result.offenders), ['section#outer "inner"']);
}, { width: 320 }));
