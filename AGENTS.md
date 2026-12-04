## UI building blocks

| Job | Owner |
| --- | --- |
| Discard and Save row, Still saving…, a button whose press is out; a write's no answer and its Retry; a box saved at once | `web/src/components/commit.tsx`: `DraftActions`, `BusyButton`, `StillSaving`, `NoAnswer`, `NoAnswerRetry`, `RetryButton`, `TickBox` |
| A name renamed in place: a heading's, a pane's, a tile's | `web/src/components/name-edit.tsx`: `NameEdit` |
| A form in a dialog, and a page's leave hearing its draft; the ask before a draft or a leave drops it, and the page's blocker that asks it | `web/src/components/form-dialog.tsx`: `FormDialog`, `DialogDrafts`; `web/src/components/discard-dialog.tsx`: `DiscardDialog`, `LeaveDialog`, `useLeaveBlocker` |
| Delete with what it takes repointed inline | `web/src/components/delete-dialog.tsx`: `DeleteDialog` |
| A read's waiting, failed and stale states | `web/src/components/page.tsx`: `useRead`, `Loaded`, `ReadFailed`, `RetryRead`, `FailedMark`, `Cross` |
| Empty list, no match, toolbar, page spacing | `web/src/components/page.tsx`: `EmptyState`, `NoMatch`, `Toolbar`, `BLOCK_GAP`, `HEADING_STACK` |
| Search and filter input; a searchable picker popover, its trigger, list and rows, and its cmdk search | `web/src/components/search-field.tsx`: `SearchField`; `web/src/components/pickers.tsx`: `Picker`, `PickerTrigger`, `PickerContent`, `PickerList`, `PickerItem`, `ListSearch` |
| A fact's card, a control's card, a card holding a fix, a text link | `web/src/components/card.tsx`: `Fact`, `Tip`, `OptionFact`, `ActionCard`, `Rows`, `TextLink` |
| A feed's outlined Refresh, its hover Tip, and while it fails its hover peek and its failure Popover card: Sources' and Rulesets' alike | `web/src/components/refresh-control.tsx`: `RefreshControl`, `RefreshFailureCard` |
| A pressed row in a list and the row the inspector shows | `web/src/components/ui/item.tsx`: `Item`, `ItemGroup`, `ItemPress`; `web/src/components/inspector.tsx`: `shownRow` |
| Shell, sidebar and content container; the inspector beside a page, or a page's outline beside its inspector, and their columns for a skeleton | `web/src/components/app-shell.tsx`; `web/src/components/inspector.tsx`: `InspectorLayout`, `ListDetailLayout`, `ListInspector`, `DOCK_GRID`, `LIST_DETAIL_GRID` |

Commits: an edit holds a draft until `DraftActions` saves it; a busy button keeps the keys (`aria-disabled`), a write with no answer shows `NoAnswerRetry` where it was pressed, a refusal under its field or as a toast.
Widths: page content lays out on `@container/main` (`@row` 40rem, `@dock` 60rem), a pane on `@container/pane`; only the shell reads the viewport (`md:`).
Touch: primitives own it (`tap` 44px hit area, `pointer-coarse:min-h-tap` picked rows, 36px `h-field`: `SearchField` everywhere, `Toolbar`'s buttons and selects); pages hold no `pointer-coarse:`.

Reuse the owner for listed jobs; if content breaks a slot budget, follow the overflow ladder before adding a variant or hand-rolling inline glue.
