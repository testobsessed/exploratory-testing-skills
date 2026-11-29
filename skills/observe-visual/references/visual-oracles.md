# Visual Oracles

An oracle is a fallible basis for judging what the screen shows. Name the one that made an observation surprising, and its source: the approved mockup, the design tokens, a platform or accessibility standard, the rest of the product, or plain readability.

## Patterns

- **Shared edges:** boxes in the same container that look meant to line up share their left, right, top, or bottom edge. Near misses of a few pixels are the usual sign of a layout bug; large deliberate offsets are not.
- **Spacing scale:** margins, paddings, and gaps come from the product's spacing scale or tokens. An isolated off-scale value often marks a one-off override.
- **Containment:** content stays inside its box. Text is neither cut off, hidden behind an ellipsis without a way to read it, nor spilling into a neighbor.
- **No overlap:** text and controls do not cover each other unless the design layers them on purpose (badges, tooltips, menus).
- **No sideways page scroll:** at every supported width, the page fits the viewport horizontally unless a region is designed to scroll.
- **Legibility:** text contrast meets WCAG AA (4.5:1 for body text, 3:1 for large text and meaningful non-text graphics); text stays readable at 200% zoom.
- **Visible focus:** every focusable control shows where keyboard focus is.
- **Instance consistency:** the same component renders the same way wherever it appears: font, size, weight, color, radius, height, padding.
- **State consistency:** what a visual shows agrees with the underlying value. A 0% progress bar is empty, a disabled control looks disabled, a selected item looks selected, an error state looks like one.
- **Mockup fidelity:** the screen matches the approved mockup within an agreed tolerance for position, size, spacing, color, and text.
- **Layout stability:** content does not jump after first paint, when fonts load, when images arrive, or when data replaces a loading state.
- **Responsive integrity:** at each breakpoint, the layout reflows instead of squashing, overlapping, or hiding content without a way to reach it.
- **Theme parity:** light and dark themes show the same information; nothing disappears because its color matches the new background.

## Authority

An oracle supplies an expectation, not proof. A mockup can be outdated, a token scale can have intended exceptions, and a convention can be broken on purpose. Follow [report-bugs](../../report-bugs/SKILL.md) when classifying a finding. A matter of taste (a different color would look better, the spacing feels loose) stays an observation or a product question.
