---
name: ui-visual-check
description: >
  Inspect your own rendered UI screenshots before committing or pushing.
  Catches alignment, control-height, clipping, overflow, wrapping, and
  reference-drift defects before review or QA.
---

# UI visual check

Never upload or submit a UI screenshot you have not opened and inspected
yourself. Capture the changed screen using the repo's capture command (at
every required viewport and locale), then **read the PNG image(s)** and check
every item below before committing:

1. **Row alignment & control heights:** sibling buttons, inputs, selects,
   chips, and tabs on the same toolbar or form row share a clean baseline and
   matching height — no staircase rows, stray wrap onto a second line, or
   misaligned icons/labels.
2. **No clipping or horizontal overflow:** every visible button, badge, cell,
   and panel fits inside its container and viewport with zero unintended
   horizontal scrollbar or cut-off right edge (check **all** supported locales
   — longer English or Thai strings often clip where the other fits).
3. **Reference match:** compare side-by-side against the locked mock or
   reference screen (layout structure, column/field order, density, copy). Fix
   unrequested extras (extra filter bars, duplicated sections, awkward
   whitespace gaps) before opening the PR.
4. **Data & typography sanity:** numbers/totals right-aligned and formatted
   consistently, no raw i18n keys or broken singular/plural copy, no clipped
   dates/times, and real populated states (not accidental empty/loading states
   unless testing them).
5. **Interactive states:** if the change touches a dialog, drawer, dropdown,
   or inline edit, capture and inspect the open/active state too — confirm the
   acting item is clearly identified and action controls stay reachable.

If any check fails: fix the CSS/markup, re-capture, and re-inspect the new PNG
until clean. Mention any intentional visual trade-off in one line in the PR
body.
