---
name: ui-visual-check
description: >
  Inspect your own UI screenshots before committing or pushing, and fix
  alignment, height, clipping, overflow, and mock-mismatch defects.
---

# UI visual check

Capture the changed screen with the repo's capture command, at each viewport and
language the repo supports. Open each image and check:

1. **Alignment:** controls in the same row share a baseline and height, and
   nothing wraps by accident.
2. **Fit:** nothing is clipped and the page doesn't scroll sideways. Longer
   strings in another language often break first.
3. **Reference:** layout, order, density, and copy match the agreed mock, with
   nothing extra added.
4. **Data:** real, populated content; numbers right-aligned and formatted the
   same way; no raw translation keys or wrong plurals.
5. **Open states:** a changed dialog, drawer, dropdown, or inline edit is also
   captured open, with its actions in reach.

Fix what fails, capture again, and look again. Mention a deliberate visual
trade-off in one line of the PR description.
