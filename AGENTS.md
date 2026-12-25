## Checks & compatibility

- Quick checks: `scripts/quick.sh` (`both` default fast cached loop; `go`, `page`, `go-full`, `page-full`, or `full` for uncached + full Playwright E2E). Iterate on targeted checks (`go test -short ./internal/<pkg>`, `cd web && npm run typecheck && npm run lint && npm test`, or `cd web && npx playwright test tests/e2e/<file>`) before running the full suite; slow and Lima VM checks are in `lab/README.md`.
- Released project: keep the cross-version upgrade, schema, HTTP, and CLI contract in `docs/release.md#compatibility-contract`.

## UI building blocks

| Job | Owner |
| --- | --- |
| Draft actions, pending buttons including server tests, unanswered writes and retries, instant-save checkboxes | `web/src/components/commit.tsx`: `DraftActions`, `BusyButton`, `StillSaving`, `NoAnswer`, `NoAnswerRetry`, `RetryButton`, `TickBox`, `useTried` |
| Connection fields, allow-list picker, initial Exit, stored settings and inline refusals | `web/src/components/connection-form.tsx`: `ConnectionFields`, `AllowField`, `workingSource`, `startExit`, `storedConnection`, `connectionForm` |
| A Network connection's networks and clients: the network rows, occupancy bar and client list | `web/src/components/network-scope.tsx`: `ScopeField` |
| A chip well that opens its popover, its removable and editable chips, and the editor of one entry | `web/src/components/chip-box.tsx`: `ChipBox`, `Chip`, `ChipEditor`, `EditMark`, `chipBack` |
| Dashboard tile borders, shared tile facts/names/networks, and route details shared with Traffic | `web/src/components/tile.tsx`: `TILE_WARN`, `TILE_FAILED`, `TILE_FACT`, `TileName`, `TileNetworks` and `web/src/components/slot-line.tsx`: `RoutePopover` |
| A name renamed in place: a heading's, a pane's, a tile's, a row's | `web/src/components/name-edit.tsx`: `NameEdit` |
| A form in a dialog, and a page's leave hearing its draft; the ask before a draft or a leave drops it, and the page's blocker that asks it | `web/src/components/form-dialog.tsx`: `FormDialog`, `DialogDrafts`; `web/src/components/discard-dialog.tsx`: `DiscardDialog`, `LeaveDialog`, `useLeaveBlocker` |
| Delete button (outlined in headings and bars, ghost on tiles), inline row remove button (`RemoveButton`); Delete with what it takes repointed inline | `web/src/components/delete-dialog.tsx`: `DeleteButton`, `RemoveButton`, `DeleteDialog` |
| A read's waiting, failed and stale states | `web/src/components/page.tsx`: `useRead`, `Loaded`, `ReadFailed`, `RetryRead`, `Unread`, `Cross` |
| Empty list, no match, toolbar, card heading, page spacing | `web/src/components/page.tsx`: `EmptyState`, `NoMatch`, `Toolbar`, `CardHeading`, `BLOCK_GAP`, `HEADING_STACK` |
| Search and filter input; a searchable picker popover, its trigger, list, failed row and rows, and its cmdk search | `web/src/components/search-field.tsx`: `SearchField`; `web/src/components/pickers.tsx`: `Picker`, `PickerTrigger`, `PickerContent`, `PickerList`, `PickerItem`, `FailedList`, `ListSearch` |
| A filterable toolbar: its Filter button, tabs, column filters, and the count at its end | `web/src/components/filter-chips.tsx`: `FilterToolbar`, `FilterLine`, `FilterTabs`, `FilterHeader`, `LineEnd` |
| A long table drawn only near the screen, its rows' places and the row with the keys | `web/src/components/row-window.tsx`: `useRowWindow`, `useRowFocus`, `RowGap`, `placed`, `rowCountOf` |
| What stands where a page can't: an unknown address, code that broke or didn't load | `web/src/components/no-page.tsx`: `NotFound`, `PageFailed` |
| A fact's card, a control's card, a card holding a fix, shared fact grid, a text link; a link out of the app, its mark, new tab and cue | `web/src/components/card.tsx`: `Fact`, `CutFact`, `Dotted`, `Tip`, `OptionFact`, `ActionCard`, `Rows`, `FACT_GRID`, `FACT_CELL`, `TextLink`, `ExternalLink` |
| A fault's mark, a trouble's toned note or words and their tints; a status's dot, rating, muted words and Pending | `web/src/components/status.tsx`: `FaultIcon`, `ToneNote`, `Toned`, `TONE_TEXT`, `TONE_CHIP`, `MarkIcon`, `RatingMark`, `DotMark`, `SlotDot`, `Quiet`, `Pending` |
| A pool's, a route's, a ruleset's or a client's mark, its icon on a control, its link to its page, and what takes it (Used by) | `web/src/components/entity.tsx`: `EntityMark`, `EntityIcon`, `rulesetKind`, `UseLink`, `UseRun`, `UsedBy`, `CarryGroups` |
| A server's or pool's live and offline status fact card | `web/src/components/server.tsx`: `ServerFact`, `PoolFact`, `RatingFact` |
| A feed's Refresh control, its schedule info, and its failure details/Retry card: Sources' and Rulesets' alike | `web/src/components/refresh-control.tsx`: `RefreshControl`, `RefreshFailureCard` |
| A pressed row in a list | `web/src/components/ui/item.tsx`: `Item`, `ItemMedia`, `ItemContent`, `ItemTitle` |
| Shell, sidebar and content container | `web/src/components/app-shell.tsx` |

Commits: an edit holds a draft until `DraftActions` saves it; a busy button keeps the keys (`aria-disabled`), a write with no answer shows `NoAnswerRetry` where it was pressed, a refusal under its field or as a toast.
Reads: an unreachable gateway recovers once in the shell banner (`Reconnect`), a failed read once per section (`ReadFailed`), and one-fact slots fall back to a quiet `—` or `Unread`.
Widths: page content lays out on `@container/main` (`@row` 40rem, `@dock` 60rem); only the shell, dialogs, and portalled popovers read the viewport (`md:`); phone-only arrangements use `@max-[30rem]/main`, since the sidebar leaves the page 504–639px wide in 768–903px windows.
Touch: primitives own it (`tap` 44px hit area, `pointer-coarse:min-h-tap` picked rows, and uniform touch control heights on `Button`, `Input`, `InputGroup`, `SelectTrigger`, and `Toggle`: `default`/`icon` 32px `h-8`, `sm`/`icon-sm` 28px `h-7`, `lg`/`icon-lg` 36px `h-9`); pages hold no `pointer-coarse:`.
Floating: `web/src/components/ui/floating.tsx` owns anchor tracking and detached closes (`FloatingRoot`, `FloatingAnchor`, `useAnchor`, `useCloseAutoFocus`): menus, popovers, selects, and click cards close when their trigger leaves view (restoring focus with `preventScroll`), and hover cards dismiss on ancestor scroll, resize, or trigger shift.
Cards: terse 1-line tooltips omit text already visible on the trigger; hover-opened cards let pointer events through; entity hovercards (`ServerFact`, `PoolFact`) stay complete and uniform, defaulting to `side="bottom"` (`side="right"` beside menus and popovers when 240px is free, otherwise `side="bottom" align="end"`).

Reuse the owner for listed jobs.
