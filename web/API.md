# The page's API contract

This is what the web page needs from the daemon. `internal/daemon/web.go` serves it. The page parses every answer against `src/lib/schema.ts`, which holds the JSON shapes. `tests/e2e/fake-daemon.mjs` enforces the rules below in the end-to-end checks, `tests/e2e/contract.test.mjs` holds the Go handler and the fake to the same answers, and `src/lib/write.ts` is what the page does with each answer.

All paths are under the page's base path, for example `/sidegate/`. A response means durable acceptance, not applied readiness: what follows arrives through `api/events`.

## Routes

| Method and path | Request | 2xx answer |
|---|---|---|
| `GET api/session` | | `Session`: the user, the CSRF token, the daemon's `version`, a tag such as `v0.1.0` or `dev-…` from a checkout, and `release`, the name of the release under `releases/` it runs from, `null` outside one |
| `GET api/state` | | `View`: slots, sources, groups, split routes, rule sources, rule lists and their revisions, and the built-in Exits |
| `GET api/servers?limit=&cursor=&source=&country=` | | `ServerPage`: `next` is empty on the last page |
| `GET api/analytics?from=&to=&bucket=&source=&lineage=` | `bucket` as `300s`; the last two repeat | `AnalyticsReport` |
| `GET api/switches` | | `SwitchEvent[]` |
| `GET api/replaced` | | `ReplacedEvent[]`, newest first: servers a refresh kept across a changed connection on a credential or name match. Moves no slot |
| `GET api/settings` | | `SettingsView` |
| `PUT api/settings` | `Settings`, with `If-Match`. It keeps the stored `checkForUpdates` | `SettingsView` |
| `PUT api/settings/check-for-updates` | `{ checkForUpdates }`, no precondition | `SettingsView` |
| `GET api/update` | | `UpdateView`, see "Updates" |
| `POST api/update/check` | `{ auto }`, CSRF only | `UpdateView`, once the check ended. `422 noReleases` to a check that isn't automatic on a development build |
| `POST api/update` | `{ version, restartsCore }`, CSRF only, sent once | `202` `UpdateView` |
| `PUT api/unifi/key` | `{ key }`, no precondition | `{}`. `422 keyRefused` or `422 notAnswering`, see "UniFi's key" |
| `PUT api/slots/{id}` | A create (`If-None-Match: *`) sends `SlotInput`, `{ name, exit }`. An Exit is required (any leaf Exit or a split route). An edit (`If-Match`) sends one `SlotEdit`, see "Timed switches". See "Rules and rule lists" | `SlotView` |
| `DELETE api/slots/{id}` | no body | any 2xx. `409 referenced` while UniFi routes point at it, as of the daemon's last read of its VPN Client, which a restart keeps |
| `POST api/slots/{id}/client/enable` | no body | `202`. `422` unless `unifi.client` is `disabled` |
| `POST api/slots/{id}/client/recreate` | no body | `202`. `422` unless `unifi.client` is `deleted` |
| `PUT api/split-routes/{id}` | `SplitRouteInput`, with a precondition. A default leaf Exit is required (never another split route), and so is `rules`. A replace may send `[]`; a create (`If-None-Match: *`) needs at least one rule, else `422 ruleMissing`. See "Rules and rule lists" | `SplitRouteView` |
| `DELETE api/split-routes/{id}` | no body | any 2xx. `409 referenced` naming the slots |
| `PUT api/sources/{id}` | `SourceInput`, with a precondition | `SourceView` |
| `DELETE api/sources/{id}` | no body | any 2xx. `409 referenced` naming the routes, see below |
| `POST api/sources/{id}/refresh` | no body, or `{ userAgent }`, no precondition | `202`. `422` on a pasted source. See "Saving a source" |
| `GET api/sources/{id}/refreshes` | | `RefreshEvent[]`, newest first. `404` for a source that isn't there |
| `GET api/sources/{id}/url` | | `{ url }`, the source's URL with its token, for its editor. `404` for a pasted source |
| `PUT api/groups/{id}` | `GroupCreate` with `If-None-Match: *`, `GroupInput` with `If-Match`. See "Filters" | `GroupView` |
| `DELETE api/groups/{id}` | no body | any 2xx. `409 referenced` naming the routes |
| `PUT api/groups/{id}/ticked/{id}` | `{ ticked }`, no precondition. The second id is the server's lineage | `GroupView` |
| `POST api/groups/{id}/preferred/{id}`, `POST api/sources/{id}/preferred/{id}` | `{ "seconds": 3600 \| 14400 \| 86400 }`, how long the pin holds, no precondition. The second id is the server's lineage | `ProbeResult`, the Test it ran. See "Preferring a server" |
| `DELETE api/groups/{id}/preferred/{id}?endsAt=`, `DELETE api/sources/{id}/preferred/{id}?endsAt=` | no body. `endsAt` is the preference's, as the view gave it | `{}`. See "Preferring a server" |
| `POST api/built-ins/all/preferred/{id}`, `DELETE api/built-ins/all/preferred/{id}?endsAt=` | as a group's | as a group's |
| `POST api/rule-sources/inspect` | `{ url }` or `{ sourceId }`, CSRF only | `RuleSourceInspection`. See "Rule sources" |
| `PUT api/rule-sources` | `RuleSourceInput`, with `If-None-Match: *`. The daemon makes every id | `{ source: RuleSourceView, lists: RuleListView[] }`. `409 duplicateUrl` naming the source that reads the URL |
| `PUT api/rule-sources/{id}` | `RuleSourceUpdate`, with `If-Match` | `RuleSourceView` |
| `DELETE api/rule-sources/{id}` | no body, `If-Match` optional, `If-None-Match` is `428 preconditionMissing` | any 2xx, the source's lists and URL with it. `409 referenced` naming every rule of its lists |
| `POST api/rule-sources/{id}/refresh` | no body | `202 {}`, paused or not |
| `GET api/rule-sources/{id}/url` | | `{ url, revision }`, the source's whole URL for its editor, never cached |
| `PUT api/rule-lists` | `RuleListInput`, with `If-None-Match: *`: pasted text, or tags of a bundle. The daemon makes the id | `RuleListView` |
| `PUT api/rule-lists/{id}` | `RuleListInput`, with `If-Match` | `RuleListView` |
| `DELETE api/rule-lists/{id}?sourceRevision=` | no body, `If-Match` optional, `If-None-Match` is `428 preconditionMissing`. `sourceRevision` only for a source's last list | any 2xx. `409 referenced` naming the rules. See "Rule sources" |
| `GET api/rule-lists/{id}/text` | | `{ revision, text }`, a pasted list's text and the revision it is of. `404` for a list picked of a source |
| `POST api/groups/preview` | `{ members }`, CSRF only | `GroupPreview` |
| `POST api/servers/{id}/probe` | no body | `ProbeResult`. `404` for a server with no route |
| `GET api/events` | | server-sent events, see below |

The page reads slots, sources and rule lists from `api/state`, so there is no `GET` of any of them. `bucket` must be a whole number of 5 minutes, or the read is refused with `400`. Each bucket starts at a multiple of `bucket` since 1970, whatever `from` is, and the first and last can hold less than a whole step. A probe of a server the core can't run, or that left its source, is a `404`. Any other server gets a probe route for the length of its test, and a test whose route doesn't come answers `unknown`, never `failed`.

`udp` in `api/servers` is what a server's DNS checks over UDP add up to. Only a server a slot is on is checked. It is `passed` after a check passed, and one or two failures since don't change it. It is `failed` after three failures in a row, until one passes. It is `unknown` before the first check, and when the newest check couldn't say anything, as when every server fails at once. A slot moved off a `failed` server to one that `passed` shows the reason `udpMove`, and its open connections close as for a Failover.

Ids are the client's, random, and never derived from a name: a PUT to an unused id is a create. A source's `url` is `https` only: an `http` address is `422`, and a redirect to one fails the fetch with `redirect_refused`. It comes back only on its own route, never in a view, and `null` in a replace leaves the stored one as it is. A fetched source's `origin.host` is its URL's host alone, in lower case and an IPv6 literal bracketed, which carries no token, so its editor can show `https://<host>/•••`. Each fetched source sends a device ID of its own, made when it is created, for panels that limit devices. A source's `addedAt` is when it was created, kept across renames and restarts, and `null` for a source stored before the daemon kept it. `userAgent` is what the provider sees: empty means `Happ/3.0.0`, since some providers answer `404` to a name they don't know. A source whose name follows its provider's title or URL host, and finds that name taken, is numbered: `Aurora 2`.

## Filters

A group's `members` are its rule: conditions, joined by AND. Each set condition is `{ not, values }`: is any of the values, or with `not` none of them. Is any of no values isn't set. Is none of no values is set and passes every server, which is what a group that excluded only a deleted source is left with. `include` and `exclude` are case-insensitive RE2 patterns over a server's label and every tag it was seen under. `box` is the condition on a server's tick: `"ticked"`, `"unticked"`, or `null`, unset. Any other value is `422`. A group's `ticked` lists the servers ticked in it by lineage. A tick is a fact about the server in that group and changes no member while `box` is `null`. `PUT api/groups/{id}/ticked/{id}` saves one at once, `{ "ticked": true }` or `false`, with no precondition and with the group's `revision` unchanged, so a rule edit open beside it still saves. Ticking a server the gateway doesn't know, or a tombstone, is `422`. Unticking any is allowed. A create is `GroupCreate`, the name, the rule and `ticked` in one write, so the group and its ticks are stored together or not at all. `ticked` is a list, `[]` for none: a create without it, or with `null`, is `400 malformed`. Its ticks follow a tick's rules, and one named twice, empty or `null` is `422 malformed`. A create that no server could ever pass is `422 ruleMissing` and stores nothing: one with no condition set, or with `"box": "ticked"` and nothing ticked, whatever else is set. A rule no server matches today is stored, and so is one whose conditions can't both hold, such as an include and an exclude that are the same pattern, or ticks the other conditions leave out. A replace is `GroupInput`: it keeps the stored ticks, and one that sends `ticked` is `400`. Only a create is held to the rule: a replace or a source's delete can still leave a group with no server. A source has no rule: every present server it lists is offered, and a `SourceInput` that sends `pick` is `400`. The step to state version 14 drops each source's stored rule, so a group's rule then matches a server that rule left out.

On a group, conditions that are all unset, `box` included, match nothing, so a hand-picked group is `"box": "ticked"` alone, and `resolved` is the present servers every set condition matches. A group preview returns `matched`, the present servers every set condition but `box` matches, and the page applies `box` from the ticks it shows. A group stored before ticks keeps its conditions and reads its hand lists as nothing: a group of picks alone matches nothing until its servers are ticked and its box condition set. Each place in a server's `seen` is a config's outbound: `position` counts the config's proxy roots from 1 in provider order, valid or not, and `configKey` names the config across refreshes. A position only shows where a server sits: no rule, name or country reads it.

### The feed

A source's `feed` is what its latest document listed, and is `null` until a document is read: a subscription's next refresh after the step to state version 13, and pasted text when it is pasted again. Its `configs` come in the document's order, each with its `place`, its item in the document's list from 1, its `name`, `servers`, the proxy roots that became a server, and `skipped`, its other outbounds by `index` in the config's outbound list from 1. A `key` names the config as `configKey` does in `seen`, and is `null` for a config with no server. A skipped outbound has a `reason`: `helper`, a utility such as freedom or blackhole with its `protocol`; `hop`, one another outbound dials through, so it is part of that server; or `refused`, a proxy root the core can't run, with its `position` among the roots and the parser's `code` and `field`. So a config's roots are the indexes no helper or hop holds, in position order, and the page lays a config's outbounds out in feed order from `seen` and `skipped` alone. A config whose outbounds repeat a tag is refused whole: each of its roots is `refused` with `duplicate_tag` on `tag`. An item with no server the gateway can run, such as a config of only utility outbounds, still counts, so places can skip a number. A document that lists its configs in another order moves `place` and nothing else.

A server's `label` is its `name` and its `number`. `name` has the parts of its name the feed gives, each plain: `remarks`, its home config's remarks, and `tag`, its tag there. A part that is only flags is no part, so a server whose remarks and tag are each a flag has a null `name` and its flag only as its country. At least one of them is set, and a server with no home has only its most frequent `tag`. `name` is null when the feed names the server nowhere, and the label is "Server". `home` is the `configKey` of the config it is named from, which `seen` and the feed carry, or null. A server whose home has no remarks and calls it by no tag has a `home` and a null `name`. A share link, a Clash proxy, a sing-box outbound and a SIP008 server each give their one name as their config's remarks, and their place in `seen` has an empty `tag`. `number` is from 2, added to tell two servers of one name apart. `country.source` says where its country came from: `rule`, an owner's rule over its name, `tagFlag`, the one flag its tags carry, `configFlag`, the one flag its home's remarks carry, or `unknown`. The page draws a name from `name` and `number`, never by splitting `label`, and lists a source's servers under their `home` when one config is home to more than one of them.

The daemon answers only requests its nginx hook vouched for. The hook sets `X-Sidegate-Auth` from UniFi's login subrequest and `X-Sidegate-Proof` to a random value only root can read, replacing whatever the browser sent in either. Without both the answer is a `401` with no `kind`, which the page reads as coming from in front of the daemon. So being allowed on the socket isn't enough, and a changed login contract closes the page.

UniFi's login runs a CSRF check of its own in front of the daemon. A `PUT`, `POST` or `DELETE` must carry the session's UniFi token in `X-Csrf-Token`, or nginx answers `403` from the auth subrequest and the daemon never sees the request. nginx hands the token out in `X-Csrf-Token` on a 200, 201, 204, 206, 301, 302, 303, 304, 307 or 308 answer to a request that carried none, the codes nginx's `add_header` covers without `always`, so the page keeps the latest it has seen and sends it on every mutation, previews included. It sends none until it has seen one. The hook clears `X-Csrf-Token` before the daemon, which keeps its own check below, since UniFi's doesn't run for an API key or on a console with it turned off.

A `401` or `403` with no `kind` was refused in front of the daemon, so that attempt stored nothing. On the first such refusal the page reads `api/session` again, which brings both tokens anew, and sends the write at once under the same key; a failed read of `api/session` still sends it, so a signed-out session is answered by its own `401`. A second refusal ends the write: "session expired" or "UniFi refused" with Sign in, or, when an earlier attempt may have landed, no answer, settled by a fresh read.

## Every mutation

A mutation is anything but `GET`. Every answer to one that takes a key carries `Sidegate-Revision`, the view revision the write was committed at, and the first answer's for a replay. Every write the daemon takes moves the view's revision, one that changed nothing included, so a view at that revision shows the write. A `412`, a daemon refusal and each refusal in the list below carry it too. A `5xx` carries the current one, since it committed nothing. It is the number "Read your own write" compares.

```
HTTP/1.1 200 OK
Sidegate-Revision: 42
```

Checks run in this order, and none of the refusals in this list is remembered under the key:

1. `X-Sidegate-Csrf` must match the daemon's token, from `api/session`, or `403` with kind `csrf`. The page fetches `api/session` again and resends once under the same key.
2. `Idempotency-Key` must be present, or `400` with kind `validation`.
3. A request with a body must have `Content-Type: application/json`, or `415` with kind `validation`. A request with no body needs no `Content-Type`, and sends none: `DELETE`, probe and a refresh that carries no User-Agent are like this.

### Routes that take the CSRF check only

A preview stores nothing, so `POST api/groups/preview` takes `X-Sidegate-Csrf` and no `Idempotency-Key`. Its answer is never remembered. An inspection stores nothing either, so `POST api/rule-sources/inspect` is the same. So do `POST api/update/check` and `POST api/update`: an update's result is read from `GET api/update` and not answered, so a lost answer needs no replay. None of the four carries `Sidegate-Revision`.

`PUT api/sources/{id}`, `PUT api/rule-lists` and `PUT api/rule-lists/{id}` accept up to 1 MiB, because pasted text is big, and the nginx hook passes a body that size. Every other mutation accepts 64 KiB.

## Revisions and preconditions

A revision is a non-negative integer. At one id it counts up by one, also across a delete and a create at that id, so an old `If-Match` can never pass on a new item. A slot names it `version`. Sources, groups, split routes, rule sources, rule lists and settings name it `revision`. The page reads it from the JSON of a 2xx, so a 2xx needs no `ETag`.

A versioned PUT carries exactly one of these:

| Header | Meaning | Refused with |
|---|---|---|
| `If-None-Match: *` | Create: nothing is stored at this id | `412` if something is |
| `If-Match: "<revision>"` | Replace: this revision is stored | `412` if another is, `404` if nothing is |
| neither, or both | | `428` with kind `validation` |

Settings always exist, so their PUT is always a replace. `checkForUpdates` says whether the page checks for a newer release, and is `true` until the owner turns it off; a settings body stored before it existed reads `true`. Only `PUT api/settings/check-for-updates` changes it, `{ "checkForUpdates": false }` or `true`, at once and with no precondition, as a tick is. A `Settings` that sends it, or a check that leaves it out or sends anything but `true` or `false`, is `400 malformed`. Either write moves the settings `revision`, so a Retention edit open beside the box saves over the revision it reads then.

A `412` names the revision stored at the moment of the refusal, because a later read may find a third writer's revision instead. It does so in the body and in `ETag`:

```
HTTP/1.1 412 Precondition Failed
ETag: "6"
Content-Type: application/json

{ "kind": "staleRevision", "message": "Changed by another editor.", "revision": 6 }
```

The page takes the body's `revision` first, then `ETag`, weak or strong. With neither, it reads the item to name the revision in the conflict it shows.

A `404` on a replace means the item is gone. A form that opened as a create goes back to creating at the same id with the draft kept, so the id must be free again after a delete. An editor of an existing item shows the failure and keeps the draft.

## Idempotency

The key belongs to one user action, and the page sends an action again unchanged when it can't tell whether it landed. These rules make that safe.

- **Fingerprint.** A key is tied to the method, path, `If-Match`, `If-None-Match` and body bytes of its first request.
- **Replay.** The same key with the same fingerprint gets the first answer's status, body and headers, with no second write and no fresh precondition check. A `412` and any other 4xx from the handler are replayed like a 2xx.
- **Reuse.** The same key with another fingerprint gets `422` with kind `validation`, and writes nothing.
- **5xx is not remembered.** The key stays free, so the resend is processed as a first request. A 5xx must therefore mean nothing was committed.
- **Durability.** The answer is stored in the same transaction as the write, so a crash can't commit one without the other.
- **Concurrency.** Two requests under one key are serialized: the second gets the first's answer.
- **Retention.** Keep a key for at least 24 hours, across restarts. The page sends a key again for at most 30 s by itself, and later only when the reader presses the same request again after it ended with no answer, a toast's Retry or an unchanged Add, while the page is open; nothing is kept across a reload. A resend after expiry is a first request again: its precondition still stops a second commit, a `412` on a create is read as that create, and on a replace the page shows a conflict naming what is stored, which is true whoever stored it.

A replay says only that that old write happened. It carries the first answer's `Sidegate-Revision`, so the page settles it on a view at or past that, which shows whatever came after.

## Read your own write

A read answered after a 2xx must show that write or a later one. `api/state` and `api/settings` can't come from a cache older than the last commit: the page settles a write only on a view at or past the answer's revision, and an older one would leave the write Pending until a newer read.

A write has settled on the page once `api/state`'s `revision` is at or past the answer's `Sidegate-Revision`, or for settings once `api/settings`' `revision` is at or past the answer's. Both numbers are the daemon's and only grow, so no ordering of tabs, replays or late answers can settle a write on a view older than it.

## The page's writes

A write goes again under its key at 1, 2, 4, 8 and 15 s after it was first sent, `api/session` read again first, until an answer ends it, and is ended at 30 s as "timed out". It ends at once on a `2xx`, a `412`, the daemon's own refusal, or a plain `4xx` from in front of the daemon (`413`, `429`), which stored nothing. It goes again on no connection, a `5xx` and a `2xx` it can't read, which may have landed. A `401` or `403` from in front, or the daemon's `csrf`, heals once with `api/session` read again, and then ends. A `412` on a create is read as that create landing earlier, since only this page knew the id. A read with no answer in 10 s is failed on the page. While a write waits on a read, the page keeps a read begun after the answer, or after the 30 s end, out or due: at once, and when one ends without settling it, the next 1, 2, 4 and 8 s later, then every 10 s, one at a time.

## Errors

Every error from the daemon has this body, with `revision` only on a `412`, `detail` only on a refused pattern, a refused line of a pasted rule list, a failed read and a missing tag, `existingSourceId` and `existingName` only on `duplicateUrl`, and `usedBy` only on `inUse`, a `UsageRef` for each route the delete was refused for (see "What a slot uses"):

```json
{ "kind": "validation", "reason": "sourceEmpty", "message": "That source has no servers now.", "revision": 6 }
```

`reason` names the cause, one name per cause, and the page words it from its one table, `REFUSAL_WORDS` in `src/lib/troubles.ts`. `message` is a sentence for the CLI and the log; the page shows it only for a reason it has no words for. The reasons are `Reason` in `internal/daemon/refusals.go`, and `tests/wire/enums.json` holds that list and the page's table equal:

| Reason | Cause |
|---|---|
| `noRoute` | No route at that path |
| `badQuery` | A read's query: `limit`, `from`, `to`, `bucket` or the range they make, or a Clear's `endsAt` |
| `keyMissing` | No `Idempotency-Key` |
| `keyReused` | The key was sent with another request |
| `tokenExpired` | `X-Sidegate-Csrf` isn't the daemon's token (kind `csrf`) |
| `tooLarge` | The body is over its limit |
| `notJSON` | A body that isn't `application/json` |
| `malformed` | A request not in the expected form, or a rule or Exit the page never sends |
| `preconditionMissing` | Neither or both of `If-Match` and `If-None-Match` |
| `stale` | Another revision is stored, or a press began before the owner's later press or Clear landed (`412`) |
| `unavailable`, `busy`, `notSaved`, `probeUnfinished` | The gateway couldn't answer, was busy, couldn't commit, or a Test didn't finish (`503`) |
| `badId` | An id that isn't 1 to 32 letters, digits, dashes and underscores |
| `badUserAgent` | A User-Agent that isn't one line of at most 200 characters |
| `badRefresh` | A negative refresh interval, or a rule source's outside 15 minutes to 7 days |
| `notHttps` | A source or rule source URL that isn't `https`, or one with user info, an empty or invalid port, a scoped IPv6 address or a host of non-ASCII bytes |
| `slotGone`, `groupGone`, `sourceGone`, `splitRouteGone`, `serverGone` | What the write names isn't there, or is a tombstone |
| `notTestable` | A Test of a server the core can't run, or that left its source |
| `groupEmpty`, `sourceEmpty`, `builtInEmpty` | An Exit on a group or source no present server is in, or on All servers when no source has one the core runs |
| `ruleListGone` | A rule, or a write or text read, names a list that isn't there |
| `ruleSourceGone` | A write, a URL read or an inspection names a rule source that isn't there |
| `ruleListEmpty` | A rule on a list nothing was accepted of yet |
| `duplicateUrl` | Another rule source reads that URL, however it is written (`409`, kind `conflict`). `existingSourceId` and `existingName` name it |
| `formatChanged` | The URL holds another shape than the write was made for: inspect it again |
| `notBundle` | A list of its own picked of a source that holds no bundle, or of no tags |
| `profileManaged` | A delete of a routing profile's list, which goes only as its bucket does |
| `bucketRemoved` | A new rule on a list whose bucket its profile no longer holds, or a new URL whose profile lacks a bucket a rule matches |
| `sourceRevisionMissing` | A delete of a source's last list, which deletes the source, without `?sourceRevision` (`428`). A stale one is `412 stale` with the source's revision |
| `duplicateRuleList` | Two rules of one split route on one list |
| `tooManyRules` | More than 32 rules on one split route |
| `tooManyEntries`, `noUsableEntries` | Entries past 250,000, or none. Past 512 KiB of pasted text or 8 MiB fetched they are `tooLarge` |
| `badRuleEntry` | A pasted line that is no entry. `detail` names the line and why: `Invalid entry on line 3`, `Private IP range on line 2`, `IPv6 is not supported on line 1` |
| `unsupportedFormat` | A file the gateway can't read as a rule list: an unknown binary, an archive, or a compiled rule-set it can't follow |
| `fetchFailed` | A read a write needed failed. `detail` names why (e.g. `HTTP 404`, `Request timed out`, `Connection failed`) |
| `badSelection` | A pick of an unknown kind, or of no tags, more than 64, or a tag that isn't letters, digits and `-_.!`, or of a bucket that isn't one of a profile's six |
| `missingTag` | A picked tag isn't in the bundle, or a profile names one its bundles lack. `detail` names each, `youtube, netflix` or `geosite:twitch-ads` |
| `deeplinkNotSupported` | A Happ or INCY deeplink (`happ://`, `incy://`) where a URL or pasted entries belong: it pins the lists it names, so it never refreshes. The page says so as it is typed, before anything is sent |
| `budgetExceeded` | The rule lists together would hold more than the gateway has room for |
| `inUse` | A delete of a group, source, split route, rule source or rule list a slot or split route uses |
| `routed` | A delete of a slot UniFi routes point at |
| `sourcesGone` | A rule whose every source is gone |
| `ownerIdle` | A press on a group or source no slot follows |
| `notMember` | A press on a server the group or source doesn't use |
| `serverChanged` | A press whose server took a new revision, or whose core restarted, while its Test ran. Pressing again tests the new one |
| `failedSince` | A press whose server failed after its Test began |
| `clientsFull` | UniFi's limit of VPN Clients is reached |
| `slotsFull` | Every slot is taken |
| `clientNotDisabled`, `clientPresent` | Enable of a client that isn't disabled, Recreate of one still in UniFi |
| `noReleases` | A check or an update on a build that takes none: a development build, or one that doesn't run from `releases/` (kind `unsupported`) |
| `nothingNewer` | An update while no newer release is offered |
| `offerChanged` | An update whose `version` or `restartsCore` isn't what is offered now. The page reads `api/update` again |
| `lifecycleRunning` | An update while an install, upgrade or uninstall over SSH runs (`409`, kind `capacity`) |
| `nameMissing`, `urlMissing`, `textMissing` | A name, a new source's URL or a new paste's text is empty |
| `nameTaken` | A new slot's name, or the one a slot is renamed to, is another slot's or, as of the daemon's last read of UniFi, another UniFi network's, or a rule list's, or a single rule source's, is another list's, in any casing (`422`) |
| `ruleMissing` | A new group that could hold no server: no condition set, or box is ticked with nothing ticked. A new split route with no rule |
| `notRemote` | A refresh or a URL read of a pasted source |
| `originFixed` | A source changed between a URL and pasted text, or a rule list between pasted text and a rule source, or to another source, kind of pick or bucket |
| `retentionRange` | Retention outside 1 to 365 days |
| `keyRefused`, `notAnswering` | UniFi refused the API key sent, or didn't answer its try (`422`) |
| `noUsableServers`, `unreadableText` | Pasted text with no server the gateway can use, or none it can read |
| `badPattern` | A name pattern Go can't compile. `detail` is Go's parse error cut to its cause in its fewest words: `missing closing ]`, `invalid repeat`, `lookahead not supported` |

| Kind | Status | The page treats it as |
|---|---|---|
| `validation` | `400`, `404`, `415`, `422`, `428` | The daemon's own refusal |
| `staleRevision` | `412` | A conflict |
| `unsupported` | `422` | The daemon's own refusal |
| `capacity` | `409` | The daemon's own refusal |
| `referenced` | `409` | The daemon's own refusal |
| `conflict` | `409` | The daemon's own refusal |
| `csrf` | `403` | Resent at once with a fresh token; a second ends the write |
| `unavailable` | `503` | Unknown: the write may have landed |
| `retryable` | `503` | Unknown: the write may have landed |

The JSON `kind` is how the page tells the daemon from a proxy. The daemon's own refusal ends that write, and the page says its reason in the page's words, under the field it names or as a toast. Any other 4xx, with no such body, came from something in front of the daemon and that attempt never reached it: the write ends at once with its status, a `429` with Retry, unless an earlier attempt may have landed, when it ends with no answer and settles on a fresh read. A 5xx, a lost connection and a 2xx whose body doesn't parse may have landed, so the write is sent again under its key at the next step of the schedule.

Never put a URL with a token, a credential, raw provider JSON, a private key, command output or an SQL error in `message`: the page shows it.

### Saving a source

A refresh moves no `revision`, so a source's `PUT` is refused only by another owner's write. A refresh that sends `userAgent` is one: the daemon stores the agent on the source and fetches with it in one command, under the refresh's key and with no precondition. The agent is checked as a save checks it, one line of at most 200 characters, or `422`, and empty is `Happ/3.0.0`. Another agent than the stored one moves the source's `revision`, so an editor opened before it is refused with `412`, and a fetch already running with the old agent is dropped. The stored agent moves nothing. Any other field is `400`. A `422` for pasted text with no usable servers carries `diagnostics`.

### Exits and switches

An Exit is one server, one group, one source, `all`, `direct`, `block`, or (on a slot) a `split` route (`{ kind: "split", split }`). Nesting a split route inside another split route is `422 malformed`. A source as an Exit is a group of every present server it lists, and `all`, All servers, a group of every present server any source lists. `builtIns` in `api/state` gives All servers as a group is given: `resolved`, `firstChoice`, `order`, `preferred` and `moves7d`. `direct` sends the slot's new connections to the WAN and `block` drops them, with the tunnel up, no change in UniFi and no restart of the core. Their status is `direct` and `block`, `downReason` is null, and `runtime.applied.kind` says so once the core has it. Moving a slot onto, off or between them is an Exit change: open connections close, and the switch reads `exitChanged`, to or from `direct` or `block`. A slot back from them with no server ready yet selects `down` with `noExit` until one is. An Exit naming a group that resolves to nothing, or a source with no present server, is `422`.

A slot's `status` is `serving`, `checking`, `failed`, `direct` or `block`. A slot on a server, group or source that no ready server serves yet, a new one or one back from Direct or Block, the write's own answer included, is `checking` while one of its servers has no check result yet, or one is ready and the election hasn't taken it. It is `failed` with `noUsableServer` once every one has a result and none is ready, and `failed` with the pool's own reason (`serverMissing`, `serverRefused`, `noUsableServer`) when it has no server it can use. A `checking` or `failed` slot names no `server`, and `checking` has a null `downReason`, so a slot's `downReason` is never `unselected` or `noExit`; those stay in a selection.

A `SwitchEvent` names its `owner`: a slot whose default route moved on its own, a rule (`{ kind: "rule", slot, rule }`) that did, or a group, a source or All servers (`{ kind: "builtin", builtin: "all" }`) with every slot that has a route on it in `slots`, once for the whole move. A slot joining a group that other slots use moves under that group with `slots` naming it alone.

`unifi.client` is the slot's VPN Client as UniFi last showed it: `present`, `disabled` by the owner in UniFi, `deleted` from UniFi after it was bound, or `none` yet. Nothing here writes to UniFi's routes.

`unifiTrouble` in `api/state` is what keeps UniFi from making or changing any VPN Client: `noKey` when the daemon has no API key, `keyRefused` when UniFi refused it on the last pass it answered, `notAnswering` when UniFi's Network Application didn't answer two passes in a row, and null once a pass worked. The first pass UniFi doesn't answer changes nothing here, so what was shown before stays through it. A refused key stays `keyRefused`, and after the daemon's start it stays null. The daemon runs that pass again 5 s later, or sooner when a slot changes what it needs of UniFi or a key is saved. Slots keep serving through each. `unifi.acceptedAt` is when UniFi last answered the key, kept in memory: null from the daemon's start until a pass UniFi answers, which runs a minute after the last.

### Rules and rule lists

A split route (`SplitRouteView`) is a named, reusable routing policy that holds ordered `rules` before a `default` leaf Exit, first match first: each rule sends what a rule list matches to an Exit of its own. Any number of slots may point their Exit at the same split route (`{ kind: "split", split }`), and `SlotView.rules` projects the live per-slot route state (`SlotRuleView`) for each rule, while the slot's top-level status reflects its `default` Exit. Each rule is a route with its own selection, failover, `pending` and flows, as the default is. A rule's `id` is the client's or, left out, the daemon's, and outlives its edits and moves. A rule whose servers are all down while another route of its slot is up has its traffic dropped, and the slot's gate stays open; with every route down the gate closes, as a slot with no rules does. `applied` is what the core's readback shows the rule on. `listPending` says the core still holds the list as it was before its last change.

A rule added, removed, reordered or given another list ends open connections on every slot using that split route once the core reads back as saved, and so does an owner's edit that changes what a list matches: pasted text, a bundle list's tags, or a source's new URL. Renaming a split route ends no connections. An Exit's change ends them as any does. A rule source's refresh ends none. `usedBy` on a group, source or rule list carries `{ kind: "slot", slot }` for direct slot uses and `{ kind: "split", split, rule }` (`rule: null` for `default`) for split route uses; `usedBy` on a split route carries `{ kind: "slot", slot }` for each slot pointing at it and `{ kind: "slotRevert", slot }` for each whose timed switch returns to it.

A rule list is pasted text, or a list picked of a rule source, and can't change between them. `RuleListView` is `{ id, revision, name, origin, domainCount, ipCount, skipped, state, usedBy }`. Its `origin` is `{ kind: "manual" }` or `{ kind: "from", sourceId, pick }`, with `pick` `{ kind: "whole" }` of a single source, `{ kind: "tags", tags }` of a bundle, or `{ kind: "bucket", bucket }` of a routing profile. `state` is `null` for pasted text, and otherwise `{ updatedAt, addedAt, failureCode, missingTags, removedUpstream }`: when its entries last changed; when a profile added it after the source was made, `null` otherwise and once a rule matches it, which the page shows as new for a week; why a bundle's last read kept what it held, with the tags it lacked, `[]` for none; and that its profile no longer holds its bucket while a rule matches it. Entries may be plain domains/IPv4 CIDRs, Xray `domain:`/`full:`, Clash/Mihomo YAML (`payload:`, `- '…'`, `+.x`) or its compiled `.mrs`, Surge/Shadowrocket (`DOMAIN-SUFFIX,`, `DOMAIN,`, `HOST-SUFFIX,`, `HOST,`, `IP-CIDR,`), AdGuard (`||domain^`), hosts (`0.0.0.0`/`127.0.0.1`), or sing-box JSON `rule-set` or its compiled `.srs`. A file the gateway can't read is refused (`unsupportedFormat`). Pasted text is refused at its first invalid entry; a fetched list skips unsupported lines and counts them in `skipped`. Every list's entries together stay within 500,000 and 32 MiB (`budgetExceeded`).

`RuleListInput` is `{ name, origin }`, `origin` `{ kind: "manual", text }`, a null `text` keeping the stored one, or `{ kind: "from", sourceId, pick }`. A create picks tags of a bundle source, `{ kind: "tags", tags }`, 1 to 64 tags, each stored in lower case, sorted and once each, and the list is their union. A replace sends the list's source and its kind of pick again, and a profile's bucket: they never change (`originFixed`). New tags, or a new list of a bundle, read the bundle for the body, for every list of it at once, before the write is saved; a tag it lacks is `422 missingTag`, and the other lists take the read too. A refresh of the source that lands while the bundle is read makes the daemon read it again, once at most; one that outruns that read too is `503 notSaved`, which stored nothing. A single source's list is named as its source is: renaming either renames the other, and the source's revision moves.

`DELETE api/rule-lists/{id}` deletes a list no rule matches. A routing profile's list goes only as its bucket does (`profileManaged`). A single source's list, and a bundle's last, take their source and its URL with them, so their delete names the source's revision too, `?sourceRevision=`: without it the delete is `428 sourceRevisionMissing`, and a stale one `412 stale` with the source's revision.

### Rule sources

A rule source (`RuleSourceView`) is one URL the gateway fetches on a schedule for every list made of it: `{ id, revision, name, address, hasHidden, holds, refreshEverySeconds, paused, dueAt, fetch, usedBy }`. `holds` is `{ kind: "single" }` for one list, `{ kind: "bundle", bundleKind: "geosite" | "geoip" }` for Xray's `geosite.dat` or `geoip.dat` of tagged lists, up to 32 MiB, or `{ kind: "profile", profileName, order, defaultExit }` for a routing profile, as it last said. `fetch` is `{ outcome, checkedAt, updatedAt, failures, failureCode, retryAfter, missingTags }`, `outcome` one of `never`, `ok`, `unchanged`, `partial` (some lists of a bundle took the read and some didn't) and `failed`, and `missingTags` the qualified tags a profile's bundles lacked (`geosite:twitch-ads`), `[]` for none. `usedBy` is every rule of its lists. `refreshEverySeconds` is 15 minutes to 7 days, and 0 is 6 hours.

A URL is `https`, with no user info, and one URL is one source however it is written: the scheme and host compare in lower case, an IP literal as it is canonically written, port 443 as none, an empty path as `/`, and a fragment not at all, while the path and query compare byte for byte. The URL can hold a token, so no view holds it. `address` is its host, port and path, with no scheme and no query, and `hasHidden` says it held more. A source on a host a VPN subscription is fetched from shows its host alone, `hasHidden` `true`, whichever was saved first, since such a provider writes its token in the path. The answer to `PUT api/rule-sources` and `PUT api/rule-sources/{id}` is kept as its key's receipt, so its `source.address` is the host alone, `hasHidden` `true` when the URL has a path or a query: a subscription added later on that host can't hide what a replay gives back. The view in `GET api/state` shows the path. `GET api/rule-sources/{id}/url` gives the whole URL back to its editor.

`RuleSourceInput` is `{ name, url, refreshEverySeconds, paused, initial }`. `initial` says what the URL holds: `{ kind: "single" }` makes its one list, named as the source; `{ kind: "bundle", listName, tags }` its first list; and `{ kind: "profile" }` a list of each bucket the profile holds, named `<name> · Proxy sites`, the next free name taking ` (2)`. The URL is read first, for the body, and a read that fails or holds another shape is refused (`fetchFailed`, `unsupportedFormat`, `noUsableEntries`, `tooLarge`, `tooManyEntries`, `missingTag`, `formatChanged`, `budgetExceeded`, …). A URL another source reads is `409 duplicateUrl`, `existingSourceId` and `existingName` naming it, and two makes of one URL at once make one source. The page waits 60 s for the answer.

`RuleSourceUpdate` is `{ name, url, refreshEverySeconds, paused }`, a null `url` keeping the stored one. A new URL is read first for the body, for every list as it is, and refused unless each takes it: none newly keeps what it held. A paused source is read only when pressed, by `POST api/rule-sources/{id}/refresh`, and a read under way when it was paused is dropped. A profile's lists the profile named follow its new name, numbered afresh against every other list's (`New · Block sites`, or `New · Block sites (2)` when that is taken), while a list the owner renamed keeps its name.

`POST api/rule-sources/inspect` reads what a URL holds and stores nothing. `{ url }` of a URL a source reads answers `{ kind: "existing", existingSourceId, name, holds }` without reading it. Otherwise it reads it, and so does `{ sourceId }` for a stored source, whose URL never comes back this way, and answers `{ kind: "inspection", existingSourceId?, format, … }`: `{ format: "single", entries: { domains, ips, skipped } }` for one list, `{ format: "geosite" | "geoip", tags: [{ name, domains, ips, skipped }] }` for a bundle, its tags in order of name, or `{ format: "profile", profile }` for a routing profile. The page waits 60 s for it.

A single source's list takes each read whole. A source whose URL holds another shape than it did keeps what it held, `format_changed`, until the URL holds that shape again. A bundle's read is one download for all its lists: each takes its tags or keeps all it held, its `state` naming why and the tags it lacked, while the rest move on, and the source then reads `partial`, or `failed` when none took. A source keeps the validators of a read every list took whole, and a partial read, new tags, a new URL, or a list with nothing yet read sends none, so its next read is of the body. A frame of a bundle cut short or written wrong fails the whole read.

### Routing profiles

A URL can hold a Happ or INCY routing profile: a JSON object of up to six buckets, `BlockSites`, `BlockIp`, `ProxySites`, `ProxyIp`, `DirectSites` and `DirectIp`, each a list of Xray entries, beside the URLs of the `geosite.dat` and `geoip.dat` its `geosite:` and `geoip:` entries name tags of, and the order the buckets match in. A bucket's action is its field's (`block`, `proxy`, `direct`) and its kind is `domains` for `…Sites` and `ips` for `…Ip`. A bucket that is `null`, left out, or `[]` is none; one of any other type fails the profile (`malformed`). Only the buckets and that order are applied; every other field, such as `DnsHosts` or `FakeDNS`, is ignored and named. A `happ://` or `incy://` deeplink embeds a profile whose bundle URLs are pinned, so it is refused wherever a URL or pasted entries belong (`deeplinkNotSupported`).

An inspection of a profile's URL answers `profile: { name, defaultExit, order, routeOrder, domainStrategy, fingerprint, ignored, buckets }`. `defaultExit` is where what no bucket matches goes, `proxy` when the profile's `GlobalProxy` is on and `direct` otherwise. `buckets` holds each bucket it holds, in the order they match, every `Sites` bucket by the route order before every `Ip` one, each as `{ bucket, action, kind, domains, ips, skipped, missing }`: `missing` names the tags of it its bundles lack (`geosite:twitch-ads`). The profile's bundle URLs never come back.

A profile is read whole each time, the profile and each bundle it names once, never on a validator, since a bundle's URL may hold other lists while the profile is unchanged. A read that fails, for a tag its bundles lack, a bucket whose entries give none, a bucket written wrong, or anything else, keeps every list as it was and says why on the source, `missingTags` naming each tag. Otherwise each bucket moves its list. A new bucket adds a list, new until a rule matches it. A bucket gone takes its list away, unless a rule matches it: then the list keeps what it held, `removedUpstream`, and no new rule may match it (`bucketRemoved`), though a split route's edit that keeps a rule on it may, until the bucket is back, on the same list, or the last rule on the list goes, and the list with it. A profile with no list left keeps its schedule, for buckets yet to come.

### Preferring a server

A route on a group, a source or All servers can be put on one server of it by hand without giving up failover. `POST api/groups/{id}/preferred/{server}` (or `sources`, or `built-ins/all`) tests the server as `api/servers/{id}/probe` does, outside the daemon's commands, and answers that Test's `ProbeResult` under the request's key, so a resend gets the first answer. A Test that `failed` or that answered `unknown` moves nothing. A Test that `succeeded` moves every slot whose Exit is that group or source onto the server, in one switch whose `reason` is `preferred`, and a closed one reopens on it at once, inside its back-off and on a server whose record still stands recovering, since the Test is the evidence. Open connections close, as for an Exit change. The view published at the answer's revision has the move staged, every slot on the server, moving there or landed. A later press, a failover or a failed landing can change that after it. If the daemon can't save the move once the Test passed, it stops. The press answers `503 notSaved` if that goes out before the daemon closes the connection, and otherwise its caller hears nothing. Either way the page sends it again under the key, as a write that may have landed. Its answer was stored with the pick, so the key holds that answer though its caller heard none, and a resend under the key gets it once the daemon is back and has staged the move. A slot that joined the owner while the Test ran moves with it. A pass is still refused: a group or source that is gone (`404`), one no slot follows (`422 ownerIdle`), a server it doesn't use (`422 notMember`) or that left its source (`422 serverGone`), a server whose revision changed or whose core restarted during the Test (`422 serverChanged`), and one that failed since the Test began (`422 failedSince`). The owner's last word stands: a press whose Test began before the Test of the last press on the same group or source to land began, or before the last Clear that cleared its preference landed, moves nothing and is `412 stale`, at a revision that shows what the later word left. So presses count in the order they were pressed, whichever lands first. A Clear that cleared nothing is no word, and a slot that moves to another group or source takes no word with it. A server the core can't run is `404 notTestable` before any Test.

The press's body is `{ "seconds": n }`, how long the move pins the server: 3600, 14400 or 86400, one, four or 24 hours from when the press lands. There is no pin for always. The body is checked before any Test: one that is missing, `null`, holds any other key or a key spelled otherwise, or a `seconds` that isn't a whole number, such as `3600.0` or `"3600"`, is `400 malformed`, and a whole number of any other length is `422 malformed`. A resend under the key with another length is `422 keyReused`. The pin is firm: while it holds, no comparison round or lower ping moves the slots off the server, however much faster a rival is, and the server is first of its class in `order`. Failure, broken UDP and severe slowness still move them off it at once, and that move ends the pin. At `endsAt` it ends whole, and the owner goes back to choosing by comparison, with no streak the rounds it held could have counted. A press on a server whose UDP stands broken moves the slots as an Exit change onto it does, and the broken UDP's confirmation begins with the move, or once the WAN is proven when it isn't yet, so a rival whose UDP works takes them on with `udpMove`. A press on the server in use moves nothing and pins it, already first or not, and a press on another, first in `order` or the only one too, moves the slots and pins it. A second press on the pinned server restarts the pin from that press for its own length, shorter or longer, so `endsAt` moves and a Clear naming the old one changes nothing. A press on another server replaces the pin.

`preferred` on a `GroupView` and a `SourceView` is `{ server, endsAt }` while a preference holds and a slot whose Exit is that group or source is given, in the same view, as applied on that server, at any revision of it, else null. A slot is given as applied on a server while its `status` is `serving`, its `pending` is false, and its `appliedServer` is its `server`: what its box draws as the server it is on. So the owner's `preferred` and its boxes never disagree. It is null at the press's own revision, where the move is staged, while every slot still lands, its gate closed or open, on a read that says nothing of what the core applied, and once no slot of the owner is on that server, as when the only slot on it changes its Exit. Any move off that server ends it: a failover reads `failureMove`, a lower ping `improvementMove`, never `preferred`. A new revision of the same server keeps it, and the view names it once a slot reports the new revision. It also ends at `endsAt`, within 2 s, and when a slot's Exit changes away from the owner, and a daemon restart keeps it with its deadline. A pin stored before pins had a length has none, so it ends at the first load and the owner goes back to choosing by comparison. `DELETE api/groups/{id}/preferred/{server}?endsAt=...` clears it only while it names that server with that `endsAt`; otherwise it changes nothing. Either way it answers `{}` at a new revision, which brings the page what stands, and it never moves a slot. The page's own press is how it knows a Test is out: the view says nothing of one.

### Updates

`GET api/update` is all there is to know of them, and both POSTs answer with the same `UpdateView`:

```ts
{
  version: "v0.1.0",            // what runs, or "dev-…"
  releases: true,               // false on a development build: the rest is null, with no check and no update
  guide: "https://…",           // docs/operate.md of the release that runs, which says how to recover over SSH
  check: { at, failure },       // the last check that ended. failure is null, unreachable, clockWrong, filesUnavailable (404) or malformed
  offered: { version, restartsCore, notes } | null,   // a newer release, and its page
  running: { attempt, version } | null,               // the update that runs, or is being launched, is queued or is being stopped
  last: { attempt, version, at, outcome, reason, message } | null,   // the last that ended, pressed at `at`. null while one runs
}
```

**The check.** `{ "auto": true }` is the page's own, sent when its app shell loads, on whichever tab. The daemon fetches only if `checkForUpdates` is on and no check started in the last 24 hours, or none since an update that ended `offerChanged`, and else answers what it knows. `{ "auto": false }` is a press and always fetches. Overlapping checks are one fetch. Its start is stored before it, so a restart in the middle counts, and a failure keeps what was offered. A check answers in 15 s at most, and a check that finds nothing is `200` with its `failure`.

A check is one `GET <releases>/latest/download/sidegate.json` over HTTPS to the address the build was linked with, at most 5 redirects and 64 KiB, with `User-Agent: sidegated` and no other header of its own. It tells GitHub the gateway's WAN address, that sidegate runs behind it, and when the page was opened or the check pressed. It names neither the version that runs nor anything that identifies the gateway. An update also tells it which release is downloaded and when. A page that is never opened sends nothing, and with `checkForUpdates` off neither does one that is opened.

**The update.** `POST api/update` names what its confirm said, the offered `version` and `restartsCore`, or it is refused with `offerChanged`. The daemon makes the attempt's id and stores it before it starts the job. One update runs at a time: a press while one runs, of whatever version, is answered with it in `running`, and a press after it ended is a new attempt. The page sends a press once, never again by itself but where its token was refused, which reached nothing, and reads `api/update` for what became of it, through the daemon's restart, where reads fail for a few seconds. A `503` or a lost answer may have started it. A job systemd didn't start is a `202` whose `last` is `failed`, `noStart`.

| `outcome` | What it left |
|---|---|
| `landed` | The new release, which the session's `release` and `version` then name |
| `landedWithError` | The new release, and a later step, such as removing the old one, failed |
| `refused`, `failed` | The old release, untouched. Only `failed` has a `reason` |
| `rolledBack` | The old release, put back, and it answers |
| `putBackFailed` | Neither for sure: recovery needed over SSH, as `guide` says. A recovery over SSH isn't an attempt, so this stays the last one until the next |

| `reason` | Cause |
|---|---|
| `noStart`, `stopped` | The job never ran, or ended before it said how |
| `interrupted` | It was cut in its switch, and that is still to be put back, or the old release put back is still to say it answers |
| `moved` | Another release is current than the one the press updated from |
| `offerChanged` | Another release is the latest now. It isn't offered until the next check, which the next load makes, within the day too |
| `notNewer`, `planChanged` | The release isn't above the one that runs, or the core's restart isn't as confirmed |
| `noRoom` | `/data` has less than three times the bundle's size and 64 MiB free |
| `downloadFailed` | The manifest or the bundle couldn't be had |
| `checksum` | The bundle's size or SHA-256 isn't the manifest's |
| `wrongRelease` | The bundle's own `sidegated` says another version or releases address |

`message` is a sentence for the log, as an error's is.

The whole answer is one moment's: a read while an update is launched or ends, over SSH too, never joins one's `last` to another's state, and an update that was launched is in `running` until it ends. `interrupted` isn't an update's last word: the same attempt reads how it ended once the recovery, or the old release's daemon, has said.

### UniFi's key

`PUT api/unifi/key` replaces the Network API key with `{ "key": "..." }`, one line, spaces around it dropped. The daemon tries the key on UniFi with one read before storing it, so a key UniFi refuses is `422 keyRefused` and one whose try UniFi didn't answer is `422 notAnswering`, each at the current revision, and the stored key stays and keeps working. An accepted key is written root-only where `bootstrap.json` names it, or to `network-key` beside `state.db`, which `bootstrap.json` then names; it takes over at once, with no restart, and the answer's revision is a view with no `unifiTrouble`. No route returns the key or any part of it, and no log line, refusal or event carries it.

### Xray's version

`core.version` in `api/state` is the release's pinned Xray and `core.running` the one running, each as its binary says, such as `26.10.31`. Either is null while unknown, `running` while no core runs. They differ after an upgrade whose core restart didn't happen, until the next upgrade restarts it. The daemon reads each core run's version once, in the background, so a binary that doesn't answer holds nothing up and leaves its version null. No route restarts the core.

`unifi.trouble` on a slot is what the last pass that read UniFi couldn't do for its VPN Client: `nameTaken` when another network holds the slot's name, so its client keeps the old name or has none; `limitReached` when UniFi's limit left no room to create it; `refused` when UniFi refused the write; null otherwise. A client kept after its slot went is a row of `vpnClients.foreign` whose `trouble` is `routed` while Policy Table routes still point at it, or `refused` when UniFi refused its delete. A client UniFi deleted is `client: "deleted"`, never a trouble. Each problem's words and error go to the daemon's log.

### Health and the week

A server's `health` reads its record, which outlives restarts and refreshes: its last result and when (`current` while that is under 10 minutes old), the median and p95 of its pings and new connections to the ranking site whatever their age, and `pingAt` the newest of those samples (a heartbeat measures no ping, so this can be older than the last result). `score` is its ping plus jitter times `factor`, in ms, null with no ping to the ranking site. `factor` is one plus its expected incidents per day: 1.25 unknown, down toward about 1.02 as it is seen working, up with each incident, every part halving in a week. `incidents7d` counts its outages in the week. `seenDays` is its days seen working, by heartbeat while it serves or by passing a comparison, halving in a week like the rest: what pays `factor` down. `seenWorking7dMs` is how long its checks found it up in the last 7 days, not decayed: the time between two passes with no failure between them, at most 30 minutes a pass, so neither the time since it was added nor the time it was checked. It is null until the record has kept it for the whole week, or since the server was first seen, which a record written before the field was kept does from its next result. `lastFailureAt` is when its newest failure began, an outage's start or a slowness move off it, whatever its age, and `firstSeenAt` when the daemon first saw the server, by a refresh that listed it or its first result. A group's and a source's `moves7d` counts its forced moves (failure, slowness, UDP) once per move, and `firstChoice` is rank 1 of its `order`. A group's `order` is its members, and a source's its present servers, by class (passed or never probed, then recovering, then failed), each by score, and those it left in the last 5 minutes last. A `preferred` server is first of its class while its pin holds. An analytics bucket's `servedSeconds` is how long slots used the server in it, each from its own readback of the move onto it, and `incidents` the failure and slowness moves off it. Its `probeAttempts` and `probeSuccesses` count the heartbeats of the server while a slot served it, one a minute and one every 10 s under suspicion, and `wanExcluded` and `unknown` those that could judge nothing. Its pings come from the full probes: checks, rounds and Tests.

### Timed switches

An edit of a slot sends exactly one of these, and anything else, a client's `at`, a return Exit, an unknown key or a field of another arm included, is `400 malformed`:

| Body | What it does |
|---|---|
| `{ "kind": "rename", "name": "…" }` | Renames the slot. Its Exit and any timed switch stay as they are |
| `{ "kind": "setExit", "exit": Exit, "duration": "always" }` | Puts the slot on `exit` for good, ending any timed switch |
| `{ "kind": "setExit", "exit": Exit, "duration": { "seconds": 3600 \| 14400 \| 86400 } }` | Puts the slot on `exit` for 1, 4 or 24 hours, then back. Another number of seconds is `422 malformed` |
| `{ "kind": "keep" }` | Makes the Exit a timed switch put the slot on its own for good |
| `{ "kind": "revertNow" }` | Ends a timed switch now, back on the Exit it would return to |

`revert` on a `SlotView` is `{ exit, at }` while a timed switch holds, `at` in RFC 3339 UTC, and null otherwise. The daemon sets `at` from its own clock when the edit lands. A timed switch returns to the Exit the slot is on for good: a second timed switch on top of one returns where the first would have, at the second's time. Picking that Exit, for any duration, goes back at once. Picking the Exit the slot is on, timed, starts the hold again toward the same return. No switch is timed to return where it already is. A rename, a keep, and a hold started again keep the slot's flows open and its owner's memory. Revert now, like the return at `at`, puts the slot back on its Exit for good, so the slot's route follows that Exit's owner, and a move to another server ends its open connections as any switch does. A return to the server the slot is on moves nothing. Keep and revert now of a slot with no timed switch change nothing and keep its `version`. A create (`If-None-Match: *`) makes a slot with no timed switch.

At `at` the daemon returns the slot as revert now would, in a commit of its own, also when it was down then: it returns before its first view. The slot's `version` moves, so an editor holding the one before gets `412`, and a `slot` event follows. A return needs no check of its Exit: one whose server left the feed, or whose group or source has no server now, closes the slot as that Exit would. A deleted slot never returns, and one made again at its ID has no timed switch. A resend under a key replays the first answer, its `at` included.

### What a slot uses

One rule covers groups, sources, rule sources and rule lists, and the Exit a timed switch returns to counts as one a route uses. A `DELETE` of a group a route uses is `409 referenced`, and so is a `DELETE` of a rule list a rule matches, of a rule source one of whose lists a rule matches, and of a source when a route's Exit is the source, one of its servers, a group the delete would remove, or All servers when the delete would take the last server it would use. The message names the slots, each rule's with its list, and the refusal's `usedBy` lists them, `{ "kind": "slotRevert", "slot": "…" }` for a timed switch's return included. `usedBy` on each lists the routes before the delete is asked, as a `UsageRef`, `{ "kind": "slot", "slot": "…" }` for a slot's leaf Exit, `{ "kind": "slotRevert", "slot": "…" }` for the Exit a slot's timed switch returns to, or `{ "kind": "split", "split": "…", "rule": "…" }` for a split route's rule, with a null `rule` for its default: on a group, the routes whose Exit is the group; on a rule list, its rules; on a source, every route its delete would be refused for, so the page draws each as a row to repoint. A source's `resolved` is its present servers the core hasn't refused. A source's `removes` names the groups its delete would remove with it. Deleting a source leaves its servers as tombstones that keep their `label`, `name`, `country`, `protocol` and `transport`, so history still names them, and nothing they were reached by. The 2xx says the delete landed. What it removed leaves state.db's free space then, or, when a page read in progress or a full disk holds that up, within a minute of it clearing. A tombstone leaves `api/servers` once it was deleted longer ago than `analyticsRetentionDays`, with no result since, no sample analytics can still show, and nothing else still names it. It rewrites the groups that name it and removes one whose sources condition named only it, because an unset condition means any source, and one that is `"box": "ticked"` alone and loses all its ticks. A `PUT` of a group naming a source that is gone drops that source, and a rule left with none is `422`, so the owner chooses. An Exit naming a missing group or a tombstoned server is `422`.

## Events

`api/events` is a stream of `id:` and `data:` frames, where the data is a `ChangeEvent`. A quiet gateway sends nothing. `kind` says which reads went stale: `slot`, `switch`, `source`, `group`, `ruleList` (a rule source or a rule list, a fetch's outcome too), `splitRoute`, `builtIn`, `catalogue`, `settings` or `analytics`. An unknown kind, or `resync: true`, makes the page fetch everything again.

The page runs its own retry: every failure closes the stream, and a new one opens after a wait that doubles up to 30 s. After any failure it fetches everything again when the next connection opens, so it doesn't rely on `Last-Event-ID`.
