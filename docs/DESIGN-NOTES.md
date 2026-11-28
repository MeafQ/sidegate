# Design Notes

Factual record of one-off owner UI decisions made during polish passes (not global rules).

## 2026-11-28 — `/ui-polish` pass (`ui-polish/pass-20261128`)

- **Dashboard empty-clients state (`web/src/components/slot-board.tsx`):** Once a source exists and Get started has cleared, show only `+ Add client` on the board without an extra Policy Table hint line underneath (reverted `b337564f`).
- **Accepted visual & interaction choices:**
  - Coarse-pointer touch targets expand to 44px hit areas via pseudo-elements (keeping desktop visual geometry unchanged), with 36px phone `Cancel`/`Create` buttons on the New client card (`8f07a10f`).
  - Exit menu focuses the menu container rather than Search on touch (`pointer: coarse`) so the mobile keyboard stays hidden until Search is tapped (`a2f8809c`).
  - Dialog, alert-dialog, and sheet backdrops use 50% black in light theme and 80% black in dark theme (`8bb4aa05`).
  - Top bar shows `"WAN down"` in words beside the red globe from `640px` up (`c1c34673`).
  - Save-conflict toasts use `"changed elsewhere"` with `"Save again to apply"` (`f7d0ed9d`).
  - Server table Stability card opens below the row (`bottom`/`end`) so the hovered row's Ping stays visible (`0c25cabc`).
  - Settings About refresh icon button is labeled `"Check now"`, distinct from the `"Check for updates"` checkbox (`552995e6`).
