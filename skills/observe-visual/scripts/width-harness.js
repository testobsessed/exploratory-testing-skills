// Width harness: shows the page under test in a same-origin iframe of a chosen
// size, so layout and media queries respond to that size (phone width on a
// desktop window that cannot be resized).
//
// Evaluate this file in an OUTER page with the same origin as the application:
//   a. any same-origin document that is not the application (a static asset such
//      as /robots.txt, an image, a 404 page): the script builds its own host UI
//      there, and nothing is added to the application;
//   b. assets/width-harness.html hosted on the application's origin when
//      authorized: it loads this script and opens the frame from its query
//      string (?url=/path&width=390&height=800).
// Then evaluate visual-probes.js in the same outer page before calling probes().
//
// API (defined as globalThis.widthHarness, frozen). Sizes are integer CSS pixels, 1 to 10000.
//   open(url, { width, height?, timeoutMs?, settleMs?, blockTopNavigation?, contentWidth? }) -> Promise<conditions>
//       Loads a same-origin url in the frame and waits until it has loaded and settled.
//       height defaults to the outer window height. url may be relative.
//       blockTopNavigation: true sandboxes the frame (allow-same-origin allow-scripts
//       allow-forms allow-popups allow-modals allow-downloads) so a page that runs
//       top.location = ... cannot navigate the outer page away and destroy the
//       harness. Off by default: sandboxing changes fidelity.
//       Check conditions().title and .url afterwards: a 404, 500 or login redirect
//       loads like any page and is measured as such. The harness sends no request
//       of its own to check the status.
//   setWidth(px, { settleMs?, contentWidth? }) -> Promise<conditions>
//   setSize({ width?, height? }, { settleMs?, contentWidth? }) -> Promise<conditions>
//       Omitted values keep their current value. Resolves after layout settles.
//       contentWidth: true widens the frame by its scrollbar so content lays out at the
//       requested width, as on a phone; it stays on until a call passes false.
//       Safe to call many times in a row, then probes().survey().
//   reload({ timeoutMs?, settleMs? }) -> Promise<conditions>
//   probes() -> the visualProbes object installed inside the frame (reinstalled
//       when the frame navigated or reloaded, or when the copy there is stale or was
//       defined by the page). Needs visualProbes in the outer page. Throws
//       WidthHarnessError with code eval-blocked (the page's CSP forbids eval),
//       frame-loading, probes-failed, navigated-away, not-open or probes-missing.
//   frameOffset() -> { left, top, width, height, scale, outerScroll, outerViewport, fullyVisible, note, warning? }
//       outer x = left + x * scale for x measured inside the frame (same for y), to
//       crop a screenshot of the outer page. scale is 1 unless the outer page is
//       zoomed or transformed (then warning is set). Read it again after any scroll.
//   conditions() -> { requested, actual: { width, height, layoutWidth, scrollbarWidth },
//       contentWidth? { requested, layoutWidth }, matchesRequested, devicePixelRatio, url,
//       title, scroll: { x, y }, visibility: 'visible' | 'hidden',
//       warning? (hidden tab, or content laid out narrower than asked), sandboxed, fidelityGaps }
//       scroll is the frame's scroll position: the browser may clamp it when the size changes.
//   close() -> removes the frame.
//   frame -> the iframe element, or null before open().
//
// Width: the requested width is the frame's viewport width. It is what innerWidth
// and media queries see inside the frame, scrollbar included. A classic scrollbar
// takes part of it: conditions().actual.layoutWidth is the width left for content
// and actual.scrollbarWidth is what the scrollbar takes, and conditions().warning says so.
// Nothing is compensated unless contentWidth is true: the frame then grows by the
// scrollbar, so layout matches a phone and media queries see the wider frame.
//
// A frame wider than the window is not scaled to fit; it overflows
// and the outer page scrolls. frameOffset().fullyVisible says whether the whole
// frame is in the outer viewport; scroll the outer page before cropping otherwise.
//
// Errors are Error objects named WidthHarnessError with a code: invalid-size,
// invalid-option, invalid-url, cross-origin, frame-refused, timeout, navigated-away,
// not-open, probes-missing, eval-blocked, frame-loading, probes-failed, width-not-applied.
//
// The harness lives in the outer page. Inside the page under test it adds
// nothing except what visualProbes.installIn does when probes() is called.

(function installWidthHarness() {
  const FRAME_ID = 'width-harness-frame';
  const HOST_ID = 'width-harness-host';
  const XHTML = 'http://www.w3.org/1999/xhtml';
  const MAX_SIZE = 10000;
  const DEFAULT_TIMEOUT_MS = 15000;
  const DEFAULT_SETTLE_MS = 100;
  // A frame in a hidden tab never paints; do not wait for it forever.
  const FRAME_TICK_TIMEOUT_MS = 500;
  const SANDBOX = 'allow-same-origin allow-scripts allow-forms allow-popups allow-modals allow-downloads';
  const SCALE_TOLERANCE = 0.001;
  const FIDELITY_GAPS = [
    'desktop browser engine and user agent, no mobile emulation',
    'no touch input: pointer and touch events are the desktop ones',
    'hover and pointer media features keep the real device values',
    'cookies, localStorage and sessionStorage are shared with the tab',
    'devicePixelRatio is the outer window\'s',
    'the page runs in a subframe: window.top is the host page',
    'framing sends Sec-Fetch-Dest: iframe and the outer page URL as referrer',
    'open() adds session-history entries to the tab',
    'each resize fires the application\'s resize handlers, which may trigger analytics or API calls',
  ];
  const SANDBOX_GAP = 'the frame is sandboxed (blockTopNavigation): top navigation is blocked, and sandbox restrictions such as pointer lock or unlisted features differ from a normal tab';
  const OPEN_GAP = 'the frame is not sandboxed: a page that sets top.location can navigate the outer page away and destroy the harness; open with blockTopNavigation: true to prevent it';

  const fail = (code, message) => {
    const error = new Error(`widthHarness: ${message}`);
    error.name = 'WidthHarnessError';
    error.code = code;
    return error;
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const checkSize = (value, label) => {
    if (!Number.isInteger(value) || value < 1 || value > MAX_SIZE) {
      throw fail('invalid-size', `${label} must be an integer from 1 to ${MAX_SIZE} CSS pixels, got ${typeof value === 'number' ? value : JSON.stringify(value)}`);
    }
    return value;
  };

  const checkMs = (value, fallback, label, min) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
      throw fail('invalid-option', `${label} must be a number of milliseconds of at least ${min}, got ${JSON.stringify(value)}`);
    }
    return value;
  };

  // Options common to open, setSize and reload, validated before anything changes.
  const readOptions = (options) => {
    const given = options === undefined || options === null ? {} : options;
    if (typeof given !== 'object') throw fail('invalid-option', 'options must be an object');
    for (const flag of ['blockTopNavigation', 'contentWidth']) {
      if (given[flag] !== undefined && typeof given[flag] !== 'boolean') {
        throw fail('invalid-option', `${flag} must be true or false, got ${JSON.stringify(given[flag])}`);
      }
    }
    return {
      contentWidth: given.contentWidth,
      timeoutMs: checkMs(given.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs', 1),
      settleMs: checkMs(given.settleMs, DEFAULT_SETTLE_MS, 'settleMs', 0),
      blockTopNavigation: given.blockTopNavigation === true,
    };
  };

  const xhtml = (tag, styles) => {
    const node = document.createElementNS(XHTML, tag);
    Object.assign(node.style, styles);
    return node;
  };

  const getFrame = () => document.getElementById(FRAME_ID);

  const requireFrame = (action) => {
    const frame = getFrame();
    if (!frame) throw fail('not-open', `cannot ${action}: no frame is open; call open(url, { width }) first`);
    return frame;
  };

  const styleFrame = (frame) => Object.assign(frame.style, {
    display: 'block', border: '0', margin: '0', padding: '0', maxWidth: 'none', flex: 'none', background: '#fff',
  });

  // The host page of assets/width-harness.html provides its own frame; any other
  // document gets an overlay that covers whatever it shows.
  const ensureFrame = () => {
    const existing = getFrame();
    if (existing) {
      styleFrame(existing);
      return existing;
    }
    const host = xhtml('div', {
      position: 'absolute', top: '0', left: '0', right: '0', background: '#e8e8e8', zIndex: '2147483647',
    });
    host.id = HOST_ID;
    const frame = xhtml('iframe', {});
    frame.id = FRAME_ID;
    styleFrame(frame);
    host.appendChild(frame);
    (document.body || document.documentElement).appendChild(host);
    return frame;
  };

  const readRequested = (frame) => ({
    width: Number(frame.dataset.requestedWidth) || frame.clientWidth,
    height: Number(frame.dataset.requestedHeight) || frame.clientHeight,
  });

  const applySize = (frame, { width, height }) => {
    frame.style.width = `${width}px`;
    frame.style.height = `${height}px`;
    frame.dataset.requestedWidth = String(width);
    frame.dataset.requestedHeight = String(height);
  };

  // Size from options, falling back to the current size, validated before anything changes.
  const resolveSize = (input, current) => {
    if (input === null || typeof input !== 'object') throw fail('invalid-size', 'a size object such as { width: 390 } is required');
    const width = input.width === undefined && current ? current.width : input.width;
    const height = input.height === undefined && current ? current.height : input.height;
    return { width: checkSize(width, 'width'), height: checkSize(height, 'height') };
  };

  const resolveUrl = (url) => {
    let target;
    try {
      target = new URL(url, location.href);
    } catch (error) {
      throw fail('invalid-url', `cannot read "${url}" as a URL`);
    }
    if (target.origin !== location.origin) {
      throw fail('cross-origin', `${target.origin} is not the origin of this page (${location.origin}); the frame must be same-origin so the probes can run in it. Evaluate the harness on a page of ${target.origin} instead`);
    }
    return target;
  };

  const sameOriginWindow = (frame) => {
    try {
      return frame.contentDocument ? frame.contentWindow : null;
    } catch (error) {
      return null;
    }
  };

  const withoutHash = (url) => url.split('#')[0];

  // True when the frame shows target's document and target has a fragment.
  const onlyFragmentChanges = (frame, target) => {
    const win = sameOriginWindow(frame);
    return Boolean(win && target.hash && withoutHash(win.location.href) === withoutHash(target.href));
  };

  const frameWindow = (frame, action) => {
    const win = sameOriginWindow(frame);
    if (!win) throw fail('navigated-away', `cannot ${action}: the frame navigated to another origin or failed to load; call open(url, { width }) again`);
    return win;
  };

  // Resolves on the frame's next load event; rejects when it does not arrive in time.
  const navigate = (frame, start, timeoutMs) => new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      frame.removeEventListener('load', onLoad);
    };
    const onLoad = () => {
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(fail('timeout', `the frame did not finish loading within ${timeoutMs} ms`));
    }, timeoutMs);
    frame.addEventListener('load', onLoad);
    try {
      start();
    } catch (error) {
      cleanup();
      reject(error);
    }
  });

  // A frame that loaded but cannot be read was refused or redirected to another origin.
  const assertReadable = (frame, target) => {
    if (sameOriginWindow(frame)) return;
    throw fail('frame-refused', `${target} loaded but cannot be read: the server refused framing (X-Frame-Options or CSP frame-ancestors), this outer page's own CSP blocks it (frame-src or child-src), or it redirected to another origin`);
  };

  const frameTick = (win) => new Promise((resolve) => {
    const timer = setTimeout(resolve, FRAME_TICK_TIMEOUT_MS);
    win.requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve();
    });
  });

  const assertApplied = (win, requested) => {
    if (win.innerWidth === requested.width && win.innerHeight === requested.height) return;
    throw fail('width-not-applied', `the frame viewport is ${win.innerWidth}x${win.innerHeight}, not ${requested.width}x${requested.height}; the outer tab may be hidden or the host page may constrain the frame`);
  };

  // Fonts, a forced layout, a frame and a short quiet period.
  const settleFrame = async (frame, settleMs = DEFAULT_SETTLE_MS) => {
    const win = frameWindow(frame, 'settle the frame');
    if (win.document.fonts && win.document.fonts.ready) await win.document.fonts.ready;
    void win.document.documentElement.offsetWidth;
    await frameTick(win);
    await sleep(settleMs);
    await frameTick(win);
    assertApplied(frameWindow(frame, 'settle the frame'), readRequested(frame));
  };

  // contentWidth: the width content must lay out at, kept on the frame between calls.
  const contentTarget = (frame) => (frame.dataset.contentWidth ? Number(frame.dataset.contentWidth) : null);
  const setContentTarget = (frame, width) => {
    if (width === null) delete frame.dataset.contentWidth;
    else frame.dataset.contentWidth = String(width);
  };

  // Widen the frame by its scrollbar until content lays out at the target. A scrollbar
  // that comes and goes with the width can stop it short: conditions() then warns.
  const fitContent = async (frame, settleMs) => {
    const target = contentTarget(frame);
    for (let i = 0; target !== null && i < 3; i += 1) {
      const win = frameWindow(frame, 'fit the content width');
      const width = target + win.innerWidth - win.document.documentElement.clientWidth;
      if (win.innerWidth === width) return;
      applySize(frame, { width, height: readRequested(frame).height });
      await settleFrame(frame, settleMs);
    }
  };

  const layoutWarning = (layoutWidth, scrollbarWidth, requestedWidth, target) => {
    if (target !== null) {
      return layoutWidth === target ? null
        : `content lays out at ${layoutWidth}px, not the ${target}px asked with contentWidth: the scrollbar changes with the width; call setWidth(${target}) again`;
    }
    return scrollbarWidth > 0
      ? `content lays out at ${layoutWidth}px, not ${requestedWidth}px: a classic scrollbar takes ${scrollbarWidth}px, while phones overlay theirs; pass { contentWidth: true } to widen the frame by the scrollbar`
      : null;
  };

  const HIDDEN_WARNING = 'the outer tab is hidden: animation frames stall, so layout done in JavaScript (resize listeners, ResizeObserver, matchMedia) may be measured in a stale state; show the tab and measure again';

  const conditions = () => {
    const frame = requireFrame('read conditions');
    const win = frameWindow(frame, 'read conditions');
    const root = win.document.documentElement;
    const requested = readRequested(frame);
    const scrollbarWidth = win.innerWidth - root.clientWidth;
    const hidden = document.visibilityState !== 'visible';
    const sandboxed = frame.hasAttribute('sandbox');
    const target = contentTarget(frame);
    const warnings = [hidden ? HIDDEN_WARNING : null, layoutWarning(root.clientWidth, scrollbarWidth, requested.width, target)].filter(Boolean);
    return {
      ...(warnings.length ? { warning: warnings.join(' ') } : {}),
      ...(target === null ? {} : { contentWidth: { requested: target, layoutWidth: root.clientWidth } }),
      visibility: hidden ? 'hidden' : 'visible',
      sandboxed,
      title: win.document.title,
      scroll: { x: win.scrollX, y: win.scrollY },
      requested,
      actual: {
        width: win.innerWidth,
        height: win.innerHeight,
        layoutWidth: root.clientWidth,
        scrollbarWidth,
      },
      matchesRequested: win.innerWidth === requested.width && win.innerHeight === requested.height,
      devicePixelRatio: win.devicePixelRatio,
      url: win.location.href,
      fidelityGaps: [
        ...FIDELITY_GAPS,
        sandboxed ? SANDBOX_GAP : OPEN_GAP,
        scrollbarWidth > 0
          ? `scrollbar behaviour: a classic scrollbar takes ${scrollbarWidth}px of the width; phones overlay theirs`
          : 'scrollbar behaviour: no width lost now; a classic scrollbar would take part of the width once the page scrolls',
        ...(target !== null && scrollbarWidth > 0
          ? [`contentWidth: the frame is ${win.innerWidth}px wide so content lays out at ${root.clientWidth}px; media queries see ${win.innerWidth}px`]
          : []),
      ],
    };
  };

  const open = async (url, options) => {
    const given = options || {};
    const size = resolveSize({ ...given, height: given.height === undefined ? innerHeight : given.height }, null);
    const target = resolveUrl(url);
    const { timeoutMs, settleMs, blockTopNavigation, contentWidth } = readOptions(given);
    const frame = ensureFrame();
    applySize(frame, size);
    setContentTarget(frame, contentWidth === true ? size.width : null);
    // The sandbox applies to the next navigation, so set it before src.
    if (blockTopNavigation) frame.setAttribute('sandbox', SANDBOX);
    else frame.removeAttribute('sandbox');
    // Only the fragment differs: that navigation stays in the document and fires no load
    // event, so pass through about:blank to load the page afresh like any other open().
    if (onlyFragmentChanges(frame, target)) await navigate(frame, () => { frame.src = 'about:blank'; }, timeoutMs);
    await navigate(frame, () => { frame.src = target.href; }, timeoutMs);
    assertReadable(frame, target.href);
    await settleFrame(frame, settleMs);
    await fitContent(frame, settleMs);
    return conditions();
  };

  const setSize = async (input, options) => {
    const frame = requireFrame('resize');
    const current = readRequested(frame);
    const target = contentTarget(frame);
    const size = resolveSize(input, target === null ? current : { ...current, width: target });
    const { settleMs, contentWidth } = readOptions(options);
    const on = contentWidth === undefined ? target !== null : contentWidth;
    applySize(frame, size);
    setContentTarget(frame, on ? size.width : null);
    await settleFrame(frame, settleMs);
    await fitContent(frame, settleMs);
    return conditions();
  };

  const setWidth = (px, options) => setSize({ width: px }, options);

  const reload = async (options) => {
    const frame = requireFrame('reload');
    const win = frameWindow(frame, 'reload');
    const { timeoutMs, settleMs } = readOptions(options);
    await navigate(frame, () => win.location.reload(), timeoutMs);
    assertReadable(frame, win.location.href);
    await settleFrame(frame, settleMs);
    await fitContent(frame, settleMs);
    return conditions();
  };

  // The probes live in the frame's window and vanish when it navigates.
  const probes = () => {
    if (!globalThis.visualProbes || typeof globalThis.visualProbes.installIn !== 'function') {
      throw fail('probes-missing', 'visualProbes is not defined in this outer page; evaluate skills/observe-visual/scripts/visual-probes.js here first, then call probes() again');
    }
    const frame = requireFrame('install the probes');
    const win = frameWindow(frame, 'install the probes');
    if (isCurrentInstall(win.visualProbes)) return win.visualProbes;
    assertFrameReady(win);
    try {
      return globalThis.visualProbes.installIn(frame);
    } catch (error) {
      throw classifyInstallFailure(error);
    }
  };

  const sourceOf = (fn) => (typeof fn === 'function' ? Function.prototype.toString.call(fn) : null);

  // The copy in the frame is current when it comes from the same source as the outer one:
  // not a leftover of an older visual-probes.js, and not an object the page defined itself.
  const isCurrentInstall = (installed) => {
    const source = installed ? sourceOf(installed.survey) : null;
    return source !== null && source === sourceOf(globalThis.visualProbes.survey);
  };

  const assertFrameReady = (win) => {
    if (win.document.readyState !== 'complete') {
      throw fail('frame-loading', `the frame is still loading (${win.document.readyState}); wait for open() or reload() to resolve, then call probes() again`);
    }
    try {
      win.eval('1');
    } catch (error) {
      throw fail('eval-blocked', `the page's Content-Security-Policy forbids eval (${error.name}: ${error.message}); the probes cannot be installed in the frame. Evaluate visual-probes.js inside the page with the automation tool instead`);
    }
  };

  const classifyInstallFailure = (error) => {
    const message = error && error.message ? error.message : String(error);
    if (/not finished loading/.test(message)) return fail('frame-loading', message);
    if (/eval failed/.test(message)) return fail('eval-blocked', message);
    return fail('probes-failed', message);
  };

  // Outer x = left + x * scale. The scale differs from 1 when the outer page is
  // zoomed or transformed: the frame's painted width then differs from its layout width.
  const frameOffset = () => {
    const frame = requireFrame('measure the frame offset');
    const box = frame.getBoundingClientRect();
    const scale = frame.offsetWidth ? Number((box.width / frame.offsetWidth).toFixed(4)) : 1;
    const scaled = Math.abs(scale - 1) > SCALE_TOLERANCE;
    const left = box.left + frame.clientLeft * scale;
    const top = box.top + frame.clientTop * scale;
    const root = document.documentElement;
    const outerViewport = { width: root.clientWidth, height: root.clientHeight };
    const width = frame.clientWidth;
    const height = frame.clientHeight;
    return {
      left,
      top,
      width,
      height,
      scale,
      ...(scaled ? { warning: `the outer page is scaled (CSS zoom or transform) by ${scale}: outer x = left + x * scale, and the frame is drawn smaller or larger than its CSS size` } : {}),
      outerScroll: { x: scrollX, y: scrollY },
      outerViewport,
      fullyVisible: left >= 0 && top >= 0 && left + width * scale <= outerViewport.width && top + height * scale <= outerViewport.height,
      note: 'outer x = left + x * scale for x measured in the frame (same for y); valid until the outer page scrolls',
    };
  };

  const close = () => {
    const frame = getFrame();
    if (!frame) return;
    const host = document.getElementById(HOST_ID);
    (host || frame).remove();
  };

  globalThis.widthHarness = Object.freeze({
    open,
    setWidth,
    setSize,
    reload,
    probes,
    frameOffset,
    conditions,
    close,
    get frame() { return getFrame(); },
  });
}());
