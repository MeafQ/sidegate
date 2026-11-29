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

## 2026-11-28 — `/ui-architect` Step 4: rule pipeline with docked list inspector (`t3/docked-rule-list-inspector`)

- **Settled architecture:** rule lists are edited in one docked inspector beside the page, never in a modal. Its selection lives in the address (`?inspect=<listId>`, `?inspect=source:<id>`, `?inspect=new[&into=<sourceId>]`). From a 68rem-wide main column the inspector is docked on the right (`minmax(0,48rem) 25rem`); narrower, a set `?inspect=` pushes it over the page as a page of its own with a `‹ <route>` / `‹ Rule lists` back bar, the page under it kept mounted (hidden) so a split route's draft survives. Each page has one router blocker: a leave of the split route's draft opens the Leave dialog, while a move of `?inspect=` never does; a move, or a leave, while the inspector holds an unsaved list or source shows the inspector's own `Unsaved changes to <name>: Discard / Save list` bar. `DeleteDialog` and `LeaveDialog` are the only modals left on these screens.
- **Destination match tester:** `POST api/rule-lists/match` (`{ query }` → `RuleListMatch { kind, normalized, lists }`, 422 `badDestination` / `ipv6Destination` / `privateDestination`) reads the published lists lock-free; the page reads the answer against the draft's rule order, so the winning and shadowed rules follow reorders, edits and the TCP/UDP toggle without a new request.
- **Screens changed or removed:**
  - Split route `/split-routes/:id` — `web/src/pages/split-route.tsx`, `web/src/components/pipeline-card.tsx`, `web/src/components/rule-pipeline.tsx`, `web/src/components/list-picker.tsx` — full
  - New split route `/split-route/new` (and `?fromProfile=<id>`) — `web/src/pages/split-route.tsx` — full
  - Rule lists `/rule-lists` — `web/src/pages/rule-lists.tsx` — full
  - List inspector (docked on the three routes above) — `web/src/components/inspector.tsx`, `web/src/components/list-pane.tsx`, `web/src/components/new-list-pane.tsx`, `web/src/components/match-tester.tsx`, `web/src/lib/inspect.ts` — full (new)
  - Sidebar (`web/src/components/nav.tsx`): unchanged — `Split routes` stays an exits-only section in the middle list, and `Rule lists` stays separate in the pinned bottom block above `Events` and `Settings` (exits vs. matcher library are distinct categories).
  - Add rule list dialog — `web/src/components/add-rule-list-dialog.tsx` — full (removed)
  - Edit rule list dialog — `web/src/components/edit-rule-list-dialog.tsx` — full (removed)
  - Bundle / Profile settings dialog — `web/src/components/edit-rule-source-dialog.tsx` — full (removed)
- **Removed with them:** the split route's `How matching works` toggle and panel, `Proxy exit for all`, the profile-added toast, the picker's `Add all N lists`, the 32-rule-limit toast, the rule's trouble hover card and pencil, the Rule lists table's fold, action slots and row menus.

## 2026-11-28 — `/ui-polish` whole-app pass (`t3/ui-polish-baseline-probe`)

- **Accepted visual & interaction choices:**
  - Sidebar 7-day failover counts (`web/src/lib/troubles.ts`) tone amber (`warn`) regardless of count so red (`bad`) stays reserved for traffic offline now (`e409af7e`).
  - Always-open bundle and profile headers on `/rule-lists` (`web/src/pages/rule-lists.tsx`) omit rolled-up child trouble when the troubled list row is visible directly below, keeping source-level refresh failures and hidden-child rollups (`52287972`).
  - Docked list inspector (`web/src/components/inspector.tsx`, `web/src/components/list-pane.tsx`) hides duplicate footer `Discard`/`Save` buttons and interruption notice while the top unsaved guard bar is shown, and compacts 2+ interrupted clients in the footer to `"Saving interrupts N clients"` with a `Fact` card listing each client (`401d09c1`).
  - New split route (`web/src/components/pipeline-card.tsx`) hides the destination match tester until at least one rule has a list picked (`0497fdee`).
  - Phone `/rule-lists` toolbar (`web/src/pages/rule-lists.tsx`) puts Search and `+ Add rule list` on row 1 and places the `Needs attention` filter chip on row 2 (`4d2c7477`).
  - List inspector (`web/src/components/list-pane.tsx`) labels list-origin settings `"URL & refresh"`, `"Bundle"`, or `"Profile"` so `"Source"` refers exclusively to proxy subscriptions; Settings Analytics Retention (`web/src/pages/settings.tsx`) orders `Discard` before `Save` to match all other editors (`c01a4b17`).

## 2026-11-29 — `/ui-polish` whole-app pass (`t3/ui-polish-diagonal-baseline`)

- **Accepted visual & interaction choices:**
  - Top bar (`web/src/components/app-shell.tsx`) spells out UniFi trouble (`"UniFi: No API key"`, `"UniFi: Key refused"`, `"UniFi not answering"`) beside the router icon from `640px` up, staying icon-only below `640px` like `"WAN down"` (`6d25468e`).
  - Dashboard New client card (`web/src/components/slot-board.tsx`) defaults a new client's exit to the first source with a working server rather than `Block`, falling back to `Block` only when no source has usable servers (`ff331739`).
  - Write engine (`web/src/lib/write.ts`, `web/src/lib/api.ts`) ends a failed save as soon as its last scheduled retry returns (30s budget for manual rule lists, 60s for remote-fetch lists) and surfaces HTTP 5xx server errors (e.g., `"Server error (HTTP 503)"`) while reserving `"timed out"` for unanswered timeouts (`d25eb86a`).
  - Exit menu (`web/src/components/exit-menu.tsx`) opens highlighted and scrolled to the currently selected exit while keeping the touch focus rule (`b3c42215`).
  - Split route (`web/src/components/rule-pipeline.tsx`, `web/src/pages/split-route.tsx`) auto-opens the new rule's list picker when `+ Add rule` is pressed (focusing the menu container on touch), and `/split-route/new` shows `"Add a rule list first"` beside disabled `Create` when no rule lists exist (`9d79d9bc`).
  - Split route rule rows (`web/src/components/pipeline-card.tsx`) show a quiet `"After save"` status on edited non-Direct/Block rules instead of leaving the status cell blank (`1f97a1e8`).
  - Touch (`pointer: coarse`) search fields, destination match tester, Events filter selects, and the Rule lists phone `+ Add rule list` button beside Search stand `36px` (`h-9`) tall, keeping desktop heights unchanged (`02b6bc18`).
  - Split route rule rows (`web/src/components/pipeline-card.tsx`) swap the rule number for a drag grip icon on row hover or focus (`b80db729`).
  - Settings (`web/src/pages/settings.tsx`) hides API key and Retention `Save` buttons until their section has unsaved changes (`68e73142`).

## 2026-11-29 — `/ui-polish` pass 2 (`t3/ui-polish-diagonal-pass2`)

- **Reverted / kept as-is:**
  - Delete dialog blocker rows (`web/src/components/delete-dialog.tsx`): keep showing doomed servers/groups inside the combobox on source deletes rather than replacing them with `"Choose new exit"` (reverted `7f8aac7c`).
  - Skeletons (`web/src/components/ui/skeleton.tsx`): keep immediate skeleton rendering without a 150ms reveal delay (reverted `52976328`).
- **Accepted visual & interaction choices:**
  - Open forms (`Source Settings`, `Add source`, Settings `API key`, and Settings `Retention`) own their no-answer error with one inline `Retry` while open and emit a toast only after closing/leaving (`512ae63d`).
  - Gateway-unreachable dimming (`web/src/components/app-shell.tsx`, `web/src/components/page.tsx`) dims stale page data only and keeps failed-read error cards (`HTTP 502` + `Retry`) at full contrast (`fd82aede`).
  - Settings Retention toasts (`web/src/pages/settings.tsx`) use `"Retention"` as their subject (matching `"API key"` and `"Check for updates"`) with shortened conflict value detail (`"7d"`, `"1y"`) (`3bb7ce02`).
