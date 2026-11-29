// Checks the width harness: a same-origin iframe of a chosen size, hosted by an
// outer page, with the visual probes installed inside it.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { PROBES_PATH, evaluateFile, startSession } from './helpers/browser.mjs';

const HARNESS_PATH = 'skills/observe-visual/scripts/width-harness.js';
const PAGE = '/tests/fixtures/harness-page.html';
const OTHER = '/tests/fixtures/harness-other.html';
const NOTE = '/tests/fixtures/harness-note.txt';
const ASSET = '/skills/observe-visual/assets/width-harness.html';
const HTML = '<!doctype html><title>t</title><p>content</p>';

let session;
let headerServer;

// A tiny server that can set response headers and delay responses.
const startHeaderServer = async () => {
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://host');
    const headers = { 'content-type': 'text/html; charset=utf-8' };
    if (pathname === '/deny') headers['x-frame-options'] = 'DENY';
    if (pathname === '/csp') headers['content-security-policy'] = "frame-ancestors 'none'";
    if (pathname === '/outer.txt') headers['content-type'] = 'text/plain; charset=utf-8';
    if (pathname === '/outer-frame-src.txt') {
      headers['content-type'] = 'text/plain; charset=utf-8';
      headers['content-security-policy'] = "frame-src 'none'";
    }
    if (pathname === '/csp-eval') headers['content-security-policy'] = "script-src 'self'";
    if (pathname === '/hang') {
      res.writeHead(200, headers);
      res.write('<!doctype html><title>hang</title><p>partial');
      return;
    }
    const send = () => {
      res.writeHead(200, headers);
      res.end(HTML);
    };
    if (pathname === '/slow') setTimeout(send, 3000).unref();
    else send();
  });
  await new Promise((listening) => server.listen(0, '127.0.0.1', listening));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((closed) => {
      server.closeAllConnections();
      server.close(closed);
    }),
  };
};

before(async () => {
  session = await startSession();
  headerServer = await startHeaderServer();
});

after(async () => {
  await session.close();
  await headerServer.close();
});

// Open an outer page, evaluate the harness in it, run the body, close the page.
const withOuter = async (url, body, { probes = false } = {}) => {
  const page = await session.newPage();
  try {
    await page.goto(url);
    await evaluateFile(page, HARNESS_PATH);
    if (probes) await evaluateFile(page, PROBES_PATH);
    return await body(page);
  } finally {
    await page.close();
  }
};

const withNote = (body, options) => withOuter(`${session.origin}${NOTE}`, body, options);

// Run an in-page action and return the error it raised, or null.
const failureOf = (page, source, arg) => page.evaluate(async ({ source: code, arg: argument }) => {
  const action = (0, eval)(code);
  try {
    await action(globalThis.widthHarness, argument);
    return null;
  } catch (error) {
    return { name: error.name, code: error.code, message: error.message };
  }
}, { source, arg });

const frameState = (page) => page.evaluate(() => {
  const win = widthHarness.frame.contentWindow;
  return {
    inner: win.innerWidth,
    innerHeight: win.innerHeight,
    narrow: win.matchMedia('(max-width: 600px)').matches,
    banner: win.getComputedStyle(win.document.getElementById('banner')).backgroundColor,
  };
});

test('the frame viewport has the requested width and media queries respond to it', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 390, height: 600 }), PAGE);
    const phone = await frameState(page);
    assert.equal(phone.inner, 390);
    assert.equal(phone.innerHeight, 600);
    assert.equal(phone.narrow, true);
    assert.equal(phone.banner, 'rgb(200, 0, 0)');

    await page.evaluate(() => widthHarness.setWidth(900));
    const desktop = await frameState(page);
    assert.equal(desktop.inner, 900);
    assert.equal(desktop.narrow, false);
    assert.equal(desktop.banner, 'rgb(0, 200, 0)');
  });
});

test('many setWidth calls in a row each end at the requested width', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 1000 }), PAGE);
    const widths = await page.evaluate(async () => {
      const seen = [];
      for (const width of [320, 375, 414, 768, 1024, 360]) {
        await widthHarness.setWidth(width);
        seen.push([width, widthHarness.frame.contentWindow.innerWidth]);
      }
      return seen;
    });
    for (const [wanted, actual] of widths) assert.equal(actual, wanted);
  });
});

test('setSize changes the height and keeps the width when it is omitted', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 400, height: 500 }), PAGE);
    await page.evaluate(() => widthHarness.setSize({ height: 650 }));
    const state = await frameState(page);
    assert.equal(state.inner, 400);
    assert.equal(state.innerHeight, 650);
  });
});

test('conditions report requested and actual size, scrollbar and fidelity gaps', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 400, height: 500 }), PAGE);
    const conditions = await page.evaluate(() => widthHarness.conditions());
    assert.deepEqual(conditions.requested, { width: 400, height: 500 });
    assert.equal(conditions.actual.width, 400);
    assert.equal(conditions.actual.height, 500);
    assert.equal(conditions.actual.layoutWidth + conditions.actual.scrollbarWidth, 400);
    assert.equal(conditions.matchesRequested, true);
    assert.equal(typeof conditions.devicePixelRatio, 'number');
    const gaps = conditions.fidelityGaps.join(' | ');
    for (const topic of [/touch/i, /hover/i, /cookies/i, /scrollbar/i, /engine/i]) {
      assert.match(gaps, topic);
    }
  });
});

test('the probes install in the frame and measure at the frame width', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 400 }), PAGE);
    const narrow = await page.evaluate(() => widthHarness.probes().horizontalOverflow());
    assert.equal(narrow.pageScrollsSideways, true);
    assert.ok(narrow.offenders.some((entry) => /wide/.test(entry.element)));

    await page.evaluate(() => widthHarness.setWidth(800));
    const survey = await page.evaluate(() => widthHarness.probes().survey('body'));
    assert.match(survey.conditions.viewport, /^800x/);
    assert.equal(survey.horizontalOverflow.pageScrollsSideways, false);
  }, { probes: true });
});

test('probes() reinstalls them after the frame reloads or navigates', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 400 }), PAGE);
    await page.evaluate(() => widthHarness.probes());
    assert.equal(await page.evaluate(() => typeof widthHarness.frame.contentWindow.visualProbes), 'object');

    await page.evaluate(() => widthHarness.reload());
    assert.equal(await page.evaluate(() => typeof widthHarness.frame.contentWindow.visualProbes), 'undefined');
    const afterReload = await page.evaluate(() => widthHarness.probes().horizontalOverflow().viewportWidth > 0);
    assert.equal(afterReload, true);

    await page.evaluate(async (url) => {
      const { frame } = widthHarness;
      await new Promise((loaded) => {
        frame.addEventListener('load', loaded, { once: true });
        frame.src = url;
      });
    }, OTHER);
    const afterNavigation = await page.evaluate(() => widthHarness.probes().describe(document.body) && widthHarness.frame.contentDocument.title);
    assert.equal(afterNavigation, 'harness other');
  }, { probes: true });
});

test('probes() says what to do when visualProbes is missing in the outer page', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 400 }), PAGE);
    const failure = await failureOf(page, '(h) => h.probes()');
    assert.equal(failure.code, 'probes-missing');
    assert.match(failure.message, /visual-probes\.js/);
  });
});

test('the harness adds nothing to the page under test', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 500 }), PAGE);
    const snapshot = () => page.evaluate(() => {
      const win = widthHarness.frame.contentWindow;
      return { html: win.document.documentElement.outerHTML, globals: Object.getOwnPropertyNames(win).sort() };
    });
    const before = await snapshot();
    await page.evaluate(async () => {
      await widthHarness.setWidth(320);
      await widthHarness.setSize({ width: 700, height: 400 });
      widthHarness.conditions();
      widthHarness.frameOffset();
    });
    assert.deepEqual(await snapshot(), before);
  });
});

test('a document with no host UI gets one, and evaluating the script twice keeps the frame', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 400 }), PAGE);
    await evaluateFile(page, HARNESS_PATH);
    const state = await page.evaluate(async () => {
      await widthHarness.setWidth(333);
      return { frames: document.querySelectorAll('iframe').length, inner: widthHarness.frame.contentWindow.innerWidth };
    });
    assert.deepEqual(state, { frames: 1, inner: 333 });
  });
});

test('the static host page opens the frame from its query string and reuses the script', async () => {
  const query = `url=${encodeURIComponent(PAGE)}&width=360&height=300`;
  await withOuter(`${session.origin}${ASSET}?${query}`, async (page) => {
    await page.evaluate(() => globalThis.widthHarnessReady);
    const state = await frameState(page);
    assert.equal(state.inner, 360);
    assert.equal(state.narrow, true);
    assert.equal(await page.evaluate(() => document.querySelectorAll('iframe').length), 1);
  }, { probes: true });
});

// Decode a PNG in a blank page and read pixels at the given points.
const pixelsOf = async (png, points) => {
  const page = await session.newPage();
  try {
    return await page.evaluate(async ({ base64, at }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      return at.map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)]);
    }, { base64: png.toString('base64'), at: points });
  } finally {
    await page.close();
  }
};

test('frameOffset translates a rectangle measured in the frame to outer page coordinates', async () => {
  const query = `url=${encodeURIComponent(PAGE)}&width=360&height=300`;
  await withOuter(`${session.origin}${ASSET}?${query}`, async (page) => {
    await page.evaluate(() => globalThis.widthHarnessReady);
    const { offset, marker } = await page.evaluate(() => {
      const box = widthHarness.frame.contentDocument.getElementById('marker').getBoundingClientRect();
      return { offset: widthHarness.frameOffset(), marker: { left: box.left, top: box.top, width: box.width, height: box.height } };
    });
    assert.ok(offset.top > 0, 'the host page has a bar above the frame');
    assert.equal(offset.scale, 1);
    assert.equal(offset.width, 360);
    assert.equal(offset.height, 300);

    const pad = 4;
    const clip = {
      x: offset.left + marker.left - pad,
      y: offset.top + marker.top - pad,
      width: marker.width + 2 * pad,
      height: marker.height + 2 * pad,
    };
    const png = await page.screenshot({ clip });
    const [outside, justOutside, inside, center, lastInside] = await pixelsOf(png, [
      [0, 0], [pad - 1, pad - 1], [pad, pad], [pad + 20, pad + 15], [pad + 39, pad + 29],
    ]);
    assert.notDeepEqual(outside, [255, 0, 0]);
    assert.notDeepEqual(justOutside, [255, 0, 0]);
    assert.deepEqual(inside, [255, 0, 0]);
    assert.deepEqual(center, [255, 0, 0]);
    assert.deepEqual(lastInside, [255, 0, 0]);
  });
});

test('frameOffset follows the outer scroll and flags a frame wider than the window', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 1600, height: 1500 }), PAGE);
    const before = await page.evaluate(() => widthHarness.frameOffset());
    assert.equal(before.fullyVisible, false);
    assert.equal(before.scale, 1);
    assert.equal(before.width, 1600);
    assert.ok(before.outerViewport.width < 1600);
    await page.evaluate(() => scrollTo(0, 200));
    const after = await page.evaluate(() => widthHarness.frameOffset());
    assert.equal(after.top, before.top - 200);
    assert.equal(after.outerScroll.y, 200);
  });
});

test('a narrow frame in a wide window reports that it is fully visible', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 360, height: 400 }), PAGE);
    const offset = await page.evaluate(() => widthHarness.frameOffset());
    assert.equal(offset.fullyVisible, true);
  });
});

test('a cross-origin URL is refused before anything loads', async () => {
  await withNote(async (page) => {
    const other = session.origin.replace('127.0.0.1', 'localhost');
    const failure = await failureOf(page, '(h, url) => h.open(url, { width: 400 })', `${other}${PAGE}`);
    assert.equal(failure.code, 'cross-origin');
    assert.match(failure.message, /origin/);
    assert.equal(await page.evaluate(() => document.querySelectorAll('iframe').length), 0);
  });
});

test('a frame refused by X-Frame-Options is reported', async () => {
  await withOuter(`${headerServer.origin}/outer.txt`, async (page) => {
    const failure = await failureOf(page, '(h) => h.open("/deny", { width: 400 })');
    assert.equal(failure.code, 'frame-refused');
    assert.match(failure.message, /X-Frame-Options/);
  });
});

test('a frame refused by CSP frame-ancestors is reported', async () => {
  await withOuter(`${headerServer.origin}/outer.txt`, async (page) => {
    const failure = await failureOf(page, '(h) => h.open("/csp", { width: 400 })');
    assert.equal(failure.code, 'frame-refused');
    assert.match(failure.message, /frame-ancestors/);
  });
});

test('a page that does not load in time raises a timeout', async () => {
  await withOuter(`${headerServer.origin}/outer.txt`, async (page) => {
    const failure = await failureOf(page, '(h) => h.open("/slow", { width: 400, timeoutMs: 300 })');
    assert.equal(failure.code, 'timeout');
    assert.match(failure.message, /300 ms/);
  });
});

test('a frame that later navigates to another origin is reported by every call that needs it', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 400 }), PAGE);
    const other = session.origin.replace('127.0.0.1', 'localhost');
    await page.evaluate(async (url) => {
      const { frame } = widthHarness;
      await new Promise((loaded) => {
        frame.addEventListener('load', loaded, { once: true });
        frame.src = url;
      });
    }, `${other}${OTHER}`);
    for (const source of ['(h) => h.setWidth(320)', '(h) => h.conditions()', '(h) => h.probes()', '(h) => h.reload()']) {
      const failure = await failureOf(page, source);
      assert.equal(failure.code, 'navigated-away', source);
      assert.match(failure.message, /another origin/);
    }
  }, { probes: true });
});

test('invalid sizes are rejected with a clear message', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 400 }), PAGE);
    const bad = [0, -5, 1.5, NaN, Infinity, '300', null, 10001, {}];
    for (const value of bad) {
      const failure = await failureOf(page, '(h, v) => h.setWidth(v)', value);
      assert.equal(failure?.code, 'invalid-size', `setWidth(${String(value)})`);
      assert.match(failure.message, /width/);
    }
    const heightFailure = await failureOf(page, '(h) => h.setSize({ width: 400, height: 0 })');
    assert.equal(heightFailure.code, 'invalid-size');
    assert.match(heightFailure.message, /height/);
    const missing = await failureOf(page, '(h, url) => h.open(url, {})', PAGE);
    assert.equal(missing.code, 'invalid-size');
    const noOptions = await failureOf(page, '(h, url) => h.open(url)', PAGE);
    assert.equal(noOptions.code, 'invalid-size');
    assert.equal((await frameState(page)).inner, 400, 'a rejected size leaves the frame unchanged');
  });
});

test('calls before open() say that no frame is open', async () => {
  await withNote(async (page) => {
    for (const source of ['(h) => h.setWidth(320)', '(h) => h.conditions()', '(h) => h.frameOffset()', '(h) => h.probes()']) {
      const failure = await failureOf(page, source);
      assert.equal(failure.code, 'not-open', source);
      assert.match(failure.message, /open\(/);
    }
    assert.equal(await page.evaluate(() => widthHarness.frame), null);
  }, { probes: true });
});

test('close removes the frame', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 400 }), PAGE);
    await page.evaluate(() => widthHarness.close());
    assert.equal(await page.evaluate(() => document.querySelectorAll('iframe').length), 0);
    assert.equal(await page.evaluate(() => widthHarness.frame), null);
  });
});

test('the public object is frozen', async () => {
  await withNote(async (page) => {
    assert.equal(await page.evaluate(() => Object.isFrozen(widthHarness)), true);
  });
});

// ---- Review fixes ----

const BUSTER = '/tests/fixtures/harness-buster.html';
const outerOnHeaderServer = (body, options) => withOuter(`${headerServer.origin}/outer.txt`, body, options);

test('probes() raises eval-blocked when the page CSP forbids eval', async () => {
  await outerOnHeaderServer(async (page) => {
    await page.evaluate(() => widthHarness.open('/csp-eval', { width: 400 }));
    const failure = await failureOf(page, '(h) => h.probes()');
    assert.equal(failure.name, 'WidthHarnessError');
    assert.equal(failure.code, 'eval-blocked');
    assert.match(failure.message, /eval/i);
  }, { probes: true });
});

test('probes() raises frame-loading while the frame has not finished loading', async () => {
  await outerOnHeaderServer(async (page) => {
    const opened = await failureOf(page, '(h) => h.open("/hang", { width: 400, timeoutMs: 300 })');
    assert.equal(opened.code, 'timeout');
    const failure = await failureOf(page, '(h) => h.probes()');
    assert.equal(failure.code, 'frame-loading');
  }, { probes: true });
});

test('probes() wraps any other install failure as probes-failed with the original message', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 400 }), PAGE);
    await page.evaluate(() => {
      globalThis.visualProbes = Object.freeze({ survey() {}, installIn() { throw new Error('boom from installIn'); } });
    });
    const failure = await failureOf(page, '(h) => h.probes()');
    assert.equal(failure.code, 'probes-failed');
    assert.match(failure.message, /boom from installIn/);
  });
});

test('probes() replaces a stale or page-defined visualProbes in the frame', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 400 }), PAGE);
    await page.evaluate(() => { widthHarness.frame.contentWindow.visualProbes = { survey: () => 'defined by the page' }; });
    const replaced = await page.evaluate(async () => {
      const survey = await widthHarness.probes().survey('body');
      return Object.keys(survey).includes('horizontalOverflow');
    });
    assert.equal(replaced, true);
    const stale = await page.evaluate(async () => {
      const win = widthHarness.frame.contentWindow;
      win.visualProbes = Object.freeze({ ...win.visualProbes, survey: async () => 'old version' });
      const survey = await widthHarness.probes().survey('body');
      return typeof survey === 'object';
    });
    assert.equal(stale, true);
    const same = await page.evaluate(() => {
      const first = widthHarness.probes();
      return first === widthHarness.probes();
    });
    assert.equal(same, true, 'a current install is reused');
  }, { probes: true });
});

test('conditions report visibility, title and the frame scroll position', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 400, height: 300 }), PAGE);
    const visible = await page.evaluate(() => widthHarness.conditions());
    assert.equal(visible.visibility, 'visible');
    assert.equal(visible.warning, undefined);
    assert.equal(visible.title, 'harness page');
    assert.deepEqual(visible.scroll, { x: 0, y: 0 });

    await page.evaluate(() => widthHarness.frame.contentWindow.scrollTo(0, 300));
    assert.deepEqual((await page.evaluate(() => widthHarness.conditions())).scroll, { x: 0, y: 300 });

    await page.evaluate(() => widthHarness.frame.contentWindow.scrollTo(0, 1000));
    await page.evaluate(() => widthHarness.setSize({ height: 1800 }));
    const clamped = await page.evaluate(() => ({
      reported: widthHarness.conditions().scroll.y,
      live: widthHarness.frame.contentWindow.scrollY,
    }));
    assert.equal(clamped.reported, clamped.live);
    assert.ok(clamped.reported < 1000, 'the browser clamped the offset');
  });
});

test('conditions warn when the outer document is hidden', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 400 }), PAGE);
    await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true }));
    const hidden = await page.evaluate(() => widthHarness.conditions());
    assert.equal(hidden.visibility, 'hidden');
    assert.match(hidden.warning, /hidden/);
    assert.match(hidden.warning, /JavaScript|stale/i);
  });
});

test('the title of an error page shows in conditions without any extra request', async () => {
  await withNote(async (page) => {
    const requests = [];
    page.on('request', (request) => requests.push(request.url()));
    const conditions = await page.evaluate(() => widthHarness.open('/tests/fixtures/does-not-exist.html', { width: 400 }));
    assert.match(conditions.url, /does-not-exist/);
    assert.equal(requests.filter((url) => /does-not-exist/.test(url)).length, 1, 'one request for the framed page');
  });
});

test('without blockTopNavigation a frame-busting page navigates the outer page away', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => { void widthHarness.open(url, { width: 400 }).catch(() => {}); }, BUSTER);
    await page.waitForURL(/harness-buster/);
    assert.equal(await page.evaluate(() => typeof globalThis.widthHarness), 'undefined');
  });
});

test('blockTopNavigation sandboxes the frame so a frame-busting page cannot leave', async () => {
  await withNote(async (page) => {
    const conditions = await page.evaluate((url) => widthHarness.open(url, { width: 400, blockTopNavigation: true }), BUSTER);
    assert.equal(conditions.sandboxed, true);
    assert.equal(conditions.title, 'buster');
    assert.match(conditions.fidelityGaps.join(' | '), /sandbox/i);
    assert.match(page.url(), /harness-note/);
    const attribute = await page.evaluate(() => widthHarness.frame.getAttribute('sandbox'));
    assert.equal(attribute, 'allow-same-origin allow-scripts allow-forms allow-popups allow-modals allow-downloads');

    const reopened = await page.evaluate((url) => widthHarness.open(url, { width: 400 }), PAGE);
    assert.equal(reopened.sandboxed, false);
    assert.match(reopened.fidelityGaps.join(' | '), /top\.location|navigate the outer/i);
    assert.equal(await page.evaluate(() => widthHarness.frame.hasAttribute('sandbox')), false);
  });
});

test('bad timeoutMs, settleMs and blockTopNavigation are invalid-option', async () => {
  await withNote(async (page) => {
    const cases = [
      ['(h, u) => h.open(u, { width: 400, timeoutMs: "fast" })', 'timeoutMs'],
      ['(h, u) => h.open(u, { width: 400, timeoutMs: -1 })', 'timeoutMs'],
      ['(h, u) => h.open(u, { width: 400, timeoutMs: 0 })', 'timeoutMs'],
      ['(h, u) => h.open(u, { width: 400, settleMs: -5 })', 'settleMs'],
      ['(h, u) => h.open(u, { width: 400, settleMs: "10" })', 'settleMs'],
      ['(h, u) => h.open(u, { width: 400, settleMs: NaN })', 'settleMs'],
      ['(h, u) => h.open(u, { width: 400, blockTopNavigation: "yes" })', 'blockTopNavigation'],
    ];
    for (const [source, name] of cases) {
      const failure = await failureOf(page, source, PAGE);
      assert.equal(failure?.code, 'invalid-option', source);
      assert.match(failure.message, new RegExp(name));
    }
    assert.equal(await page.evaluate(() => widthHarness.frame), null, 'nothing was created');
    await page.evaluate((url) => widthHarness.open(url, { width: 400 }), PAGE);
    for (const source of ['(h) => h.setWidth(300, { settleMs: -1 })', '(h) => h.reload({ timeoutMs: "x" })', '(h) => h.reload({ settleMs: -1 })']) {
      assert.equal((await failureOf(page, source))?.code, 'invalid-option', source);
    }
    assert.equal((await frameState(page)).inner, 400, 'a rejected option leaves the frame unchanged');
  });
});

test('a frame blocked by the outer page CSP frame-src is explained', async () => {
  await withOuter(`${headerServer.origin}/outer-frame-src.txt`, async (page) => {
    const failure = await failureOf(page, '(h) => h.open("/ok", { width: 400 })');
    assert.equal(failure.code, 'frame-refused');
    assert.match(failure.message, /frame-src/);
    assert.match(failure.message, /child-src/);
  });
});

test('fidelity gaps mention framing headers, session history and resize handlers', async () => {
  await withNote(async (page) => {
    const conditions = await page.evaluate((url) => widthHarness.open(url, { width: 400 }), PAGE);
    const gaps = conditions.fidelityGaps.join(' | ');
    assert.match(gaps, /Sec-Fetch-Dest/);
    assert.match(gaps, /referrer/i);
    assert.match(gaps, /history/i);
    assert.match(gaps, /resize handlers/i);
  });
});

test('frameOffset reports the real scale when the outer page is scaled', async () => {
  await withNote(async (page) => {
    await page.evaluate((url) => widthHarness.open(url, { width: 400, height: 300 }), PAGE);
    const plain = await page.evaluate(() => widthHarness.frameOffset());
    assert.equal(plain.scale, 1);
    assert.equal(plain.warning, undefined);
    await page.evaluate(() => {
      const host = document.getElementById('width-harness-host');
      host.style.transformOrigin = '0 0';
      host.style.transform = 'scale(0.5)';
    });
    const scaled = await page.evaluate(() => ({ offset: widthHarness.frameOffset(), box: widthHarness.frame.getBoundingClientRect().toJSON() }));
    assert.equal(scaled.offset.scale, 0.5);
    assert.match(scaled.offset.warning, /scale/);
    assert.equal(scaled.offset.width, 400);
    assert.equal(scaled.offset.left, scaled.box.left);
    assert.equal(scaled.offset.fullyVisible, true);
  });
});

test('the static host page warns that it must not stay deployed', async () => {
  const html = await readFile(new URL('../skills/observe-visual/assets/width-harness.html', import.meta.url), 'utf8');
  assert.match(html, /must not be left deployed/);
});

test('a classic scrollbar takes part of the width and the outer scrollbar shrinks the viewport', async () => {
  const attempts = [{}, { channel: 'chrome' }, { channel: 'msedge' }];
  let browser;
  for (const attempt of attempts) {
    try {
      browser = await chromium.launch({ headless: true, ignoreDefaultArgs: ['--hide-scrollbars'], ...attempt });
      break;
    } catch (error) {
      browser = null;
    }
  }
  assert.ok(browser, 'a browser launched');
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(`${session.origin}${NOTE}`);
    await evaluateFile(page, HARNESS_PATH);
    const conditions = await page.evaluate((url) => widthHarness.open(url, { width: 800, height: 600 }), PAGE);
    assert.ok(conditions.actual.scrollbarWidth > 0, 'the page scrolls, so a classic scrollbar shows');
    assert.equal(conditions.actual.width, 800);
    assert.equal(conditions.actual.layoutWidth + conditions.actual.scrollbarWidth, 800);
    assert.match(conditions.fidelityGaps.join(' | '), new RegExp(`${conditions.actual.scrollbarWidth}px`));

    await page.evaluate(() => widthHarness.setSize({ width: 1200, height: 1500 }));
    const offset = await page.evaluate(() => widthHarness.frameOffset());
    assert.ok(offset.outerViewport.width < 1280, 'the outer scrollbar takes width from the outer viewport');
    assert.equal(offset.fullyVisible, false, 'the tall frame does not fit vertically');
    await page.evaluate(() => widthHarness.setSize({ width: 1275, height: 300 }));
    const wide = await page.evaluate(() => widthHarness.frameOffset());
    assert.equal(wide.fullyVisible, true, 'no outer scrollbar remains once the frame is short, 1275 fits 1280');
  } finally {
    await browser.close();
  }
});

test('open() on the same page with another fragment resolves instead of timing out', async () => {
  await withNote(async (page) => {
    const urls = await page.evaluate(async (url) => {
      const first = await widthHarness.open(`${url}#a`, { width: 400, timeoutMs: 3000 });
      const second = await widthHarness.open(`${url}#b`, { width: 500, timeoutMs: 3000 });
      return [first.url, second.url, second.actual.width];
    }, PAGE);
    assert.match(urls[0], /#a$/);
    assert.match(urls[1], /#b$/);
    assert.equal(urls[2], 500);
  });
});
