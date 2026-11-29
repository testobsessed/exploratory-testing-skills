// Read-only layout probes for exploring rendered web interfaces.
// Evaluate this file in the page under test (browser devtools, Playwright
// page.evaluate, or an agent's JavaScript tool). It defines
// globalThis.visualProbes and changes nothing on the page.
// Every probe returns plain data; interpretation belongs to the explorer.

(function installVisualProbes() {
  const BOX_TAGS = /^(IMG|SVG|INPUT|BUTTON|SELECT|TEXTAREA|PROGRESS|METER|CANVAS|VIDEO|HR|IFRAME)$/i;
  const CONTROLS = 'a[href], button, input, select, textarea, [role="button"], [role="link"], [tabindex]:not([tabindex="-1"])';
  const BOXLESS_HOST_LAYER = 'element with no box of its own: its content is in a closed shadow root, as in a browser extension overlay (the automation tool\'s too); confirm with a real click';
  const SPACING_PROPS = [
    'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
    'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'rowGap', 'columnGap',
  ];
  const DEFAULT_SCALE = [0, 1, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48, 56, 64, 80, 96];
  // A spacing value counts as a token when it is this close (CSS pixels): browsers round
  // computed lengths to a few decimals, but 7.6px next to an 8px token is off the scale.
  const SCALE_TOLERANCE = 0.05;
  const DEFAULT_STYLE_PROPS = [
    'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'color',
    'backgroundColor', 'borderRadius', 'paddingTop', 'paddingLeft', 'height',
  ];
  // Painted boxes smaller than this (status dots, small icons) do not count as a
  // visible box an item could fill.
  const MIN_FILL_BOX = 16;
  // Text boxes must overlap by more than this share of the smaller box's height;
  // below it, two line boxes merely touch.
  const MIN_TEXT_OVERLAP = 0.4;

  const resolveRoot = (root) => {
    if (!root) return document.body;
    if (typeof root === 'string') {
      const found = document.querySelector(root);
      if (!found) throw new Error(`visualProbes: no element matches "${root}"`);
      return found;
    }
    return root;
  };

  // A clip rectangle of at most 1 pixel, as Chrome serialises it: rect(top, right, bottom, left).
  const clipsToNothing = (clip) => {
    const values = (clip.match(/rect\(([^)]*)\)/) || [])[1];
    if (!values) return false;
    const [top, right, bottom, left] = values.split(/[\s,]+/).map(parseFloat);
    return Math.abs(right - left) <= 1 && Math.abs(bottom - top) <= 1;
  };

  const isTinyBox = (el) => {
    const r = el.getBoundingClientRect();
    return r.width <= 1 && r.height <= 1;
  };

  // Screen-reader-only content hides what it holds: a clip that hides everything, or a box of
  // at most 1 pixel that clips its overflow. A zero-size box that lets its content overflow
  // (a positioning anchor) and a display: contents wrapper (no box at all) hide nothing.
  const hidesContent = (el) => {
    const s = getComputedStyle(el);
    if (s.display === 'contents') return false;
    if (clipsToNothing(s.clip) || /inset\((50|100)%/.test(s.clipPath)) return true;
    return (s.overflowX !== 'visible' || s.overflowY !== 'visible') && isTinyBox(el);
  };

  // Hidden by an element or one of its ancestors. The cache makes a whole-page pass linear:
  // querySelectorAll returns parents before their children.
  const hiddenUpTree = (el, cache) => {
    if (!el || el === document.documentElement) return false;
    if (cache.has(el)) return cache.get(el);
    const hidden = hidesContent(el) || hiddenUpTree(el.parentElement, cache);
    cache.set(el, hidden);
    return hidden;
  };

  // An element of at most 1 pixel is not seen, whatever its ancestors do.
  const isRendered = (el, cache = new Map()) => {
    if (!el.getClientRects().length || isTinyBox(el) || hiddenUpTree(el, cache)) return false;
    // checkVisibility also sees opacity 0 and visibility hidden on ancestors.
    if (el.checkVisibility) return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.opacity !== '0';
  };

  // A box the eye can see: background, border, shadow, or a replaced/control element.
  const paintsBox = (el) => {
    const s = getComputedStyle(el);
    return s.backgroundColor !== 'rgba(0, 0, 0, 0)'
      || s.backgroundImage !== 'none'
      || s.boxShadow !== 'none'
      || ['Top', 'Right', 'Bottom', 'Left'].some((side) => parseFloat(s[`border${side}Width`]) > 0)
      || BOX_TAGS.test(el.tagName);
  };

  const hasOwnText = (el) => [...el.childNodes]
    .some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim());

  const describe = (el) => {
    const id = el.id ? `#${el.id}` : '';
    const cls = el.classList && el.classList.length ? `.${[...el.classList].slice(0, 2).join('.')}` : '';
    // value can be a number (li, progress, meter), so coerce before trimming.
    const text = String(el.innerText || el.value || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ');
    return `${el.tagName.toLowerCase()}${id}${cls}${text ? ` "${text.slice(0, 40)}"` : ''}`;
  };

  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) };
  };

  // Rectangles: [x0, y0, x1, y1] in CSS pixels of this frame's viewport, rounded outwards.
  // Probes measure them in the same pass as the candidate; regions() maps them
  // to top-level and document coordinates.
  const boxOfRect = (r) => [Math.floor(r.left), Math.floor(r.top), Math.ceil(r.right), Math.ceil(r.bottom)];
  const boxOf = (el) => boxOfRect(el.getBoundingClientRect());

  // Tight box around the element's own text, in the frame viewport, rounded outwards;
  // null when it has none. An element's box also covers the empty space beside the text.
  const textBoxOf = (el) => {
    const rects = [...el.childNodes]
      .filter((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim())
      .flatMap((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return [...range.getClientRects()];
      })
      .filter((r) => r.width > 0 && r.height > 0);
    if (!rects.length) return null;
    return [
      Math.floor(Math.min(...rects.map((r) => r.left))), Math.floor(Math.min(...rects.map((r) => r.top))),
      Math.ceil(Math.max(...rects.map((r) => r.right))), Math.ceil(Math.max(...rects.map((r) => r.bottom))),
    ];
  };

  const intersectBoxes = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];

  // The text box as the eye sees it: cut by the element's own box and by each ancestor that
  // clips (overflow other than visible). Null when nothing of the text shows.
  const visibleTextBox = (el) => {
    const text = textBoxOf(el);
    if (!text) return null;
    const chain = [];
    for (let p = el; p && p !== document.body && p !== document.documentElement; p = p.parentElement) chain.push(p);
    const cut = chain.filter((p) => /hidden|clip|auto|scroll/.test(getComputedStyle(p).overflowX)).map(boxOf).reduce(intersectBoxes, text);
    return cut[2] > cut[0] && cut[3] > cut[1] ? cut : null;
  };

  // Elements in shadow roots are not reached: querySelectorAll does not enter them.
  const elementsIn = (root, predicate) => {
    const cache = new Map();
    return [root, ...root.querySelectorAll('*')].filter((el) => isRendered(el, cache) && predicate(el));
  };

  // Groups as [key, members] pairs in first-seen order. A Map built in one pass keeps this
  // linear; copying an accumulator per item made it quadratic on large pages.
  const groupBy = (items, keyOf) => {
    const groups = new Map();
    items.forEach((item) => {
      const key = keyOf(item);
      if (groups.has(key)) groups.get(key).push(item);
      else groups.set(key, [item]);
    });
    return [...groups.entries()];
  };

  // Nearest ancestor that paints a box: the surface an element visually sits on.
  const visualParent = (el) => {
    let current = el.parentElement;
    while (current && current !== document.documentElement) {
      if (paintsBox(current)) return current;
      current = current.parentElement;
    }
    return document.documentElement;
  };

  const pairs = (items) => items.flatMap((a, i) => items.slice(i + 1).map((b) => [a, b]));

  // Edges of sibling boxes on the same surface that sit close to, but not on,
  // each other. A gap of a few pixels usually means two edges were meant to
  // line up. Boxes nested in one another are not compared: their offset is padding.
  const nearMissEdges = (root, { min = 1, max = 32 } = {}) => {
    const boxes = elementsIn(resolveRoot(root), paintsBox).map((el) => ({ el, rect: rectOf(el) }));
    const indexOf = new Map(boxes.map((box, index) => [box.el, index]));
    const surfaces = groupBy(boxes, (box) => {
      const parent = visualParent(box.el);
      return indexOf.has(parent) ? `box:${indexOf.get(parent)}` : `outside:${describe(parent)}`;
    }).map(([, members]) => members);
    return surfaces.flatMap((siblings) => pairs(siblings).flatMap(([a, b]) => ['left', 'right', 'top', 'bottom']
      .map((side) => ({ side, gap: Math.abs(a.rect[side] - b.rect[side]) }))
      .filter(({ gap }) => gap >= min && gap <= max)
      .map(({ side, gap }) => ({
        side,
        gap,
        first: `${describe(a.el)} @${a.rect[side]}`,
        second: `${describe(b.el)} @${b.rect[side]}`,
        boxes: [boxOfRect(a.rect), boxOfRect(b.rect)],
      }))));
  };

  const isLargeEnough = (el) => {
    const r = el.getBoundingClientRect();
    return r.width >= MIN_FILL_BOX && r.height >= MIN_FILL_BOX;
  };

  const outermostPainted = (container) => {
    const painted = elementsIn(container, (el) => paintsBox(el) && isLargeEnough(el));
    return painted.filter((el) => !painted.some((other) => other !== el && other.contains(el)));
  };

  // Grid and flex items whose visible box leaves part of the item's width empty
  // while a sibling's visible box fills its own. Typical cause: a control sized
  // to its content (fit-content, inline-flex) inside a stretched track. Items
  // whose only painted boxes are small (dots, icons) are text, not boxes, and are skipped.
  const unevenFill = (root, { tolerance = 2 } = {}) => elementsIn(resolveRoot(root), (el) => /grid|flex/.test(getComputedStyle(el).display))
    .flatMap((container) => {
      const items = [...container.children].filter((child) => isRendered(child)).map((item) => {
        const painted = outermostPainted(item);
        if (!painted.length) return null;
        const box = item.getBoundingClientRect();
        const rects = painted.map((el) => el.getBoundingClientRect());
        return {
          item,
          painted,
          slackLeft: Math.round(Math.min(...rects.map((r) => r.left)) - box.left),
          slackRight: Math.round(box.right - Math.max(...rects.map((r) => r.right))),
        };
      }).filter(Boolean);
      const fills = ({ slackLeft, slackRight }) => slackLeft <= tolerance && slackRight <= tolerance;
      if (items.length < 2 || !items.some(fills)) return [];
      return items.filter((entry) => !fills(entry)).map(({ item, painted, slackLeft, slackRight }) => ({
        container: describe(container),
        item: describe(item),
        box: boxOf(item),
        visibleBox: painted.map(describe),
        emptyLeft: slackLeft,
        emptyRight: slackRight,
        filledBySiblings: items.filter(fills).map((entry) => describe(entry.item)),
      }));
    });

  // Offsets of each visible box from its parent's content edges.
  const insetsFromParent = (root) => elementsIn(resolveRoot(root), paintsBox)
    .filter((el) => el.parentElement)
    .map((el) => {
      const parent = el.parentElement;
      const p = parent.getBoundingClientRect();
      const ps = getComputedStyle(parent);
      const r = el.getBoundingClientRect();
      const contentLeft = p.left + parseFloat(ps.borderLeftWidth) + parseFloat(ps.paddingLeft);
      const contentRight = p.right - parseFloat(ps.borderRightWidth) - parseFloat(ps.paddingRight);
      return {
        element: describe(el),
        parent: describe(parent),
        box: boxOfRect(r),
        leftInset: Math.round(r.left - contentLeft),
        rightInset: Math.round(contentRight - r.right),
      };
    });

  // Content cut off by its own box: overflow hidden or clip, ellipsis, or a scroll container.
  // Screen-reader-only elements are excluded by isRendered.
  const clippedContent = (root) => elementsIn(resolveRoot(root), (el) => {
    const s = getComputedStyle(el);
    const clips = /hidden|clip|auto|scroll/.test(`${s.overflowX} ${s.overflowY}`) || s.textOverflow === 'ellipsis';
    return clips && (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1);
  }).map((el) => {
    const s = getComputedStyle(el);
    return {
      element: describe(el),
      box: boxOf(el),
      overflow: `${s.overflowX}/${s.overflowY}`,
      ellipsis: s.textOverflow === 'ellipsis',
      scrolls: /auto|scroll/.test(`${s.overflowX} ${s.overflowY}`),
      hiddenWidth: el.scrollWidth - el.clientWidth,
      hiddenHeight: el.scrollHeight - el.clientHeight,
    };
  });

  // Inside an ancestor that clips or scrolls sideways: whatever sticks out of it is not seen
  // past the page edge. The page itself (html, body) is not such an ancestor.
  const insideSidewaysClip = (el, cache) => {
    const parent = el.parentElement;
    if (!parent || parent === document.body || parent === document.documentElement) return false;
    if (!cache.has(parent)) {
      cache.set(parent, /hidden|clip|auto|scroll/.test(getComputedStyle(parent).overflowX) || insideSidewaysClip(parent, cache));
    }
    return cache.get(parent);
  };

  // Boxes that extend past the page edges sideways, and whether the page scrolls horizontally.
  // left and right are document coordinates, so a page scrolled sideways gives the same
  // offenders; box is in the viewport, like every other box.
  const horizontalOverflow = () => {
    const viewport = document.documentElement.clientWidth;
    if (!viewport) return { measurable: false, reason: 'viewport width is 0; the page is probably in a hidden or background tab' };
    const clipCache = new Map();
    const offenders = elementsIn(document.body, (el) => !insideSidewaysClip(el, clipCache))
      .map((el) => {
        const r = rectOf(el);
        return { el, left: r.left + Math.round(scrollX), right: r.right + Math.round(scrollX) };
      })
      .filter(({ left, right }) => right > viewport + 1 || left < -1)
      .filter(({ el }, _, all) => !all.some((other) => other.el !== el && other.el.contains(el)))
      .map(({ el, left, right }) => ({ element: describe(el), left, right, box: boxOf(el) }));
    return {
      viewportWidth: viewport,
      pageScrollWidth: document.documentElement.scrollWidth,
      pageScrollsSideways: document.documentElement.scrollWidth > viewport,
      offenders,
    };
  };

  // The same text drawn twice in the same place: stacked layers for a fill or outline effect.
  const isStackedLayer = (a, b) => a.text === b.text
    && ['left', 'top', 'right', 'bottom'].every((side) => Math.abs(a.r[side] - b.r[side]) <= 2);

  // Pairs of text-bearing elements whose boxes overlap. Stacked layers and line
  // boxes that only touch are skipped.
  const overlappingText = (root) => {
    const leaves = elementsIn(resolveRoot(root), hasOwnText)
      .map((el) => ({ el, r: el.getBoundingClientRect(), text: (el.innerText ?? el.textContent ?? '').trim() }));
    return leaves.flatMap((a, i) => leaves.slice(i + 1)
      .filter((b) => !a.el.contains(b.el) && !b.el.contains(a.el) && !isStackedLayer(a, b))
      .map((b) => ({
        a, b,
        width: Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left),
        height: Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top),
      }))
      .filter(({ a: first, b: second, width, height }) => width > 2
        && height > Math.min(first.r.height, second.r.height) * MIN_TEXT_OVERLAP)
      .map(({ a: first, b: second, width, height }) => ({
        first: describe(first.el),
        second: describe(second.el),
        overlap: `${Math.round(width)}x${Math.round(height)}`,
        boxes: [boxOfRect(first.r), boxOfRect(second.r)],
      })));
  };

  // A point the user can reach: inside the viewport (without scrollbars) and
  // inside every ancestor that clips its content.
  const isReachable = (el, x, y) => {
    const { clientWidth, clientHeight } = document.documentElement;
    if (x < 0 || y < 0 || x >= clientWidth || y >= clientHeight) return false;
    for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.overflowX !== 'visible' || s.overflowY !== 'visible') {
        const r = p.getBoundingClientRect();
        if (x < r.left || x > r.right || y < r.top || y > r.bottom) return false;
      }
    }
    return true;
  };

  // What lies on top at the centre of each line box of a control, when it is not the control.
  const coverAt = (el) => [...el.getClientRects()]
    .map((r) => ({ x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 }))
    .filter(({ x, y }) => isReachable(el, x, y))
    .map(({ x, y }) => ({ x, y, hit: document.elementFromPoint(x, y) }));

  // Controls covered by another element at the current scroll position: every
  // reachable line box of the control has something else on top at its centre.
  // Re-run after scrolling: fixed bars cover different content at each position.
  // Known gaps: shadow DOM, and overlays drawn by an ancestor's pseudo-element.
  // A hit on an element with no box and no child nodes comes from a closed shadow root it
  // hosts. A browser extension's overlay looks like that, the automation tool's included, and
  // may hide while the tool clicks: hostWithoutBox flags it for a real click to settle.
  const isBoxlessHost = (hit) => !hit.getClientRects().length && !hit.childNodes.length;
  const layerOf = (hit) => {
    if (isBoxlessHost(hit)) return BOXLESS_HOST_LAYER;
    let layer = hit;
    while (layer && !/fixed|sticky/.test(getComputedStyle(layer).position)) layer = layer.parentElement;
    return layer ? `${getComputedStyle(layer).position} ${describe(layer)}` : 'in flow';
  };
  const coveredControls = (root) => elementsIn(resolveRoot(root), (el) => el.matches(CONTROLS))
    .map((el) => {
      const points = coverAt(el);
      const covered = points.filter(({ hit }) => hit && !el.contains(hit) && !hit.contains(el));
      if (!points.length || covered.length < points.length) return null;
      const { x, y, hit } = covered[0];
      return {
        control: describe(el),
        box: boxOf(el),
        coveredBy: describe(hit),
        coveringLayer: layerOf(hit),
        ...(isBoxlessHost(hit) ? { hostWithoutBox: true } : {}),
        at: { x: Math.round(x), y: Math.round(y), scrollY: Math.round(scrollY) },
      };
    })
    .filter(Boolean);

  const alphaOf = (raw) => (raw === undefined ? 1 : parseFloat(raw) / (raw.endsWith('%') ? 100 : 1));

  let colorCanvas = null;
  // Any other CSS colour (oklch, lab, display-p3, hex, names) converted by
  // painting one pixel. Alpha is rounded to 8 bits. Null when the browser rejects the value.
  const parseByCanvas = (value) => {
    colorCanvas = colorCanvas || document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const ctx = colorCanvas;
    const sentinel = '#010203';
    ctx.fillStyle = sentinel;
    ctx.fillStyle = value;
    if (ctx.fillStyle === sentinel && !/^#010203$/i.test(value.trim())) return null;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return { r, g, b, a: a / 255 };
  };

  // CSS colours: rgb(), rgba() and color(srgb r g b / a) are read directly, anything else through a canvas.
  const parseColor = (value) => {
    const srgb = value.match(/color\(srgb\s+([\d.e-]+)\s+([\d.e-]+)\s+([\d.e-]+)(?:\s*\/\s*([\d.e-]+%?))?\)/);
    if (srgb) return { r: srgb[1] * 255, g: srgb[2] * 255, b: srgb[3] * 255, a: alphaOf(srgb[4]) };
    const rgb = value.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)$/);
    if (rgb) return { r: +rgb[1], g: +rgb[2], b: +rgb[3], a: alphaOf(rgb[4]) };
    return parseByCanvas(value);
  };

  const blend = (top, bottom) => ({
    r: top.r * top.a + bottom.r * (1 - top.a),
    g: top.g * top.a + bottom.g * (1 - top.a),
    b: top.b * top.a + bottom.b * (1 - top.a),
    a: 1,
  });

  const luminance = ({ r, g, b }) => {
    const channel = (c) => {
      const v = c / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };

  const contrastRatio = (fg, bg) => {
    const [hi, lo] = [luminance(fg), luminance(bg)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };

  // Background behind an element, composed from translucent ancestors.
  // Returns no colour when an image or gradient sits behind the text, or when no
  // opaque background exists under a dark colour scheme (the canvas colour is
  // then the browser's): judge those from pixels.
  // Approximation: an ancestor's opacity fades its text, not its background.
  const effectiveBackground = (el) => {
    const layers = [];
    let current = el;
    let opaque = false;
    while (current && !opaque) {
      const s = getComputedStyle(current);
      if (s.backgroundImage !== 'none') return { color: null, behind: `image or gradient on ${describe(current)}` };
      const color = parseColor(s.backgroundColor);
      if (color && color.a > 0) {
        layers.push(color);
        opaque = color.a >= 1;
      }
      current = current.parentElement;
    }
    if (!opaque && /dark/.test(getComputedStyle(document.documentElement).colorScheme)) {
      return { color: null, behind: 'browser canvas under a dark colour scheme' };
    }
    const base = { r: 255, g: 255, b: 255, a: 1 };
    return { color: layers.reverse().reduce((under, layer) => blend(layer, under), base) };
  };

  const inheritedOpacity = (el) => {
    let opacity = 1;
    for (let current = el; current; current = current.parentElement) {
      opacity *= parseFloat(getComputedStyle(current).opacity);
    }
    return opacity;
  };

  // Large text for WCAG: 24 px, or 18.66 px bold.
  const isLargeText = (s) => parseFloat(s.fontSize) >= 24 || (parseFloat(s.fontSize) >= 18.66 && parseInt(s.fontWeight, 10) >= 700);

  // What a pixel-based contrast check needs for text over an unknown background: the text colour after
  // opacity, size, required ratio and a tight box in the frame viewport (CSS pixels). Where the
  // frame sits is stated once, as `origin` on the lowContrast() result.
  const textFacts = (el, s, fg, opacity, { normal, large }) => ({
    textColor: `rgba(${Math.round(fg.r)}, ${Math.round(fg.g)}, ${Math.round(fg.b)}, ${Number((fg.a * opacity).toFixed(3))})`,
    fontSize: parseFloat(s.fontSize),
    required: isLargeText(s) ? large : normal,
    textBox: visibleTextBox(el) || boxOf(el),
  });

  // Text below the WCAG AA contrast minimum: 4.5:1, or 3:1 for large text
  // (24 px, or 18.66 px bold). Text over images or gradients is listed separately.
  const lowContrast = (root, { normal = 4.5, large = 3 } = {}) => {
    const results = elementsIn(resolveRoot(root), hasOwnText).map((el) => {
      const s = getComputedStyle(el);
      const fg = parseColor(s.color);
      const opacity = inheritedOpacity(el);
      if (!fg || opacity < 0.01) return null;
      const background = effectiveBackground(el);
      if (!background.color) {
        return { kind: 'unknown', element: describe(el), box: boxOf(el), behind: background.behind, ...textFacts(el, s, fg, opacity, { normal, large }) };
      }
      const text = blend({ ...fg, a: fg.a * opacity }, background.color);
      const ratio = contrastRatio(text, background.color);
      const required = isLargeText(s) ? large : normal;
      return ratio < required ? {
        kind: 'low',
        element: describe(el),
        box: boxOf(el),
        ratio: Number(ratio.toFixed(2)),
        required,
        color: s.color,
        fontSize: parseFloat(s.fontSize),
        fontWeight: s.fontWeight,
      } : null;
    }).filter(Boolean);
    const { x, y, scrollX, scrollY, devicePixelRatio: ratio, windowWidth, viewportWidth } = topLevelOrigin();
    return {
      low: results.filter((entry) => entry.kind === 'low'),
      unknownBackground: results.filter((entry) => entry.kind === 'unknown'),
      // The widths let a tool check that a screenshot has the expected scale.
      origin: { x, y, scrollX, scrollY, devicePixelRatio: ratio, windowWidth, viewportWidth },
    };
  };

  // Contrast between two CSS colours given as strings, for a manual check.
  const contrastOf = (foreground, background) => {
    const [fg, bg] = [foreground, background].map(parseColor);
    if (!fg || !bg) throw new Error(`visualProbes.contrastRatio: cannot read "${fg ? background : foreground}" as a colour`);
    return Number(contrastRatio(blend(fg, { ...bg, a: 1 }), { ...bg, a: 1 }).toFixed(2));
  };

  // Margins, paddings and gaps that fall outside a spacing scale. With shareBox (survey: tokens),
  // only the first entry of an element carries the box; regions() reads the others from it.
  const offScaleSpacing = (root, scale = DEFAULT_SCALE, { shareBox = false } = {}) => elementsIn(resolveRoot(root), () => true)
    .flatMap((el) => {
      const s = getComputedStyle(el);
      const box = boxOf(el);
      return SPACING_PROPS
        .map((prop) => ({ prop, value: parseFloat(s[prop]) }))
        .filter(({ value }) => Number.isFinite(value) && value !== 0)
        .filter(({ value }) => !scale.some((token) => Math.abs(Math.abs(value) - token) < SCALE_TOLERANCE))
        .map(({ prop, value }, i) => ({ element: describe(el), ...(shareBox && i > 0 ? {} : { box }), prop, px: value }));
    });

  // Distinct renderings of elements that should look alike (same selector).
  const styleVariants = (selector, props = DEFAULT_STYLE_PROPS) => {
    const els = [...document.querySelectorAll(selector)].filter((child) => isRendered(child));
    const variants = groupBy(els, (el) => {
      const s = getComputedStyle(el);
      return JSON.stringify(Object.fromEntries(props.map((prop) => [prop, s[prop]])));
    });
    return variants.map(([key, members]) => ({
      style: JSON.parse(key),
      count: members.length,
      examples: members.slice(0, 3).map(describe),
      exampleBoxes: members.slice(0, 3).map(boxOf),
    }));
  };

  // Layout shifts so far (Chromium only). Returns null where unsupported.
  const layoutShifts = () => {
    const supported = typeof PerformanceObserver !== 'undefined'
      && (PerformanceObserver.supportedEntryTypes || []).includes('layout-shift');
    if (!supported) return null;
    const entries = performance.getEntriesByType('layout-shift')
      .filter((entry) => !entry.hadRecentInput);
    return {
      total: Number(entries.reduce((sum, entry) => sum + entry.value, 0).toFixed(4)),
      shifts: entries.map((entry) => ({
        value: Number(entry.value.toFixed(4)),
        at: Math.round(entry.startTime),
        sources: (entry.sources || []).map((source) => (source.node && source.node.nodeType === 1 ? describe(source.node) : 'text or removed node')),
      })),
    };
  };

  // Wait for web fonts and a quiet frame before measuring.
  const settle = async (ms = 300) => {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    await new Promise((resolve) => setTimeout(resolve, ms));
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    const conditions = { fontsLoaded: document.fonts ? document.fonts.status : 'unknown', viewport: `${innerWidth}x${innerHeight}`, devicePixelRatio };
    return innerWidth ? conditions : { ...conditions, warning: 'viewport is 0 wide; show the tab before measuring' };
  };

  // One call for a first pass over a region.
  const survey = async (root, options = {}) => {
    const conditions = await settle(options.settleMs);
    return {
      conditions,
      nearMissEdges: nearMissEdges(root, options.edges),
      unevenFill: unevenFill(root, options.fill),
      clippedContent: clippedContent(root),
      overlappingText: overlappingText(root),
      coveredControls: coveredControls(root),
      lowContrast: lowContrast(root, options.contrast),
      horizontalOverflow: horizontalOverflow(),
      offScaleSpacing: offScaleSpacing(root, options.scale, { shareBox: true }),
      layoutShifts: layoutShifts(),
    };
  };

  // ---- Regions: where to look ------------------------------------------------
  // regions() turns candidates into boxes to capture, for a page and same-origin iframes. Not
  // supported: transforms or zoom on a frame element (warned) and a frame clipped by its ancestors.
  const DEFAULT_REGION_MARGIN = 12;
  const DEFAULT_MAX_REGIONS = 30;
  const SPLIT_RATIO = 1.5; // union area over summed areas, above which two boxes are two places
  const FRAME_WARNING = 'a frame element is transformed or zoomed; boxes inside it are not mapped correctly to the top-level viewport';
  const shortText = (text) => (String(text).length > 60 ? `${String(text).slice(0, 59)}...` : String(text));
  const entryBoxes = (entry) => entry.boxes || (entry.box ? [entry.box] : []);
  // Candidates are normalised to { label, measure, boxes }.
  const candidate = (label, measure, entry) => ({ label: shortText(label), measure, boxes: entryBoxes(entry) });
  const exempt = (e) => (e.mayBeExempt ? `, may be exempt (${e.mayBeExempt})` : '');

  // One candidate per element: its off-scale properties together. Later entries of an element
  // may carry no box (survey shares it); they take the box of the entry before.
  const spacingCandidates = (list) => {
    const groups = [];
    list.forEach((e) => {
      const last = groups[groups.length - 1];
      const same = last && last.element === e.element && (!e.box || e.box.join() === last.box.join());
      if (same) last.measures.push(`${e.prop} ${e.px}px`);
      else groups.push({ element: e.element, box: e.box, measures: [`${e.prop} ${e.px}px`] });
    });
    return groups.map((g) => candidate(g.element, g.measures.join(', '), g));
  };

  // The table order is the output order, and the cut order: the last probe is cut first.
  const REGION_PROBES = [
    { name: 'nearMissEdges', prefix: 'edge', of: (list) => list.map((e) => candidate(`${e.first} | ${e.second}`, `${e.side} edges ${e.gap}px apart`, e)) },
    { name: 'unevenFill', prefix: 'fill', of: (list) => list.map((e) => candidate(e.item, `box leaves ${e.emptyLeft}px left and ${e.emptyRight}px right empty`, e)) },
    { name: 'clippedContent', prefix: 'clip', of: (list) => list.map((e) => candidate(e.element, `hidden ${e.hiddenWidth}x${e.hiddenHeight}px${e.ellipsis ? ', ellipsis' : ''}`, e)) },
    { name: 'horizontalOverflow', prefix: 'over', of: (res) => (res.offenders || []).map((e) => candidate(e.element, `spans ${e.left} to ${e.right}`, e)) },
    {
      name: 'reflow', prefix: 'reflow', of: (res) => [
        ...(res.offenders || []).map((e) => candidate(e.element, `spans ${e.left} to ${e.right}${exempt(e)}`, e)),
        ...(res.sideScrollers || []).map((e) => candidate(e.element, `scrolls sideways inside itself, ${e.scrollWidth} in ${e.clientWidth}px${exempt(e)}`, e)),
        ...(res.contentLoss || []).map((e) => candidate(e.element, `text cut off by ${e.hiddenWidth}px, no way to reach it`, e)),
      ],
    },
    { name: 'overlappingText', prefix: 'text', of: (list) => list.map((e) => candidate(`${e.first} | ${e.second}`, `overlap ${e.overlap}`, e)) },
    { name: 'coveredControls', prefix: 'cover', of: (list) => list.map((e) => candidate(e.control, e.hostWithoutBox ? 'covered by a boxless shadow host (often a browser extension overlay; check with a real click)' : `covered by ${shortText(e.coveredBy)}`, e)) },
    { name: 'lowContrast', prefix: 'contrast', of: (res) => (res.low || []).map((e) => candidate(e.element, `ratio ${e.ratio} (needs ${e.required})`, e)) },
    { name: 'lowContrast', prefix: 'bg', of: (res) => (res.unknownBackground || []).map((e) => candidate(e.element, `text over ${e.behind}`, e)) },
    { name: 'insetsFromParent', prefix: 'inset', of: (list) => list.map((e) => candidate(e.element, `insets left ${e.leftInset}, right ${e.rightInset}`, e)) },
    { name: 'styleVariants', prefix: 'style', of: (list) => list.flatMap((v, i) => (v.exampleBoxes || []).map((box, j) => candidate(v.examples[j], `variant ${i + 1} of ${list.length}, ${v.count} elements`, { box }))) },
    { name: 'offScaleSpacing', prefix: 'space', of: spacingCandidates },
  ];

  // Fields that tell which probe produced the entries of a bare array: [field, probe, part of its result].
  const ENTRY_SHAPES = [
    ['gap', 'nearMissEdges'], ['container', 'unevenFill'], ['scrollWidth', 'reflow', 'sideScrollers'], ['reason', 'reflow', 'contentLoss'],
    ['mayBeExempt', 'reflow', 'offenders'], ['hiddenWidth', 'clippedContent'], ['overlap', 'overlappingText'], ['coveredBy', 'coveredControls'],
    ['ratio', 'lowContrast', 'low'], ['behind', 'lowContrast', 'unknownBackground'], ['px', 'offScaleSpacing'], ['leftInset', 'insetsFromParent'],
    ['exampleBoxes', 'styleVariants'], ['right', 'horizontalOverflow', 'offenders'],
  ];

  // Probes whose result is an object of lists: a bare list of theirs is one of these parts.
  const PROBE_PARTS = { horizontalOverflow: ['offenders'], reflow: ['offenders', 'sideScrollers', 'contentLoss'], lowContrast: ['low', 'unknownBackground'] };
  const REGION_PROBE_NAMES = [...new Set(REGION_PROBES.map((spec) => spec.name))];

  // A bare list named with { probe }: placed in the part of that probe's result it belongs to,
  // or refused, so that a list is never dropped without a word.
  const namedSection = (list, probe) => {
    if (!REGION_PROBE_NAMES.includes(probe)) {
      throw new Error(`visualProbes.regions: unknown probe "${probe}"; use one of ${REGION_PROBE_NAMES.join(', ')}`);
    }
    const parts = PROBE_PARTS[probe];
    if (!parts || !list.length) return { [probe]: parts ? {} : list };
    const shape = ENTRY_SHAPES.find(([key, name, part]) => name === probe && part && key in list[0]);
    const part = shape ? shape[2] : (parts.length === 1 && parts[0]);
    if (!part) {
      throw new Error(`visualProbes.regions: cannot tell which part of ${probe}() (${parts.join(', ')}) entries with fields [${Object.keys(list[0]).join(', ')}] come from; pass the whole ${probe}() result`);
    }
    return { [probe]: { [part]: list } };
  };

  // A survey result, or a single probe's result, as { probeName: result }.
  const resultSections = (result, probe) => {
    if (!result || typeof result !== 'object') throw new Error('visualProbes.regions: pass a survey() result or one probe result');
    if (!Array.isArray(result)) {
      if ('low' in result || 'unknownBackground' in result) return { lowContrast: result };
      if ('sideScrollers' in result) return { reflow: result };
      return 'offenders' in result ? { horizontalOverflow: result } : result;
    }
    if (probe) return namedSection(result, probe);
    if (!result.length) return {};
    const shape = ENTRY_SHAPES.find(([key]) => key in result[0]);
    if (!shape) throw new Error(`visualProbes.regions: cannot tell which probe produced entries with fields [${Object.keys(result[0]).join(', ')}]; pass { probe: '<probe name>' }`);
    return { [shape[1]]: shape[2] ? { [shape[2]]: result } : result };
  };

  const viewBox = (win) => [0, 0, win.document.documentElement.clientWidth, win.document.documentElement.clientHeight];
  // Where this frame sits in the top-level viewport (frame border and padding included), the part
  // of it that shows there, and the top window. Walking stops at a cross-origin parent, where
  // frameElement is null.
  const frameContext = () => {
    let win = window;
    let [x, y, warning, visible] = [0, 0, undefined, viewBox(win)];
    while (win.frameElement) {
      const frame = win.frameElement;
      const r = frame.getBoundingClientRect();
      const s = win.parent.getComputedStyle(frame);
      const dx = r.left + frame.clientLeft + parseFloat(s.paddingLeft);
      const dy = r.top + frame.clientTop + parseFloat(s.paddingTop);
      if (Math.abs(r.width - frame.offsetWidth) > 0.5) warning = FRAME_WARNING;
      visible = intersectBoxes(visible.map((v, i) => v + (i % 2 ? dy : dx)), viewBox(win.parent));
      [x, y, win] = [x + dx, y + dy, win.parent];
    }
    return { x, y, top: win, visible, warning };
  };

  // Frame offset, top window scroll and sizes, for probes that return top-level boxes (a11yProbes).
  // The window size includes scrollbars, as a screenshot does; the viewport size is the content area.
  const topLevelOrigin = () => {
    const { x, y, top } = frameContext();
    const [, , viewportWidth, viewportHeight] = viewBox(top);
    return {
      x, y, scrollX: top.scrollX, scrollY: top.scrollY, devicePixelRatio: top.devicePixelRatio,
      viewportWidth, viewportHeight, windowWidth: top.innerWidth, windowHeight: top.innerHeight,
    };
  };

  const unionOf = (boxes) => [0, 1, 2, 3].map((i) => (i < 2 ? Math.min : Math.max)(...boxes.map((b) => b[i])));
  const areaOf = ([x0, y0, x1, y1]) => (x1 - x0) * (y1 - y0);
  // Shifted and grown by `by`, rounded outwards: a box is never cut short by rounding.
  const growBox = ([x0, y0, x1, y1], by, dx = 0, dy = 0) => [Math.floor(x0 - by + dx), Math.floor(y0 - by + dy), Math.ceil(x1 + by + dx), Math.ceil(y1 + by + dy)];

  // A pair whose boxes are far apart is two places: one union would cover everything between them.
  const partsOf = (boxes) => (boxes.length === 2 && areaOf(unionOf(boxes)) > SPLIT_RATIO * (areaOf(boxes[0]) + areaOf(boxes[1]))
    ? boxes.map((box) => [box]) : [boxes]);

  const regionView = () => {
    const ctx = frameContext();
    const doc = ctx.top.document.documentElement;
    return { ...ctx, scroll: { x: ctx.top.scrollX, y: ctx.top.scrollY }, shown: viewBox(ctx.top).slice(2), total: [doc.scrollWidth, doc.scrollHeight] };
  };

  // Scroll of the top window that shows a box: centred when it fits, else its top-left corner.
  const scrollToShow = ([x0, y0, x1, y1], { shown, total }) => {
    const pick = (start, end, size, max) => Math.round(Math.max(0, Math.min(end - start <= size ? (start + end - size) / 2 : start, max - size)));
    return { x: pick(x0, x1, shown[0], total[0]), y: pick(y0, y1, shown[1], total[1]) };
  };

  // A frame box as top-level viewport and document boxes; `clipped` when partly outside what
  // shows, `offscreen` when fully outside.
  const placeBox = (box, view, margin) => {
    const bare = growBox(box, 0, view.x, view.y);
    const viewport = growBox(bare, margin);
    const page = growBox(viewport, 0, view.scroll.x, view.scroll.y);
    const v = view.visible;
    if (bare[0] >= v[0] && bare[1] >= v[1] && bare[2] <= v[2] && bare[3] <= v[3]) return { viewport, page };
    const touches = bare[0] < v[2] && bare[2] > v[0] && bare[1] < v[3] && bare[3] > v[1];
    return { viewport, page, [touches ? 'clipped' : 'offscreen']: true, scrollTo: scrollToShow(growBox(bare, 0, view.scroll.x, view.scroll.y), view) };
  };

  // Regions of one probe: top to bottom, numbered, a far-apart pair as two (a, b).
  const regionsOfProbe = (spec, section, view, margin) => (section === undefined ? [] : spec.of(section)
    .filter((cand) => cand.boxes.length)
    .map((cand) => ({ cand, top: unionOf(cand.boxes)[1], left: unionOf(cand.boxes)[0] }))
    .sort((a, b) => a.top - b.top || a.left - b.left)
    .flatMap(({ cand }, i) => {
      const parts = partsOf(cand.boxes);
      return parts.map((boxes, p) => ({
        id: `${spec.prefix}${i + 1}${parts.length > 1 ? 'ab'[p] : ''}`,
        probe: spec.name,
        label: cand.label,
        measure: cand.measure,
        ...placeBox(unionOf(boxes), view, margin),
      }));
    }));

  // One pass: regions with the same box become one; the first lists the others in `also`.
  const mergeSameBox = (items) => {
    const groups = new Map();
    items.forEach((item) => {
      const key = item.viewport.join();
      if (groups.has(key)) groups.get(key).push(item);
      else groups.set(key, [item]);
    });
    const note = (item, first) => `${item.probe}: ${item.measure}${item.label === first.label ? '' : ` (${item.label})`}`;
    return [...groups.values()].map(([first, ...rest]) => (rest.length ? { ...first, also: rest.map((item) => note(item, first)) } : first));
  };

  const countByProbe = (items) => Object.fromEntries(groupBy(items, (item) => item.probe).map(([probe, members]) => [probe, members.length]));
  /**
   * Regions to look at, from a survey() result or one probe's result (object or array).
   * Nothing is cut silently: `total` and `dropped` say what `max` left out.
   * @param {object|Array} result survey() output, or the return value of one probe
   * @param {{ margin?: number, max?: number, probe?: string }} [options] margin in pixels (12);
   *   max regions kept (30; Infinity for all); probe names the probe of an unrecognised array
   * @returns {{ devicePixelRatio: number, scroll: { x: number, y: number }, total: number,
   *   dropped: { count: number, byProbe: object }, warning?: string, regions: Array<{ id: string,
   *   probe: string, label: string, measure: string, viewport: number[], page: number[],
   *   offscreen?: true, clipped?: true, scrollTo?: { x: number, y: number }, also?: string[] }> }}
   *   viewport: [x0, y0, x1, y1] in top-level viewport CSS pixels; page: document coordinates;
   *   image pixels are CSS pixels times devicePixelRatio. Ordered by probe (offScaleSpacing, the
   *   noisiest, last), then top to bottom. offscreen: fully outside what shows; clipped: partly.
   */
  const regions = (result, { margin = DEFAULT_REGION_MARGIN, max = DEFAULT_MAX_REGIONS, probe } = {}) => {
    const sections = resultSections(result, probe);
    const view = regionView();
    const all = mergeSameBox(REGION_PROBES.flatMap((spec) => regionsOfProbe(spec, sections[spec.name], view, margin)));
    const dropped = all.slice(Math.max(0, max));
    return {
      devicePixelRatio: view.top.devicePixelRatio,
      // For tools that place these boxes on a screenshot: check its scale first.
      windowWidth: view.top.innerWidth,
      viewportWidth: view.shown[0],
      scroll: view.scroll,
      total: all.length,
      dropped: { count: dropped.length, byProbe: countByProbe(dropped) },
      ...(view.warning ? { warning: view.warning } : {}),
      regions: all.slice(0, all.length - dropped.length),
    };
  };

  // Install the probes in a same-origin frame (an iframe element or its window),
  // for example a narrow iframe used to see the page at phone width.
  // The frame must be loaded, visible (settle waits for an animation frame), same-origin,
  // and allow eval in its content security policy.
  const installIn = (target) => {
    const win = target.contentWindow || target;
    let doc;
    try {
      doc = win.document;
    } catch (error) {
      throw new Error('visualProbes.installIn: the frame is cross-origin; evaluate the script inside it with the automation tool instead');
    }
    // Before its first navigation a frame holds a complete about:blank document.
    const pending = target.src && !/^about:/.test(target.src) && doc.URL === 'about:blank';
    if (pending || doc.readyState !== 'complete') {
      throw new Error('visualProbes.installIn: the frame has not finished loading; wait for its load event');
    }
    try {
      win.eval(`(${installVisualProbes.toString()})()`);
    } catch (error) {
      throw new Error(`visualProbes.installIn: eval failed in the frame (${error.name}); its content security policy may forbid eval, so evaluate the script inside it with the automation tool instead`);
    }
    return win.visualProbes;
  };

  globalThis.visualProbes = Object.freeze({
    settle,
    survey,
    nearMissEdges,
    unevenFill,
    insetsFromParent,
    clippedContent,
    horizontalOverflow,
    overlappingText,
    coveredControls,
    lowContrast,
    contrastRatio: contrastOf,
    offScaleSpacing,
    styleVariants,
    layoutShifts,
    regions,
    installIn,
    describe,
    // Building blocks for a11y-probes.js; not part of the explorer's interface.
    internals: Object.freeze({ renderedElements: elementsIn, textBoxOf, topLevelOrigin }),
  });
}());
