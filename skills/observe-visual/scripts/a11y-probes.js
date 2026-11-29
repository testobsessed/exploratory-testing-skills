// Read-only probes for measured accessibility, built on visual-probes.js.
// Evaluate visual-probes.js first, then this file, in the page under test. It
// defines globalThis.a11yProbes (frozen) and changes nothing on the page,
// including focus and scroll.
//
//   focusState()  WCAG 2.4.7. Run it right after pressing Tab with the real
//                 keyboard (programmatic focus() does not reliably trigger
//                 :focus-visible, so the key press belongs to your driver).
//                 Workflow: capture, press Tab, capture, focusState(), then
//                 diff-captures.py before after --expect-change-in <expectChangeIn.arg>.
//                 No change in that box means focus is not visibly indicated.
//   reflow()      WCAG 1.4.10. Run it in a 320 CSS pixel wide frame (width
//                 harness). Reports sideways scrolling, nested scrollers and
//                 text cut off, with the kinds that may be exempt marked.
//   installIn(frame)  installs visualProbes and a11yProbes in a same-origin frame.

(function installA11yProbes() {
  const probes = globalThis.visualProbes;
  if (!probes || !probes.internals) {
    throw new Error('a11yProbes: evaluate visual-probes.js first (this version of it, with visualProbes.internals)');
  }
  const { describe } = probes;
  const { renderedElements, textBoxOf, topLevelOrigin } = probes.internals;

  const FOCUS_PAD = 2;          // CSS pixels around the indicator, for anti-aliasing
  const AUTO_RING_EXTENT = 4;   // outline-style auto: the browser's own ring, drawn a few pixels out
  const REFLOW_WIDTH = 320;
  const EDGE_TOLERANCE = 1;
  const EXEMPT_KINDS = [
    ['table', 'table, [role="table"], [role="grid"], [role="treegrid"]'],
    ['media', 'img, svg, canvas, video, picture, iframe, embed, object, map, [role="img"]'],
    ['code', 'pre, code'],
    ['toolbar', '[role="toolbar"]'],
  ];

  const viewOf = (el) => el.ownerDocument.defaultView;
  const styleOf = (el) => viewOf(el).getComputedStyle(el);
  // Rounded outwards, so a box never loses a fraction of a pixel at its edge.
  const roundedBox = ([x0, y0, x1, y1]) => [Math.floor(x0), Math.floor(y0), Math.ceil(x1), Math.ceil(y1)];

  // ---- Focus visibility ---------------------------------------------------------

  const frameDocument = (frame) => {
    try {
      return frame.contentDocument;
    } catch (error) {
      return null;
    }
  };

  // The element that really has focus: through open shadow roots and same-origin
  // iframes. dx and dy add up the offsets of the frames crossed.
  const resolveFocus = (el, trail) => {
    if (el.shadowRoot && el.shadowRoot.activeElement) {
      return resolveFocus(el.shadowRoot.activeElement, { ...trail, inShadowRoot: true });
    }
    if (!/^i?frame$/i.test(el.tagName)) return { el, ...trail };
    const inner = frameDocument(el);
    if (!inner) return { el, ...trail, crossOrigin: true };
    const next = inner.activeElement;
    if (!next || next === inner.body || next === inner.documentElement) return { el, ...trail };
    const r = el.getBoundingClientRect();
    const s = styleOf(el);
    return resolveFocus(next, {
      ...trail,
      frame: describe(el),
      dx: trail.dx + r.left + el.clientLeft + parseFloat(s.paddingLeft),
      dy: trail.dy + r.top + el.clientTop + parseFloat(s.paddingTop),
    });
  };

  const outlineOf = (s) => {
    const visible = s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0;
    const offset = parseFloat(s.outlineOffset);
    return {
      text: visible ? `${s.outlineWidth} ${s.outlineStyle} ${s.outlineColor}${offset ? `, offset ${s.outlineOffset}` : ''}` : 'none',
      extent: !visible ? 0 : s.outlineStyle === 'auto' ? AUTO_RING_EXTENT : parseFloat(s.outlineWidth) + Math.max(offset, 0),
    };
  };

  // How far the shadows reach outside the box: offset, blur and spread. Inset shadows stay inside.
  const shadowExtent = (boxShadow) => {
    if (boxShadow === 'none') return 0;
    const bare = boxShadow.replace(/(?:rgba?|color|hsla?|oklch|oklab|lab|lch)\([^)]*\)|#[0-9a-f]+/gi, '');
    return Math.max(0, ...bare.split(',').filter((part) => !/inset/.test(part)).map((part) => {
      const [x = 0, y = 0, blur = 0, spread = 0] = (part.match(/-?[\d.]+px/g) || []).map(parseFloat);
      return Math.max(Math.abs(x), Math.abs(y)) + blur + spread;
    }));
  };

  const intersects = ([a0, b0, a1, b1], [c0, d0, c1, d1]) => a0 < c1 && a1 > c0 && b0 < d1 && b1 > d0;

  // The box to watch, in CSS and image pixels. The argument is clamped to the
  // window because screenshots end there; null when the box is outside it.
  const watchBox = (box, extent, origin) => {
    const css = roundedBox(box.map((v, i) => (i < 2 ? v - Math.ceil(extent) - FOCUS_PAD : v + Math.ceil(extent) + FOCUS_PAD)));
    const image = [Math.floor(css[0] * origin.devicePixelRatio), Math.floor(css[1] * origin.devicePixelRatio),
      Math.ceil(css[2] * origin.devicePixelRatio), Math.ceil(css[3] * origin.devicePixelRatio)];
    // Screenshots include the scrollbar, so the limit is the window, not the content area.
    const limit = [0, 0, Math.ceil(origin.windowWidth * origin.devicePixelRatio), Math.ceil(origin.windowHeight * origin.devicePixelRatio)];
    const clamped = [Math.max(image[0], 0), Math.max(image[1], 0), Math.min(image[2], limit[2]), Math.min(image[3], limit[3])];
    return {
      css,
      image,
      arg: clamped[2] > clamped[0] && clamped[3] > clamped[1] ? clamped.join(',') : null,
      devicePixelRatio: origin.devicePixelRatio,
    };
  };

  const focusNote = (found, offscreen) => {
    if (found.crossOrigin) return 'focus is inside a cross-origin iframe; this probe cannot look inside it, so the box is the frame itself';
    if (offscreen) return 'the focused element is outside the viewport; scroll it into view and capture again (Tab normally scrolls it in, so run focusState() after the key press)';
    return undefined;
  };

  const withoutUndefined = (object) => Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined));

  /**
   * The focused control and the box where a visible focus indicator should appear.
   * @returns {{ focused: boolean, element: string, box?: number[], focusVisible?: boolean,
   *   outline?: string, boxShadow?: string, expectChangeIn?: { css: number[], image: number[],
   *   arg: string|null, devicePixelRatio: number }, inShadowRoot?: true, frame?: string,
   *   crossOrigin?: true, offscreen?: true, clipped?: true, note?: string }}
   *   box and expectChangeIn are in top-level viewport coordinates; pass expectChangeIn.arg
   *   to diff-captures.py --expect-change-in (image pixels).
   */
  const focusState = () => {
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) {
      return { focused: false, element: 'body', note: 'nothing has focus (the page body is active); press Tab with the real keyboard first' };
    }
    const found = resolveFocus(active, { dx: 0, dy: 0 });
    const origin = topLevelOrigin();
    const r = found.el.getBoundingClientRect();
    const box = roundedBox([r.left + found.dx + origin.x, r.top + found.dy + origin.y, r.right + found.dx + origin.x, r.bottom + found.dy + origin.y]);
    const s = styleOf(found.el);
    const outline = outlineOf(s);
    const viewport = [0, 0, origin.viewportWidth, origin.viewportHeight];
    const offscreen = !intersects(box, viewport);
    const clipped = !offscreen && (box[0] < 0 || box[1] < 0 || box[2] > viewport[2] || box[3] > viewport[3]);
    let focusVisible = false;
    try {
      focusVisible = found.el.matches(':focus-visible');
    } catch (error) {
      focusVisible = false;
    }
    return withoutUndefined({
      focused: true,
      element: describe(found.el),
      box,
      focusVisible,
      outline: outline.text,
      boxShadow: s.boxShadow,
      expectChangeIn: watchBox(box, Math.max(outline.extent, shadowExtent(s.boxShadow)), origin),
      inShadowRoot: found.inShadowRoot || undefined,
      frame: found.frame,
      crossOrigin: found.crossOrigin || undefined,
      offscreen: offscreen || undefined,
      clipped: clipped || undefined,
      note: focusNote(found, offscreen),
    });
  };

  // ---- Reflow at 320 CSS pixels -------------------------------------------------

  const clipsX = (s) => /hidden|clip|auto|scroll/.test(s.overflowX);

  // The extent of an element sideways, [left, top, right, bottom]: its box and, when it
  // does not clip its own content, its text, which can run past a narrow box.
  const extentOf = (el) => {
    const r = el.getBoundingClientRect();
    const text = clipsX(getComputedStyle(el)) ? null : textBoxOf(el);
    return roundedBox([text ? Math.min(r.left, text[0]) : r.left, r.top, text ? Math.max(r.right, text[2]) : r.right, r.bottom]);
  };

  // Right edge in document coordinates: reflow compares there, so a page scrolled sideways gives the same answer.
  const rightOf = (el) => extentOf(el)[2] + scrollX;

  // Exemption by kind, for the explorer to judge: the element is, or sits in, a kind of content that
  // WCAG 1.4.10 allows to need two-dimensional scrolling. Content inside it counts only when that
  // content itself runs past `limit` (a small icon in a wide block does not excuse the block).
  const exemptKind = (el, limit) => {
    const hit = EXEMPT_KINDS.find(([, selector]) => el.closest(selector)
      || [...el.querySelectorAll(selector)].some((inner) => rightOf(inner) > limit + EDGE_TOLERANCE));
    return hit ? hit[0] : null;
  };

  // Nearest ancestor that clips or scrolls sideways. The page itself (html, body) is not one.
  const clippingAncestor = (el) => {
    for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      if (clipsX(getComputedStyle(p))) return p;
    }
    return null;
  };

  const pageClipsSideways = () => [document.documentElement, document.body]
    .some((el) => /hidden|clip/.test(getComputedStyle(el).overflowX));

  // True for an element that is fixed-position or sits in one: a drawer parked off canvas does not scroll the page.
  const fixedAncestry = () => {
    const cache = new Map();
    const inFixed = (el) => {
      if (!el) return false;
      if (!cache.has(el)) cache.set(el, getComputedStyle(el).position === 'fixed' || inFixed(el.parentElement));
      return cache.get(el);
    };
    return inFixed;
  };

  // Elements that stick out past the right edge of the page and are not contained by a
  // scroller, a clip or a fixed element; only the outermost of nested ones. left and right
  // are document coordinates, box is in the viewport.
  const stickingOut = (layoutWidth) => {
    const inFixed = fixedAncestry();
    const out = renderedElements(document.body, () => true)
      .filter((el) => !inFixed(el) && !clippingAncestor(el))
      .map((el) => ({ el, extent: extentOf(el) }))
      .filter(({ extent }) => extent[2] + scrollX > layoutWidth + EDGE_TOLERANCE)
      .map((item) => ({ ...item, left: item.extent[0] + scrollX, right: item.extent[2] + scrollX }));
    const members = new Set(out.map(({ el }) => el));
    const hasMemberAbove = (el) => {
      for (let p = el.parentElement; p; p = p.parentElement) if (members.has(p)) return true;
      return false;
    };
    return out.filter(({ el }) => !hasMemberAbove(el));
  };

  // Text boxes of everything rendered, measured once for all containers.
  const allTextBoxes = () => renderedElements(document.body, () => true)
    .map((el) => ({ el, text: textBoxOf(el) })).filter(({ text }) => text);

  const textBeyondEdge = (el, texts) => {
    const r = el.getBoundingClientRect();
    return texts.some(({ el: node, text }) => el.contains(node)
      && (text[2] > r.right + EDGE_TOLERANCE || text[0] < r.left - EDGE_TOLERANCE));
  };

  // Containers whose own content is wider than they are, and what they do about it.
  const containers = () => renderedElements(document.body, (el) => {
    if (el === document.body || /^(INPUT|SELECT)$/.test(el.tagName)) return false;
    return clipsX(getComputedStyle(el)) && el.scrollWidth > el.clientWidth + EDGE_TOLERANCE;
  });

  const scrollerEntry = (el) => ({
    element: describe(el),
    box: roundedBox(extentOf(el)),
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    mayBeExempt: exemptKind(el, el.getBoundingClientRect().right + scrollX),
  });

  const lossEntry = (el) => {
    const ellipsis = getComputedStyle(el).textOverflow === 'ellipsis';
    return {
      element: describe(el),
      box: roundedBox(extentOf(el)),
      hiddenWidth: el.scrollWidth - el.clientWidth,
      ellipsis,
      reason: 'text is cut off by the box and nothing here scrolls to it; a tooltip or an expand control may exist elsewhere',
    };
  };

  const pageLoss = ({ el, extent, right }, layoutWidth) => ({
    element: describe(el),
    box: extent,
    hiddenWidth: right - layoutWidth,
    ellipsis: false,
    reason: 'the page clips sideways (overflow-x hidden on html or body) and nothing scrolls to this content',
  });

  const outcomeOf = ({ pageScrollsSideways, offenders, sideScrollers, contentLoss }) => {
    const nonExempt = [...offenders, ...sideScrollers].some((entry) => !entry.mayBeExempt);
    if (nonExempt || contentLoss.length || (pageScrollsSideways && !offenders.length)) return 'fails';
    return offenders.length || sideScrollers.length ? 'maybe-exempt' : 'passes';
  };

  /**
   * WCAG 1.4.10 reflow: content must not need scrolling in two dimensions at 320 CSS pixels.
   * Run it inside a 320 px wide frame; it warns when the measured width is another.
   * Heuristic: exemptions (data tables, media, code, toolbars) are marked, not decided.
   * Not covered: content cut off at the left edge, closed shadow roots. Fixed-position elements are skipped.
   * offenders: left and right are document coordinates (the page may be scrolled sideways); box is in the viewport.
   * @param {{ width?: number }} [options] width the page is expected to be measured at (default 320)
   * @returns {{ measuredWidth: number, layoutWidth: number, expectedWidth: number, atExpectedWidth: boolean,
   *   warning?: string, pageScrollsSideways: boolean, pageScrollWidth: number,
   *   offenders: Array<{ element: string, box: number[], left: number, right: number, mayBeExempt: string|null }>,
   *   sideScrollers: Array<{ element: string, box: number[], scrollWidth: number, clientWidth: number, mayBeExempt: string|null }>,
   *   contentLoss: Array<{ element: string, box: number[], hiddenWidth: number, ellipsis: boolean, reason: string }>,
   *   outcome: 'fails'|'maybe-exempt'|'passes' }}
   */
  const reflow = ({ width = REFLOW_WIDTH } = {}) => {
    const layoutWidth = document.documentElement.clientWidth;
    const pageClips = pageClipsSideways();
    const sticking = stickingOut(layoutWidth);
    const found = containers();
    const isScroller = (el) => /auto|scroll/.test(getComputedStyle(el).overflowX);
    const hidden = found.filter((el) => !isScroller(el));
    const texts = hidden.length ? allTextBoxes() : [];
    const result = {
      measuredWidth: innerWidth,
      layoutWidth,
      expectedWidth: width,
      atExpectedWidth: innerWidth === width,
      ...(innerWidth === width ? {} : {
        warning: `measured at ${innerWidth} CSS px, not ${width}: the result says nothing about reflow at ${width}; run it in a ${width} px wide frame (width harness)`,
      }),
      pageScrollsSideways: !pageClips && document.documentElement.scrollWidth > layoutWidth + EDGE_TOLERANCE,
      pageScrollWidth: document.documentElement.scrollWidth,
      offenders: pageClips ? [] : sticking.map(({ el, extent, left, right }) => ({
        element: describe(el), box: extent, left, right, mayBeExempt: exemptKind(el, layoutWidth),
      })),
      sideScrollers: found.filter(isScroller).map(scrollerEntry),
      contentLoss: [
        ...(pageClips ? sticking.map((item) => pageLoss(item, layoutWidth)) : []),
        ...hidden.filter((el) => getComputedStyle(el).textOverflow === 'ellipsis' || textBeyondEdge(el, texts)).map(lossEntry),
      ],
    };
    return { ...result, outcome: outcomeOf(result) };
  };

  // Install visualProbes and a11yProbes in a same-origin frame (an iframe element or its window),
  // for example the frame the width harness makes. The frame must be loaded and allow eval.
  // A visualProbes already in the frame is replaced when it is an older version (no internals).
  const installIn = (target) => {
    const win = target.contentWindow || target;
    const current = () => win.visualProbes && win.visualProbes.internals;
    if (!current()) probes.installIn(target);
    if (!current()) {
      throw new Error('a11yProbes.installIn: the frame has another version of visualProbes (no internals) that could not be replaced; evaluate this version of visual-probes.js in the frame');
    }
    try {
      win.eval(`(${installA11yProbes.toString()})()`);
    } catch (error) {
      if (/^a11yProbes:/.test(error.message)) throw error;
      throw new Error(`a11yProbes.installIn: eval failed in the frame (${error.name}); its content security policy may forbid eval, so evaluate the scripts inside it with the automation tool instead`);
    }
    return win.a11yProbes;
  };

  globalThis.a11yProbes = Object.freeze({ focusState, reflow, installIn });
}());
