---
name: observe-visual
description: Explore how a rendered interface looks, measuring layout geometry and checking screenshots against visual oracles such as shared edges, spacing, containment, contrast, and mockup fidelity. Use when a charter concerns what users see, not only what the software does.
---

# Observing Visual Presentation

Treat the rendered screen as behavior. A layout that misaligns, cuts off text, overlaps controls, or misrepresents a value can mislead users as much as wrong data. Use this skill alongside [observe-behavior](../observe-behavior/SKILL.md) when the charter involves what users see.

## Observe through the rendered page

Exercise the real interface in a browser the explorer can drive. Prefer the user's path to the screen over a component rendered in isolation; explain the fidelity gap when a story, preview, or emulated device stands in.

Do not rely on a screenshot alone for small defects. Measure rendered geometry with [scripts/visual-probes.js](scripts/visual-probes.js), look at a screenshot of the same state, and confirm each surprise with the other method. Read [references/visual-evidence.md](references/visual-evidence.md) before the first measurement, when choosing visual variations, or when reporting a visual finding. Read [references/visual-tools.md](references/visual-tools.md) when zooming on a candidate, changing width without resizing the window, sweeping widths, comparing two captures, or measuring contrast over an image, focus visibility, or reflow.

Record the observation, with its rendering conditions, before interpreting it.

## Judge against a visual oracle

Read [references/visual-oracles.md](references/visual-oracles.md) when deciding whether something on screen is surprising. Name the oracle and its source: the approved mockup, design tokens, an accessibility standard, the rest of the product, or plain readability. Probe output lists candidates; the oracle decides which ones matter.

Use [report-bugs](../report-bugs/SKILL.md) as the authority for deciding whether an observation warrants a bug report. A measured, reproducible departure from the mockup, the tokens, or an accessibility threshold, or a defect obviously wrong in context such as clipped text or overlapping controls, can meet its criteria. Preferences about appearance remain observations or product questions.

## Steer with visual variables

Rendering conditions are variables. Vary width, zoom, theme, text length, numeric extremes, item counts, and interface states one at a time around the current question, as listed in the evidence reference. Note where a problem does not occur; that bounds the finding.

Use exploratory-session-log unless the caller opts out; reuse the active session and guidance already loaded. Capture raw evidence promptly, indexing at closure or handoff. Keep screenshots as separate artifacts linked from the log. Standalone requests need only a proportionate raw record; create supporting records when useful. If the logger is unavailable, append dated evidence in the caller's workspace.
