## UI building blocks

| Job | Owner |
| --- | --- |
| Discard and Save row, Still saving…, a button whose press is out; a write's no answer and its Retry; a box saved at once | `web/src/components/commit.tsx`: `DraftActions`, `BusyButton`, `StillSaving`, `NoAnswer`, `NoAnswerRetry`, `RetryButton`, `TickBox` |
| A name renamed in place: a heading's, a pane's, a tile's, a row's | `web/src/components/name-edit.tsx`: `NameEdit` |
| A form in a dialog, and a page's leave hearing its draft; the ask before a draft or a leave drops it, and the page's blocker that asks it | `web/src/components/form-dialog.tsx`: `FormDialog`, `DialogDrafts`; `web/src/components/discard-dialog.tsx`: `DiscardDialog`, `LeaveDialog`, `useLeaveBlocker` |
| Delete button (outlined in headings and bars, ghost on tiles); Delete with what it takes repointed inline | `web/src/components/delete-dialog.tsx`: `DeleteButton`, `DeleteDialog` |
| A read's waiting, failed and stale states | `web/src/components/page.tsx`: `useRead`, `Loaded`, `ReadFailed`, `RetryRead`, `FailedMark`, `Cross` |
| Empty list, no match, toolbar, page spacing | `web/src/components/page.tsx`: `EmptyState`, `NoMatch`, `Toolbar`, `BLOCK_GAP`, `HEADING_STACK` |
| Search and filter input; a searchable picker popover, its trigger, list and rows, and its cmdk search | `web/src/components/search-field.tsx`: `SearchField`; `web/src/components/pickers.tsx`: `Picker`, `PickerTrigger`, `PickerContent`, `PickerList`, `PickerItem`, `ListSearch` |
| A fact's card, a control's card, a card holding a fix, a text link; a link out of the app, its mark, new tab and cue | `web/src/components/card.tsx`: `Fact`, `Tip`, `OptionFact`, `ActionCard`, `Rows`, `TextLink`, `ExternalLink` |
| A fault's mark, a trouble's toned note or words and their tints; a status's dot, rating, muted words and Pending | `web/src/components/status.tsx`: `FaultIcon`, `ToneNote`, `Toned`, `TONE_TEXT`, `TONE_CHIP`, `MarkIcon`, `RatingMark`, `DotMark`, `SlotDot`, `Quiet`, `Pending` |
| A pool's, a route's, a ruleset's or a client's mark, its icon on a control, its link to its page, and what takes it (Used by) | `web/src/components/entity.tsx`: `EntityMark`, `EntityIcon`, `rulesetKind`, `UseLink`, `UseRun`, `UsedBy`, `CarryGroups` |
| A server's or pool's live and offline status fact card | `web/src/components/server.tsx`: `ServerFact`, `PoolFact` |
| A feed's Refresh control, its schedule info, and its failure details/Retry card: Sources' and Rulesets' alike | `web/src/components/refresh-control.tsx`: `RefreshControl`, `RefreshFailureCard` |
| A pressed row in a list | `web/src/components/ui/item.tsx`: `Item`, `ItemMedia`, `ItemContent`, `ItemTitle` |
| Shell, sidebar and content container | `web/src/components/app-shell.tsx` |

Commits: an edit holds a draft until `DraftActions` saves it; a busy button keeps the keys (`aria-disabled`), a write with no answer shows `NoAnswerRetry` where it was pressed, a refusal under its field or as a toast.
Widths: page content lays out on `@container/main` (`@row` 40rem, `@dock` 60rem), a pane on `@container/pane`; only the shell reads the viewport (`md:`).
Touch: primitives own it (`tap` 44px hit area, `pointer-coarse:min-h-tap` picked rows, 36px `h-field`: `SearchField` everywhere, `Toolbar`'s buttons and selects); pages hold no `pointer-coarse:`.
Cards: terse 1-line tooltips omit text already visible on the trigger; entity hovercards (`ServerFact`, `PoolFact`) stay complete and uniform, defaulting to `side="bottom"` (`side="right"` inside cascading menus).

Reuse the owner for listed jobs; if content breaks a slot budget, follow the overflow ladder before adding a variant or hand-rolling inline glue.
