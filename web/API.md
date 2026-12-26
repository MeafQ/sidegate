# The page's API contract

This is what the web page needs from the daemon. `internal/daemon/web.go` serves it. The page parses every answer against `src/lib/schema.ts`, which holds the JSON shapes. `tests/e2e/fake-daemon.mjs` enforces the rules below in the end-to-end checks, `tests/e2e/contract.test.mjs` holds the Go handler and the fake to the same answers, and `src/lib/write.ts` is what the page does with each answer.

All paths are under the page's base path, for example `/sidegate/`. For keyed writes a response means durable acceptance. Changes in applied readiness follow through `api/events`.

## Routes

| Method and path | Request | 2xx answer |
|---|---|---|
| `GET api/session` | | `Session`: the user, the CSRF token, the daemon's `version`, a tag such as `v0.1.0` or `dev-…` from a checkout, and `release`, the name of the release under `releases/` it runs from, `null` outside one |
| `GET api/state` | | `View`: slots, sources, groups, routes, lists and their revisions, the built-in Exits, and `host`, the gateway itself (see "Gateway services") |
| `GET api/servers?limit=&cursor=&source=&country=` | `limit` defaults to and is capped at 200; `source` and `country` narrow it | `ServerPage`: servers in ID order, tombstones included, and `next`, the cursor of the page after, empty on the last page. A cursor is opaque and reads on in the catalogue its page came from: once the catalogue's servers change (a refresh or paste, a delete, deleted servers collected, a restart) it is `409 catalogueChanged`, and the list is read again from the first page with nothing kept of the pages before. Health, UDP checks and what the core refused change between pages without it. `400 badQuery` for a cursor the daemon never gave |
| `GET api/analytics?from=&to=&bucket=&source=&lineage=` | `bucket` as `300s`; the last two repeat | `AnalyticsReport`, one bucket per server and step. `400 badQuery` for a read past 32768 of the daemon's buckets (a server's step holds one per probe purpose and target): name fewer servers, or ask a shorter range or a wider bucket |
| `GET api/analytics/sources?from=&to=&bucket=` | `bucket` as `300s` | `SourceReport`: per source and step, its servers' `forcedSwitchAways` and `servedSeconds` summed as `api/analytics` counts them, from no measurement, so its size is sources by steps. `400 badQuery` for a read past 32768 of them: ask a shorter range or a wider bucket. The source list and each source's heading draw their week from this one read |
| `GET api/switches` | | `SwitchEvent[]` |
| `GET api/replaced` | | `ReplacedEvent[]`, newest first: servers a refresh kept across a changed connection on a credential or name match. Moves no slot |
| `GET api/settings` | | `SettingsView` |
| `GET api/unifi/clients` | | `UniFiClientsView` |
| `PUT api/settings` | `Settings`, `{ analyticsRetentionDays }`, with `If-Match` of the settings `revision`. It keeps both update preferences | `SettingsView` |
| `PUT api/settings/updates` | `UpdatePreferences`, `{ checkForUpdates, releaseCandidates }`, both required, with `If-Match` of the settings `revision`. It keeps retention. See "Settings" | `SettingsView` |
| `GET api/activity/recording` | Owner reads carry `X-Sidegate-Record` | `RecordingView`, see “Traffic recorder” |
| `POST api/activity/recording/start` | `{}` or `{ "slot": SlotID }`, CSRF and recording token | `RecordingView` after arming and sampling |
| `POST api/activity/recording/stop` | `{ "generation": string }`, CSRF and recording token | Frozen `RecordingView` |
| `POST api/activity/recording/clear` | `{ "generation": string }`, CSRF and recording token | Fresh `RecordingView` while recording, otherwise idle |
| `POST api/activity/recording/end` | no body, CSRF and recording token | Idle `RecordingView` |
| `GET api/resources` | | `ResourcesView`, see "Resources" |
| `GET api/update` | | `UpdateView`, see "Updates" |
| `POST api/update/check` | `{ auto }`, CSRF only | `UpdateView`, once the check ended. `422 noReleases` to a check that isn't automatic on a development build |
| `POST api/update` | `{ version, restartsCore }`, CSRF only, sent once | `202` `UpdateView` |
| `PUT api/unifi/key` | `{ key }`, no precondition | `{}`. `422 keyRefused` or `422 notAnswering`, see "UniFi's key" |
| `DELETE api/unifi/key` | no body, no precondition | `{}`, with no key stored too. See "UniFi's key" |
| `PUT api/slots/{id}` | A create (`If-None-Match: *`) sends `SlotInput`, `{ name, exit, ingress }`. Every slot accepts a leaf Exit or a route. An edit (`If-Match`) sends one `SlotEdit`, see "Timed switches". See "Routes" | `SlotView` |
| `DELETE api/slots/{id}` | no body, optional `If-Match` | With a key, checks live UniFi routes before removing a VPN Client slot. `409 routed` includes disabled references. Without a key, deletes locally. |
| `POST api/unifi/refresh` | no body, CSRF only | `{}` after a new pass publishes. `409 noKey`, `422 keyRefused` or `503 notAnswering` on failure. |
| `POST api/slots/{id}/close-flows` | `{}` or `{ "clientIP": "192.168.1.23" }`, CSRF only, sent once | `CloseFlowsView`, see “Close live flows” |
| `POST api/slots/{id}/client/enable` | no body | `202`. `422` unless `unifi.client` is `disabled` |
| `POST api/slots/{id}/client/recreate` | no body | `202`. `422` unless `unifi.client` is `deleted` |
| `PUT api/slots/gateway` | `GatewayInput`, `{ enabled, exit?, scope? }`: `If-None-Match: *` to turn it on, sending `exit`, and `scope` or none; `If-Match` with its `version` while it is on. See "Gateway services" | `GatewayView` |
| `PATCH api/slots/gateway` | One `SlotEdit` with `If-Match`: `setExit`, `keep` or `revertNow`, never `rename` (`422 malformed`). See "Timed switches" | `GatewayView` |
| `POST api/host/restart-os` | no body, CSRF only | `202 {}` once `systemctl restart --no-block unifi-core.service` is started. `409 osTierOff` unless the exit is on and the gateway has `unifi-core.service`, `409 dropInMissing` unless unifi-core's drop-in is on disk and loaded by systemd |
| `PUT api/routes/{id}` | `RouteInput`, with a precondition. A default leaf Exit is required (never another route), and so is `rules`. A replace may send `[]`; a create (`If-None-Match: *`) needs at least one rule, else `422 ruleMissing`. Up to 1 MiB. See "Routes" | `RouteView` |
| `DELETE api/routes/{id}` | no body, `If-Match` optional, `If-None-Match` is `428 preconditionMissing` | any 2xx, and every slice no rule refers to any more with it. `409 referenced` naming the slots on it or returning to it |
| `PUT api/sources/{id}` | `SourceInput`, with a precondition | `SourceView` |
| `DELETE api/sources/{id}` | no body, `If-Match` optional, `If-None-Match` is `428 preconditionMissing` | any 2xx. `409 referenced` naming the routes, see below |
| `POST api/sources/{id}/refresh` | no body, or `{ userAgent }`, no precondition | `202`. `422` on a pasted source. See "Saving a source" |
| `PUT api/sources/{id}/announcement/seen` | `{ seen }`, no precondition | `SourceView`, storing the provider announcement text last marked read (`""` marks unread) without moving `source.revision`. `422 notRemote` on a pasted source |
| `GET api/sources/{id}/refreshes` | | `RefreshEvent[]`, newest first. `404` for a source that isn't there |
| `GET api/sources/{id}/url` | | `{ url }`, the source's URL with its token, for its editor. `404` for a pasted source |
| `GET api/sources/{id}/text` | | `{ text }`, a pasted source's servers as one document, for its editor. `404 sourceGone` for no source, `422 notManual` for one with a URL, `422 mixedFormats` for servers no one text can show. See "A pasted source's servers" |
| `GET api/sources/{id}/servers/{id}/text` | | `{ text }`, the text one server of a pasted source was read from. The second id is the server's lineage. `404 serverGone` for one it doesn't list, and refused as the source's text is for the source |
| `POST api/sources/{id}/servers` | `{ text }` with `If-Match`, up to 1 MiB | `SourceView`, with every server the text lists added, one the source lost to a paste back under its id. `422 alreadyListed` for one the source has |
| `PUT api/sources/{id}/servers/{id}` | `{ text }` with `If-Match`, up to 1 MiB | `SourceView`, with that server replaced by the text's one server, under its own id. `422 tooManyServers` for text of more, but for the proxies a Clash proxy dials through |
| `DELETE api/sources/{id}/servers/{id}` | no body, with `If-Match` | `SourceView`, with that server a tombstone. `409 referenced` naming the slots and rules whose Exit it is |
| `PUT api/groups/{id}` | `GroupInput`, `{ name, members, ticked }`, with `If-None-Match: *` to create or `If-Match` to replace. See "Filters" | `GroupView` |
| `DELETE api/groups/{id}` | no body, `If-Match` optional, `If-None-Match` is `428 preconditionMissing` | any 2xx. `409 referenced` naming the routes |
| `PUT api/lists` | `MatchSourceInput`, with `If-None-Match: *`: pasted text, or a feed's URL. The daemon makes the id. Up to 1 MiB | `MatchSourceView`. `409 duplicateUrl` naming the feed that reads the URL. See "Lists and feeds" |
| `PUT api/lists/{id}` | `MatchSourceInput`, with `If-Match` | `MatchSourceView` |
| `DELETE api/lists/{id}` | no body, `If-Match` optional, `If-None-Match` is `428 preconditionMissing` | any 2xx, its slices and a feed's URL with it. `409 referenced` naming every rule that refers to it |
| `POST api/lists/{id}/refresh` | no body | `202 {}`, paused or not. `404 listGone` for pasted text |
| `GET api/lists/{id}/text` | | `{ revision, text }`, a pasted list's text and the revision it is of. `404 listGone` for a feed |
| `GET api/lists/{id}/url` | | `{ revision, url }`, a feed's whole URL for its editor, never cached. `404 listGone` for pasted text |
| `GET api/lists/{id}/catalog` | | `CatalogView`, a bundle's tags. `404 listGone` for anything else |
| `POST api/lists/inspect` | `{ url }` or `{ sourceId }`, CSRF only | `ListInspection`. See "Lists and feeds" |
| `POST api/match` | `MatchInput`, CSRF only, up to 1 MiB | `MatchResponse`. `422 badDestination`, `ipv6Destination` or `privateDestination`. See "Match tests" |
| `POST api/groups/preview` | `{ members }`, CSRF only | `GroupPreview` |
| `POST api/servers/{id}/probe` | no body | `ProbeResult`. `404` for a server with no route |
| `GET api/events` | | server-sent events, see below |

The page reads slots, sources, routes and lists from `api/state`, so there is no `GET` of any of them. `bucket` must be a whole number of 5 minutes, or the read is refused with `400`. Each bucket starts at a multiple of `bucket` since 1970, whatever `from` is, and the first and last can hold less than a whole step. A probe of a server the core can't run, or that left its source, is a `404`. Any other server gets a probe route for the length of its test, and a test whose route doesn't come answers `unknown`, never `failed`.

`udp` in `api/servers` is what a server's DNS checks over UDP add up to. Routine checks run on serving servers. A group can also check up to two alternatives after a failure. It is `passed` after a check passed, and one or two failures since don't change it. It is `failed` after three failures in a row, until one passes. It is `unknown` before the first check, and when the newest check couldn't say anything, as when every server fails at once. A single `passed` result is not enough to take over. A replacement needs three consecutive recent passes. A slot moved off a `failed` server for this reason shows `udpMove`, and its open connections close as for a Failover.

Ids are the client's, random, and never derived from a name: a PUT to an unused id is a create. A source's `url` is `https` only: an `http` address is `422`, and a redirect to one fails the fetch with `redirect_refused`. It comes back only on its own route, never in a view, and `null` in a replace leaves the stored one as it is. A fetched source's `origin.host` is its URL's host alone, in lower case and an IPv6 literal bracketed, which carries no token, so its editor can show `https://<host>/•••`. Each fetched source sends a device ID of its own, made when it is created, for panels that limit devices. A source's `addedAt` is when it was created, kept across renames and restarts, and `null` for a source stored before the daemon kept it. `userAgent` is what the provider sees: empty means `Happ/3.0.0`, since some providers answer `404` to a name they don't know. A source whose name follows its provider's title or URL host, and finds that name taken, is numbered: `Aurora 2`.

Any other path is the page: a file of the build, or `index.html` for a deep link. A name under `assets/` holds its content's hash and is cached for good. One the build lacks is a plain `404`, as when a page left open over an upgrade asks for its old release's files. `index.html` has a Content-Security-Policy: scripts come from the build's own files alone, so nothing inline and no `eval` runs, and the page reaches no other host.

## Filters

A group's `members` are its rule: conditions, joined by AND. Each set condition is `{ not, values }`: is any of the values, or with `not` none of them. Is any of no values isn't set. Is none of no values is set and passes every server, which is what a group that excluded only a deleted source is left with. `include` and `exclude` are case-insensitive RE2 patterns over a server's label and every tag it was seen under. `box` is the condition on a server's tick: `"ticked"`, `"unticked"`, or `null`, unset. Any other value is `422`. A group's `ticked` lists the servers ticked in it by lineage. A tick is a fact about the server in that group and changes no member while `box` is `null`. A create and a replace are both `GroupInput`, `{ name, members, ticked }`: the name, the rule and every tick in one write, so they are stored together or not at all, and a replace moves the group's `revision` once whatever of the three it changes. Ticks have no write of their own, so a tick drawn beside an open rule edit is part of that edit's draft and saves with it. `ticked` is a list, `[]` for none, on a replace as on a create: one without it, or with `null`, is `400 malformed`. The daemon stores it sorted, and an entry named twice, empty or `null` is `422 malformed`. A server the write adds to `ticked` must be one the gateway knows and still has: one it doesn't know, or a tombstone, is `422 serverGone`. A replace may keep a tick the group already has of a server gone since, or drop it, and may drop any. A replace's `name` is a rename too, so a rename sends the rule and the ticks it read with it. A create that no server could ever pass is `422 ruleMissing` and stores nothing: one with no condition set, or with `"box": "ticked"` and nothing ticked, whatever else is set. A rule no server matches today is stored, and so is one whose conditions can't both hold, such as an include and an exclude that are the same pattern, or ticks the other conditions leave out. Only a create is held to the rule: a replace or a source's delete can still leave a group with no server. A source has no rule: every present server it lists is offered, and a `SourceInput` that sends `pick` is `400`. The step to state version 14 drops each source's stored rule, so a group's rule then matches a server that rule left out.

On a group, conditions that are all unset, `box` included, match nothing, so a hand-picked group is `"box": "ticked"` alone, and `resolved` is the present servers every set condition matches. A group preview returns `matched`, the present servers every set condition but `box` matches, and the page applies `box` from the ticks it shows. A group stored before ticks keeps its conditions and reads its hand lists as nothing: a group of picks alone matches nothing until its servers are ticked and its box condition set. Each place in a server's `seen` is a config's outbound: `position` counts the config's proxy roots from 1 in provider order, valid or not, and `configKey` names the config across refreshes. A position only shows where a server sits: no rule, name or country reads it.

### The feed

A source's `feed` is what its latest document listed, and is `null` until a document is read: a subscription's next refresh after the step to state version 13, and pasted text when it is pasted again. Its `configs` come in the document's order, each with its `place`, its item in the document's list from 1, its `name`, `servers`, the proxy roots that became a server, and `skipped`, its other outbounds by `index` in the config's outbound list from 1. A `key` names the config as `configKey` does in `seen`, and is `null` for a config with no server. A skipped outbound has a `reason`: `helper`, a utility such as freedom or blackhole with its `protocol`; `hop`, one another outbound dials through, so it is part of that server; `refused`, a proxy root the core can't run, with its `position` among the roots and the parser's `code` and `field`; or `placeholder`, a root at an unspecified address (`0.0.0.0` or `::`), which panels send to show a notice such as an expired subscription as a server's name, so it raises no diagnostic. So a config's roots are the indexes no helper or hop holds, in position order, and the page lays a config's outbounds out in feed order from `seen` and `skipped` alone. A config whose outbounds repeat a tag is refused whole: each of its roots is `refused` with `duplicate_tag` on `tag`. An item with no server the gateway can run, such as a config of only utility outbounds, still counts, so places can skip a number. A document that lists its configs in another order moves `place` and nothing else.

A server's `label` is its `name` and its `number`. `name` has the parts of its name the feed gives, each plain: `remarks`, its home config's remarks, and `tag`, its tag there. A part that is only flags is no part, so a server whose remarks and tag are each a flag has a null `name` and its flag only as its country. At least one of them is set, and a server with no home has only its most frequent `tag`. `name` is null when the feed names the server nowhere, and the label is "Server". `home` is the `configKey` of the config it is named from, which `seen` and the feed carry, or null. A server whose home has no remarks and calls it by no tag has a `home` and a null `name`. A share link, a Clash proxy, a sing-box outbound and a SIP008 server each give their one name as their config's remarks, and their place in `seen` has an empty `tag`. `number` is from 2, added to tell two servers of one name apart. `country.source` says where its country came from: `rule`, an owner's rule over its name, `tagFlag`, the one flag its tags carry, `configFlag`, the one flag its home's remarks carry, `labelCode`, the one upper-case ISO 3166 code its tags, or else its home's remarks, open with (`FR`, `FR-2`, `DE #1`, `DE - Frankfurt`, `NL Amsterdam`; `UK` is `GB`; `AI`, `TV`, `IO`, `FM`, `WS`, `CF`, `SS` and `TG` are roles and name no country, and a code that is an English word, as `IN` or `MY`, names none ahead of more words with only a space between), or `unknown`. The page draws a name from `name` and `number`, never by splitting `label`, and lists a source's servers under their `home` when one config is home to more than one of them.

The daemon answers only requests its nginx hook vouched for as an admin session. The hook sets `X-Sidegate-Auth` from UniFi's login subrequest, `X-Sidegate-Role` from UniFi's `X-UserRole`, and `X-Sidegate-Proof` to a random value only root can read, replacing whatever the browser sent in each. Without both the auth and proof headers the answer is a `401` with no `kind`; with a role other than `owner` or `admin` (including View-Only, member, custom roles, API keys, or peer tokens) the answer is a `403` with no `kind`. The page reads both as coming from in front of the daemon. So being allowed on the socket isn't enough, non-admin accounts are excluded, and a changed login contract closes the page.

When UniFi's login check answers `401`, nginx returns a bare `401` unless `Accept` includes `text/html`. HTML navigations get a `401` sign-in page with `Cache-Control: no-store`. It opens `/login` in a new tab and checks `api/session` on return. A successful check reloads the original URL. A 30-second refresh also retries it.

UniFi's login runs a CSRF check of its own in front of the daemon. A `PUT`, `POST` or `DELETE` must carry the session's UniFi token in `X-Csrf-Token`, or nginx answers `403` from the auth subrequest and the daemon never sees the request. nginx hands the token out in `X-Csrf-Token` on a 200, 201, 204, 206, 301, 302, 303, 304, 307 or 308 answer to a request that carried none, the codes nginx's `add_header` covers without `always`, so the page keeps the latest it has seen and sends it on every mutation, previews included. It sends none until it has seen one. The hook clears `X-Csrf-Token` before the daemon, which keeps its own check below, since UniFi's doesn't run on a console with it turned off.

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

A preview stores nothing, so `POST api/groups/preview` takes `X-Sidegate-Csrf` and no `Idempotency-Key`. Its answer is never remembered. An inspection stores nothing either, so `POST api/lists/inspect` is the same, and so is a match test, `POST api/match`. So do `POST api/update/check` and `POST api/update`: an update's result is read from `GET api/update` and not answered, so a lost answer needs no replay. So does `POST api/host/restart-os`: a restart's outcome is read from `host.osStatus`. So does `POST api/unifi/refresh`, which stores nothing. Manual closes (`POST api/slots/{id}/close-flows`) run once per request without a key. The four recorder actions also skip the key and require the recording token described below. None of these routes carries `Sidegate-Revision`.

`PUT api/sources/{id}`, `POST api/sources/{id}/servers`, `PUT api/sources/{id}/servers/{id}`, `PUT api/lists`, `PUT api/lists/{id}`, `PUT api/routes/{id}` and `POST api/match` accept up to 1 MiB, because pasted text and a route's rules are big, and the nginx hook passes a body that size. Every other mutation accepts 64 KiB.

## Revisions and preconditions

A revision is a non-negative integer. At one id it counts up by one, also across a delete and a create at that id, so an old `If-Match` can never pass on a new item. A slot names it `version`. Sources, groups, routes, lists and settings name it `revision`. The page reads it from the JSON of a 2xx, so a 2xx needs no `ETag`.

A versioned PUT carries exactly one of these:

| Header | Meaning | Refused with |
|---|---|---|
| `If-None-Match: *` | Create: nothing is stored at this id | `412` if something is |
| `If-Match: "<revision>"` | Replace: this revision is stored | `412` if another is, `404` if nothing is |
| neither, or both | | `428` with kind `validation` |

A `412` names the revision stored at the moment of the refusal, because a later read may find a third writer's revision instead. It does so in the body and in `ETag`:

```
HTTP/1.1 412 Precondition Failed
ETag: "6"
Content-Type: application/json

{ "kind": "staleRevision", "message": "Changed by another editor.", "revision": 6 }
```

The page takes the body's `revision` first, then `ETag`, weak or strong. With neither, it reads the item to name the revision in the conflict it shows.

A `404` on a replace means the item is gone. A form that opened as a create goes back to creating at the same id with the draft kept, so the id must be free again after a delete. An editor of an existing item shows the failure and keeps the draft.

### Settings

Settings always exist, so both their PUTs are always a replace, each with `If-Match` of the one settings `revision` that `SettingsView` names. `If-None-Match: *`, or an `If-Match` that isn't a revision, is `412` as another revision is, and neither header is `428`. Each write replaces only the fields it owns and keeps the rest as stored: `PUT api/settings` takes `Settings`, `{ analyticsRetentionDays }`, and `PUT api/settings/updates` takes `UpdatePreferences`, `{ checkForUpdates, releaseCandidates }`. Every 2xx of either moves the `revision`, one that changed nothing included, so a Retention edit and an Updates edit open side by side each save over the revision they read, and the second to save is `412` until the page reads the first.

`UpdatePreferences` sends both booleans every time, `false` included. One left out, `null`, not `true` or `false`, or any other field, `analyticsRetentionDays` among them, is `400 malformed` and stores nothing. So is a `Settings` that sends `checkForUpdates` or `releaseCandidates`. The two are stored in one write or neither is.

`checkForUpdates` says whether the page checks for a newer release, and is `true` until the owner turns it off; a settings body stored before it existed reads `true`. `releaseCandidates` defaults to `false`, and a body stored before it existed reads `false`. Selecting it enables both stable releases and candidates. A write that changes `releaseCandidates` switches the channel, which discards the previous check, including any offer, failure and automatic check deadline; a write that leaves it as stored keeps the channel and its check, whatever it does to `checkForUpdates`. A running update keeps the channel it started on. The stored settings body keeps its layout, `analyticsRetentionDays`, `checkForUpdates` and `releaseCandidates` side by side, so update over SSH reads the channel as before.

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

A write goes again under its key at 1, 2, 4, 8 and 15 s after it was first sent, `api/session` read again first, until an answer ends it, and usually ends at 30 s as "timed out". A replacement subscription URL, a new feed URL or a route that may load a bundle gets 60 s to allow for the download. It ends at once on a `2xx`, a `412`, the daemon's own refusal, or a plain `4xx` from in front of the daemon (`413`, `429`), which stored nothing. A `2xx` whose JSON isn't in the shape the page knows, as from a daemon updated since the page loaded, landed too: the write ends there, waiting for no read, and its toast offers to load the page again. It goes again on no connection, a `2xx` that isn't JSON or names no `Sidegate-Revision`, and any `5xx` but `storageFault`, which may have landed. A `401` or `403` from in front, or the daemon's `csrf`, heals once with `api/session` read again, and then ends. A `412` on a create is read as that create landing earlier, since only this page knew the id. A read with no answer in 10 s is failed on the page. While a write waits on a read, the page keeps a read begun after the answer, or after the 30 s end, out or due: at once, and when one ends without settling it, the next 1, 2, 4 and 8 s later, then every 10 s, one at a time.

## Errors

Every error from the daemon holds `kind`, `reason` and `message`, and these where they apply:

| Field | On |
|---|---|
| `revision` | A `412`: the one stored now |
| `detail` | `badPattern`, a refused line of pasted text and `fetchFailed`: the cause in English; `missingTag`: each tag; `unsupported`: the gaps |
| `line`, `fault` | A refused line of pasted text: its number, from 1, and `invalid`, `private` or `conditional`, a sing-box rule's condition no entry carries |
| `failure` | A URL that couldn't be read: the code a feed's `fetch.failureCode` would hold |
| `ruleIndex` | A route's save refused for one of its rules, from 0: with `entryIndex`, `entry` and `fault` (`invalid`, `private` or `ipv6`) for an entry of its own that is none, as typed and by its index from 0, or with `ref`, `{ source, slice }`, for a slice it refers to |
| `existingSourceId`, `existingName` | `duplicateUrl` |
| `usedBy` | `inUse` and `replacementImpact`: a `UsageRef` for each use (see "What a slot uses") |
| `confirmation` | `replacementImpact` (see "Saving a source") |
| `diagnostics` | Pasted text with no usable servers |

```json
{ "kind": "staleRevision", "reason": "stale", "message": "Changed by another editor.", "revision": 6 }
{ "kind": "validation", "reason": "badRuleEntry", "message": "\"10.0.0.1\" is no domain or public IPv4 range.", "ruleIndex": 1, "entryIndex": 0, "entry": "10.0.0.1", "fault": "private" }
{ "kind": "validation", "reason": "badRuleEntry", "message": "Private IP range on line 2.", "detail": "Private IP range on line 2", "line": 2, "fault": "private" }
{ "kind": "validation", "reason": "fetchFailed", "message": "HTTP 404.", "detail": "HTTP 404", "failure": "http_404" }
{ "kind": "validation", "reason": "missingTag", "message": "Some tags aren't in the bundle.", "detail": "netflix", "failure": "missing_tag", "ruleIndex": 0, "ref": { "source": "4f1c…", "slice": "netflix" } }
```

`reason` names the cause, one name per cause, and the page words it from its one table, `REFUSAL_WORDS` in `src/lib/troubles.ts`. `message` is a sentence for the CLI and the log; the page shows it only for a reason it has no words for. The reasons are `Reason` in `internal/daemon/refusals.go`, and `tests/wire/enums.json` holds that list and the page's table equal:

| Reason | Cause |
|---|---|
| `noRoute` | No route at that path |
| `badQuery` | A read's query: `limit`, `cursor`, `from`, `to`, `bucket` or the range they make |
| `catalogueChanged` | A server page's cursor from a catalogue that has changed since (kind `conflict`, `409`) |
| `keyMissing` | No `Idempotency-Key` |
| `keyReused` | The key was sent with another request |
| `tokenExpired` | `X-Sidegate-Csrf` isn't the daemon's token (kind `csrf`) |
| `tooLarge` | The body is over its limit |
| `notJSON` | A body that isn't `application/json` |
| `malformed` | A request not in the expected form, or a rule or Exit the page never sends |
| `preconditionMissing` | Neither or both of `If-Match` and `If-None-Match` |
| `stale` | Another revision is stored (`412`) |
| `unavailable`, `busy`, `notSaved`, `probeUnfinished` | The gateway couldn't answer, was busy, couldn't commit, or a Test didn't finish (`503`) |
| `storageFault` | The gateway's disk takes no write (`503`). See "The gateway's disk" |
| `badId` | An id that isn't 1 to 32 letters, digits, dashes and underscores |
| `badUserAgent` | A User-Agent that isn't one line of at most 200 characters |
| `badRefresh` | A negative refresh interval, or a feed's outside 15 minutes to 7 days |
| `notHttps` | A source or feed URL that isn't `https`, or one with user info, an empty or invalid port, a scoped IPv6 address or a host of non-ASCII bytes |
| `slotGone`, `groupGone`, `sourceGone`, `routeGone`, `serverGone` | What the write names isn't there, or is a tombstone |
| `notTestable` | A Test of a server the core can't run, or that left its source |
| `groupEmpty`, `sourceEmpty`, `builtInEmpty` | An Exit on a group or source no present server is in, or on All servers when no source has one the core runs |
| `listGone` | A rule, or a write, a refresh, or a text, URL or catalog read, names a list that isn't there, or a list of the other kind (`404`; `422` inside a route's save, with `ruleIndex` and `ref`) |
| `sliceEmpty` | A rule newly refers to a slice nothing is stored of, such as a profile's cell it doesn't hold, or matches nothing at all |
| `repeatedRef` | One slice referred to twice in one route |
| `ruleEmpty` | A rule with no entry of its own and no ref |
| `duplicateUrl` | Another feed reads that URL, however it is written (`409`, kind `conflict`). `existingSourceId` and `existingName` name it |
| `formatChanged` | The URL holds another kind than the feed did: inspect it again |
| `bucketRemoved` | A new ref to a profile's cell its profile no longer holds, or a new URL whose profile lacks a cell a rule stands for |
| `tooManyRules` | More than 32 rules on one route |
| `tooManyEntries`, `noUsableEntries` | Entries past 250,000, or none. Past 512 KiB of pasted text or 8 MiB fetched they are `tooLarge`. A rule's own entries past 64 or 4 KiB, or its refs past 64, are `tooManyEntries` too, with `ruleIndex` |
| `badRuleEntry` | A pasted line that is no entry, named by `line`, or a rule's own entry that is none, named by `ruleIndex`, `entryIndex` and `entry`. `fault` says why. In a pasted JSON rule-set the line is the one the entry or condition at fault is on, or the last one read of broken JSON |
| `unsupportedFormat` | A file the gateway can't read as a list: an unknown binary, an archive, or a compiled rule-set it can't follow |
| `fetchFailed` | A read a write needed failed. `failure` says why (`http_404`, `timeout`, `network`), and `detail` in English |
| `subscriptionEnded` | A subscription's new URL whose provider says it has expired, and whose document lists none of the source's servers |
| `badSelection` | A ref to a slice its list can't hold: anything but `""` of pasted text or a single feed, a tag that isn't letters, digits and `-_.!` of a bundle, or anything but an action or a cell of a profile |
| `missingTag` | A tag a rule refers to isn't in the bundle, or a profile names one its bundles lack. `detail` names each, `youtube` or `geosite:twitch-ads` |
| `deeplinkNotSupported` | A Happ or INCY deeplink (`happ://`, `incy://`) where a URL or pasted entries belong: it pins the lists it names, so it never refreshes. The page says so as it is typed, before anything is sent |
| `budgetExceeded` | What the saved routes match together, each union once, would pass 500,000 entries or 32 MiB |
| `inUse` | A delete of a group, source, route or list a slot or route uses |
| `routed` | A delete of a slot UniFi routes point at |
| `sourcesGone` | A rule whose every source is gone |
| `clientsFull` | UniFi's limit of VPN Clients is reached |
| `slotsFull` | Every slot is taken |
| `bridgeBusy` | This or another Network slot on a shared bridge has an empty `allow`, or both take the bridge whole (`409`, kind `conflict`) |
| `allowOverlap` | IPv4 prefixes overlap another Network slot's on a selected bridge, or the subnets of a bridge one of the two takes whole (`409`, kind `conflict`) |
| `portBusy` | A listener's port is another slot's on a shared bridge, or reserved, or a slot still being deleted would change its type (`409`, kind `conflict`). See "LAN listeners" |
| `interfaceDown` | A newly selected bridge has no live IPv4 address (`409`, kind `conflict`) |
| `unsupported` | A connection requires a confirmed missing prerequisite (`422`, kind `unsupported`). `detail` lists the gaps. See “Host capabilities” |
| `noKey` | Reading LAN clients or creating a VPN Client without a UniFi Network API key (`409`, kind `conflict`). Add the key in Settings |
| `reservedId` | A slot write or delete at `gateway`, the Gateway services exit's own id (`422`) |
| `gatewayOff` | A `PATCH api/slots/gateway`, or a `PUT` with `If-Match` turning it on, while the exit is off (`404`). A `PUT` turning it off while it is off answers `200` |
| `gatewayBlock` | Block as the Gateway services exit's own Exit, on a `PUT` or a `setExit` (`422`). A route's rule may still be Block |
| `osUnavailable` | A `PUT` that leaves the exit on, on a gateway with `unifi-core.service` whose `/etc/group` has no `unifi-core` group, or gives it gid 0 (`409`, kind `conflict`) |
| `osTierOff`, `dropInMissing` | A UniFi OS restart, see `POST api/host/restart-os` (`409`) |
| `clientNotDisabled`, `clientPresent` | Enable of a client that isn't disabled, Recreate of one still in UniFi |
| `noReleases` | A check or an update on a build that takes none: a development build, or one that doesn't run from `releases/` (kind `unsupported`) |
| `nothingNewer` | An update while no newer release is offered |
| `offerChanged` | An update whose `version` or `restartsCore` isn't what is offered now. The page reads `api/update` again |
| `lifecycleRunning` | An update while an install, upgrade or uninstall over SSH runs (`409`, kind `capacity`) |
| `nameMissing`, `urlMissing`, `textMissing` | A name, a new source's URL or a new paste's text is empty |
| `nameTooLong`, `badName` | A connection, route or list name is longer than 48 characters, or has a control character (`422`). The blanks around one are dropped |
| `nameTaken` | A new slot's name, or the one a slot is renamed to, is another slot's or, as of the daemon's last read of UniFi, another UniFi network's, or a list's is another list's, or a route's another route's, in any casing (`422`) |
| `ruleMissing` | A new group that could hold no server: no condition set, or box is ticked with nothing ticked. A new route with no rule |
| `notRemote` | A refresh or a URL read of a pasted source |
| `notManual` | A text read, or a write of one server, of a source with a URL (`422`) |
| `tooManyServers` | An edit of one pasted server whose text lists more than one, but for the proxies a Clash proxy's dials through (`422`) |
| `alreadyListed` | Pasted servers, or an edit of one, that the source already lists, by provider ID and connection (`422`) |
| `mixedFormats` | A pasted source's text whose servers no one text can show, read with `GET api/sources/{id}/text` (`422`) |
| `originFixed` | A source changed between a URL and pasted text, or a list between pasted text and a feed |
| `retentionRange` | Retention outside 1 to 365 days |
| `keyRefused`, `notAnswering` | UniFi refused the API key or didn't answer (`422` for a key check, `422` or `503` for a client read) |
| `noUsableServers`, `unreadableText` | Pasted text with no server the gateway can use, or none it can read |
| `replacementImpact` | Changing the subscription would leave an in-use Exit without a server. Review `usedBy` before confirming (`409`) |
| `reviewExpired` | A `confirmReplacement` that is unknown, expired or of another write (`409`, kind `conflict`) |
| `subscriptionLimit` | A subscription's new URL lists too many servers (`422`) |
| `badDestination`, `ipv6Destination`, `privateDestination` | A match test's query, see "Match tests" (`422`) |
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

The JSON `kind` is how the page tells the daemon from a proxy. The daemon's own refusal ends that write, and the page says its reason in the page's words, with `line`, `fault` and `failure` for the cause, under the field it names or as a toast. Any other 4xx, with no such body, came from something in front of the daemon and that attempt never reached it: the write ends at once with its status, a `429` with Retry, unless an earlier attempt may have landed, when it ends with no answer and settles on a fresh read. A 5xx, a lost connection and a 2xx that is no answer of the daemon's may have landed, so the write is sent again under its key at the next step of the schedule.

Never put a URL with a token, a credential, raw provider JSON, a private key, command output or an SQL error in `message`: the page shows it.

### Saving a source

A remote origin accepts `splitRealitySni` (boolean, off by default, omitted from the view when off). Set it when a provider uses distinct Reality server names at one endpoint to select different exits. Short IDs still rotate. Changing the setting drops HTTP validators and requests a fresh document, including on paused sources, just like changing the User-Agent.

Changing the URL of an existing subscription checks the new document first with the submitted User-Agent, the source’s device identity and the usual download paths. A failed read, unreadable document or empty subscription leaves the source unchanged. The field receives a 422 refusal such as `fetchFailed`, `subscriptionEnded`, `unreadableText`, `subscriptionLimit` or `noUsableServers`. Creating a source, keeping its URL and automatic refresh use their ordinary paths.

If an Exit currently in use or held for a return would lose its last server, the write returns `409 replacementImpact` with `usedBy: UsageRef[]` and an opaque `confirmation`. To proceed, resend the same input and revision with `confirmReplacement` set to that value and a fresh idempotency key. The daemon holds a bounded set of checked documents in memory for up to ten minutes. A valid confirmation uses that document without another download. An unknown, expired or mismatched confirmation returns `409 reviewExpired` without downloading or changing anything. Save without a confirmation to start another check. The controller checks the revision and affected uses again before committing the URL, catalogue and refresh state together. No reachability test of the listed servers is implied.

A refresh moves no `revision`, so a source's `PUT` is refused only by another owner's write. A refresh that sends `userAgent` is one: the daemon stores the agent on the source and fetches with it in one command, under the refresh's key and with no precondition. The agent is checked as a save checks it, one line of at most 200 characters, or `422`, and empty is `Happ/3.0.0`. Another agent than the stored one moves the source's `revision`, so an editor opened before it is refused with `412`, and a fetch already running with the old agent is dropped. The stored agent moves nothing. Any other field is `400`. A `422` for pasted text with no usable servers carries `diagnostics`.

### A pasted source's servers

A pasted source keeps the text of each server it lists apart, as a credential, never in a view: a share link as it was pasted, or a document of the format it was pasted in that lists that server alone, with every outbound or proxy it dials through. `PUT api/sources/{id}` with text replaces every server, and a server the new text lists that the source had keeps its id, as a refresh's does. `POST api/sources/{id}/servers` adds every server its text lists and changes no other. `PUT api/sources/{id}/servers/{id}` gives that one server the text's one server in its place: it keeps its id whatever the two share, so every slot, route and group tick on it stays. A server a paste dropped is missing for a while, and still the source's: an add of it brings it back under its id, and an edit of another into it makes the missing one a tombstone, so no two of a source's servers are ever one. The owner wrote every part of a pasted server, so any change of one, a paste's or an edit's, is a new revision the core dials at once, even of a Reality server name or short ID alone, which a refresh's re-pick is not. `DELETE api/sources/{id}/servers/{id}` makes it a tombstone at once, as a deleted source's servers are, unticks it in every group, and is refused while a slot, a timed switch's return or a route has it as its Exit. A source left with no server stays, with none. Each write moves the source's `revision`, so each takes `If-Match`, and its text is read as a paste is: no usable server is `422` with `diagnostics`. One text is one format, so links and a JSON outbound are two adds. A text the write drops leaves state.db's free space as a delete's does.

`GET api/sources/{id}/text` is every server's text in the source's order as one document when they are of one format that holds them together: links one to a line, Xray outbounds in one config, or one config each when any has remarks or two outbounds share a tag, sing-box outbounds, Clash proxies and SIP008 servers each in one list. A server that another dials through stays a server of its own: Xray lists one config each, and sing-box and Clash text that would list it once, or a Clash proxy's hop the source doesn't have, is the Xray configs instead. Otherwise, as for links beside JSON, it is an Xray config of each server, its remarks the server's label, written as the server is, even one the core would fail to dial. A bare Xray outbound (`{ "protocol": … }`) or sing-box outbound (`{ "type": … }`) reads as a config of that one outbound.

### Exits and switches

An Exit is one server, one group, one source, `all`, `direct`, `block`, or (on a slot) a route (`{ kind: "route", route }`). A route as a route's default or rule's Exit is `422 malformed`. A source as an Exit is a group of every present server it lists, and `all`, All servers, a group of every present server any source lists. `builtIns` in `api/state` gives All servers as a group is given: `resolved`, `firstChoice`, `order` and `moves7d`. `direct` sends the slot's new connections to the WAN and `block` drops them, with the tunnel up, no change in UniFi and no restart of the core. Their status is `direct` and `block`, `downReason` is null, and `runtime.applied.kind` says so once the core has it. Moving a slot onto, off or between them is an Exit change: open connections close, and the switch reads `exitChanged`, to or from `direct` or `block`. A slot back from them with no server ready yet selects `down` with `noExit` until one is. An Exit naming a group that resolves to nothing, or a source with no present server, is `422`.

A slot's `status` is `serving`, `checking`, `failed`, `direct` or `block`. A slot on a server, group or source that no ready server serves yet, a new one or one back from Direct or Block, the write's own answer included, is `checking` while one of its servers has no check result yet, or one is ready and the election hasn't taken it. It is `failed` with `noUsableServer` once every one has a result and none is ready, and `failed` with the pool's own reason (`serverMissing`, `serverRefused`, `noUsableServer`) when it has no server it can use. A `checking` or `failed` slot names no `server`, and `checking` has a null `downReason`, so a slot's `downReason` is never `unselected` or `noExit`; those stay in a selection.

`runtime.errorCode` is null, or why the runtime can't serve a slot as planned: `server_refused` when the core can't load its server, `ruleset_unwritten` when the core couldn't be given a rule's list, as on a full `/run`, `slot_refused` when no plan can hold the connection as it is stored, and those that listeners and Network routing add below.

A `SwitchEvent` names its `owner`: a slot whose default route moved on its own, a rule (`{ kind: "rule", slot, rule }`) that did, or a group, a source or All servers (`{ kind: "builtin", builtin: "all" }`) with every slot that has a route on it in `slots`, once for the whole move. A slot joining a group that other slots use moves under that group with `slots` naming it alone.

`unifi.client` is the slot's VPN Client as UniFi last showed it: `present`, `disabled` by the owner in UniFi, `deleted` from UniFi after it was bound, or `none` yet. `unifi.routes` and each `vpnClients.foreign` row’s `routes` list Policy Table references by bound network ID with `name`, `kind`, `enabled` and `killSwitch`: whether UniFi blocks the route’s traffic while the client is down rather than send it out the WAN, or `null` for a route with no such setting, such as a static one. A foreign row’s `retained` flag identifies a client kept after slot removal.

`unifiTrouble` in `api/state` is what keeps UniFi from making or changing any VPN Client: `noKey` when the daemon has no API key, `keyRefused` when UniFi refused it on the last pass it answered, `notAnswering` when UniFi's Network Application didn't answer two passes in a row, and null once a pass worked. The first pass UniFi doesn't answer changes nothing here, so what was shown before stays through it. A refused key stays `keyRefused`, and after the daemon's start it stays null. The daemon runs that pass again 5 s later, or sooner when a slot changes what it needs of UniFi or a key is saved. Slots keep serving through each. `unifi.acceptedAt` is when UniFi last answered the key, kept in memory: null from the daemon's start until a pass UniFi answers, which runs a minute after the last.

### Routes

A route (`RouteView`) is a named, reusable routing policy, `{ id, revision, name, default, rules, usedBy }`, that holds ordered `rules` before a `default` leaf Exit, first match first: each rule sends what it matches to an Exit of its own. Any number of slots may point their Exit at the same route (`{ kind: "route", route }`), and `SlotView.rules` projects the live per-slot route state (`SlotRuleView`) for each rule, while the slot's top-level status reflects its `default` Exit. Each rule is a route with its own selection, failover, `pending` and flows, as the default is. A rule's `id` is the client's or, left out, the daemon's, and outlives its edits and moves. A rule whose servers are all down while another route of its slot is up has its traffic dropped, and the slot's gate stays open; with every route down the gate closes, as a slot with no rules does. `applied` is what the core's readback shows the rule on. `entriesPending` says the core still holds what the rule matched before its last change.

A rule (`RouteRuleView`) is `{ id, inline, refs, exit, domains, ips }`. It matches the union of its own entries, `inline`, 0 to 64 of them in 4 KiB, and the slices of lists it refers to, `refs`, 0 to 64 `SliceRef`s, `{ source, slice }`, at least one of either. `domains` and `ips` count that union. A `SliceRef`'s `slice` is `""` for the whole of pasted text or a single feed, a tag of a bundle (`netflix`), or one of a routing profile's cells (`proxy:domains`, `block:ips`, …). One route refers to each slice once (`repeatedRef`). Except for [Network routing](#network-routing), the core checks each rule's domains and then its IPs in route order.

`RouteInput` is `{ name, default, rules }`, each rule `{ id?, inline, refs, exit }`. An entry of `inline` is typed as a pasted line is: a domain, `domain:`/`full:`, a Clash or Surge rule, AdGuard's `||x^`, or a public IPv4 address or CIDR; the daemon stores it in the core's syntax (`example.com` as `domain:example.com`, `203.0.113.7` as `203.0.113.7/32`), each once in the order first typed, and the first that is none is `422 badRuleEntry` naming its rule, its index, the entry as typed and why. A save that newly refers to a tag of a bundle not loaded yet reads the bundle first, once for every such tag of it, under one 45 s deadline for the whole save, paused or failing or not, and stores the route and those tags in one commit; a tag the bundle lacks, or a read that fails, stores nothing and names the rule and the ref. A write of the bundle that lands while it reads makes the daemon read it again, once at most. A tag already loaded is never read for a save. A ref to a profile's cell its profile dropped is refused (`bucketRemoved`) unless the route had it. Every slice no saved rule stands for any more goes with the save: a bundle's tag, and a profile's dropped cell. What the saved routes match together, each union once, stays within 500,000 entries and 32 MiB (`budgetExceeded`), checked on a route's save and a list's edit or refresh, never on a slot's Exit.

A rule added, removed, reordered or made to match something else ends open connections on every slot using that route once the core reads back as saved, and so does an owner's edit that changes what a list matches: pasted text, or a feed's new URL. Renaming a route ends no connections. An Exit's change ends them as any does. A feed's refresh ends none, except on a Network those it moved to another rule. `usedBy` on a group, source or list carries `{ kind: "slot", slot }` for direct slot uses and `{ kind: "route", route, rule }` (`rule: null` for `default`) for route uses; `usedBy` on a route carries `{ kind: "slot", slot }` for each slot pointing at it and `{ kind: "slotRevert", slot }` for each whose timed switch returns to it; either carries `{ kind: "gateway" }` and `{ kind: "gatewayRevert" }` for the Gateway services exit.

### Lists and feeds

A list (`MatchSourceView`) is pasted text, `{ kind: "manual", id, revision, name, slices, usedBy }`, or a feed, `{ kind: "feed", id, revision, name, address, hasHidden, holds, refreshEverySeconds, paused, dueAt, fetch, slices, usedBy }`, and can't change between them (`originFixed`). Every list's name is its own among them all, in any casing. `slices` is every slice stored of it, `{ slice, domains, ips, skipped, updatedAt, failure }`: the whole (`""`) of pasted text or a single feed, each tag of a bundle a rule loaded, and each cell of a profile. `skipped` is `{ ipv6, pattern, invalid }`, how many entries its last read left out and why: IPv6; a keyword, wildcard or regex, which names no one domain; or invalid, private or of an unsupported kind. `updatedAt` is when its entries last changed, `null` for one not loaded yet, which a rule's save reads before it newly refers to it, and `failure` why its last read kept what it held (`missing_tag`, `missing_upstream` for a profile's cell its profile dropped, kept while a rule stands for it). `usedBy` is every rule that refers to it.

A feed is one URL the gateway fetches on a schedule. `holds` is what it holds: `{ kind: "single" }` for one list, `{ kind: "geodat", format: "geosite" | "geoip", tags }` for Xray's `geosite.dat` or `geoip.dat` of tagged lists, up to 32 MiB, `tags` counting its catalog, or `{ kind: "profile", profileName, order, defaultExit }` for a routing profile, as it last said. `GET api/lists/{id}/catalog` answers a bundle's `CatalogView`, `{ revision, tags }`, each tag `{ name, domains, ips, skipped, loaded, failure }` as its last read counted it, with each tag a rule loaded that the bundle no longer holds. `fetch` is `{ outcome, checkedAt, updatedAt, failures, failureCode, retryAfter, missingTags }`, `outcome` one of `never`, `ok`, `unchanged`, `partial` (some tags of a bundle took the read and some didn't) and `failed`, and `missingTags` the qualified tags a profile's bundles lacked (`geosite:twitch-ads`), `[]` for none. `refreshEverySeconds` is 15 minutes to 7 days, and 0 or left out on a create is 6 hours.

A single feed's slice takes each read whole. A feed whose URL holds another kind than it did keeps what it held, `format_changed`, until the URL holds that kind again. A bundle's read is one download for its catalog and every tag stored of it: each takes its entries or keeps all it held, its slice's `failure` naming why, while the rest move on, and the feed then reads `partial`, or `failed` when none took. A feed keeps the validators of a read every slice took whole, and a partial read, a new URL, or a slice not loaded yet sends none, so its next read is of the body. A frame of a bundle cut short or written wrong fails the whole read.

Entries may be plain domains/IPv4 CIDRs, Xray `domain:`/`full:`, Clash/Mihomo YAML (`payload:`, `- '…'`, `+.x`) or its compiled `.mrs`, Surge/Shadowrocket (`DOMAIN-SUFFIX,`, `DOMAIN,`, `HOST-SUFFIX,`, `HOST,`, `IP-CIDR,`), AdGuard (`||domain^`), hosts (`0.0.0.0`/`127.0.0.1`), or sing-box JSON `rule-set` or its compiled `.srs`. A name past ASCII, as `пример.рф`, is stored in Punycode, `domain:xn--e1afmkfd.xn--p1ai`. A file the gateway can't read is refused (`unsupportedFormat`). Pasted text is refused at its first invalid entry, except an IPv6 one, which it skips and counts in `skipped`; a fetched list skips and counts every unsupported line.

`MatchSourceInput` is `{ kind: "manual", name, text }`, a `text` left out keeping the stored one, or `{ kind: "feed", name, url, refreshEverySeconds, paused }`, a `url` left out keeping the stored one, and a schedule or pause left out keeping its own. A new feed's URL is read first, for the body, and holds whatever it holds: one list, which it stores whole; a bundle, whose catalog it stores and no tag; or a profile, whose cells it stores. A read that fails is refused (`fetchFailed`, `unsupportedFormat`, `noUsableEntries`, `tooLarge`, `tooManyEntries`, `missingTag`, …). A URL another feed reads is `409 duplicateUrl`, `existingSourceId` and `existingName` naming it, and two makes of one URL at once make one feed. A feed's new URL is read first for the body, for every slice it holds, holding the same kind (`formatChanged`), and refused unless each slice a rule stands for takes it (`missingTag`, `bucketRemoved`); a slice no rule stands for that it lacks goes. A paused feed is read only when pressed, by `POST api/lists/{id}/refresh`, and a read under way when it was paused is dropped. The page waits 60 s for a feed's write.

A URL is `https`, with no user info, and one URL is one feed however it is written: the scheme and host compare in lower case, an IP literal as it is canonically written, port 443 as none, an empty path as `/`, and a fragment not at all, while the path and query compare byte for byte. The URL can hold a token, so no view holds it. `address` is its host, port and path, with no scheme and no query, and `hasHidden` says it held more. A feed on a host a VPN subscription is fetched from shows its host alone, `hasHidden` `true`, whichever was saved first, since such a provider writes its token in the path. The answer to `PUT api/lists` and `PUT api/lists/{id}` is kept as its key's receipt, so a feed's `address` there is the host alone, `hasHidden` `true` when the URL has a path or a query: a subscription added later on that host can't hide what a replay gives back. The view in `GET api/state` shows the path. `GET api/lists/{id}/url` gives the whole URL back to its editor.

`POST api/lists/inspect` reads what a URL holds and stores nothing. `{ url }` of a URL a feed reads answers `{ kind: "existing", existingSourceId, name, holds }` without reading it. Otherwise it reads it, and so does `{ sourceId }` for a stored feed, whose URL never comes back this way, and answers `{ kind: "inspection", existingSourceId?, format, … }`: `{ format: "single", entries: { domains, ips, skipped } }` for one list, `{ format: "geosite" | "geoip", tags: [{ name, domains, ips, skipped }] }` for a bundle, its tags in order of name, or `{ format: "profile", profile }` for a routing profile. The page waits 60 s for it.

`DELETE api/lists/{id}` deletes a list no rule refers to, with its slices and a feed's URL.

### Match tests

`POST api/match` tests one destination against what the daemon last published, reads no URL and stores nothing. `MatchInput` is `{ query, draft? }`: `query` is a host name or an IPv4 address, surrounding spaces, upper case and a trailing dot dropped; `draft` is a route's rules as an editor holds them, `{ rules: [{ id?, inline, refs }] }`, at most 32, entries as typed. It answers `MatchResponse`, `{ kind: "domain" | "ipv4", normalized, matchedSlices, routes, draft? }`. `matchedSlices` is every stored slice that holds the destination, as `SliceRef`s. `routes` is each saved route's verdict, `{ route, revision, winner, shadowed, earlierOtherKind, matchedRefs, matchedInline }`, read in the core's order: each rule's domains and then its IPs, the first to match winning. `winner` is the index of the rule that takes it, `null` for the default; `shadowed` the later rules that match it too; `matchedRefs` (`{ ruleIndex, source, slice }`) and `matchedInline` (`{ ruleIndex, entry }`) what of each rule holds it; `earlierOtherKind` the rules before the winner, or every rule with none, that hold entries of the other kind: IPs for a domain, whose address a connection may go to first, and domains for an address, by which a sniffed connection may be taken first. `draft` is the same of the draft's rules, with `unloadedRefs`, the refs that hold nothing stored to match (a tag not loaded yet, a list that isn't there), and `faults`, `{ ruleIndex, entryIndex, entry, fault }` for each entry that is none. A domain matches a `full:` entry of the same name, or a `domain:` entry of it or of one of its parents; an address matches a prefix that holds it. Anything else is `422`: `badDestination` for no host name or address, `ipv6Destination` for an IPv6 address, and `privateDestination` for a private or unroutable IPv4 address, which no list holds.

### Routing profiles

A URL can hold a Happ or INCY routing profile: a JSON object of up to six buckets, `BlockSites`, `BlockIp`, `ProxySites`, `ProxyIp`, `DirectSites` and `DirectIp`, each a list of Xray entries, beside the URLs of the `geosite.dat` and `geoip.dat` its `geosite:` and `geoip:` entries name tags of, and the order the buckets match in. A bucket's action is its field's (`block`, `proxy`, `direct`) and its kind is `domains` for `…Sites` and `ips` for `…Ip`. A bucket that is `null`, left out, or `[]` is none; one of any other type fails the profile (`malformed`). Only the buckets and that order are applied; every other field, such as `DnsHosts` or `FakeDNS`, is ignored and named. A `happ://` or `incy://` deeplink embeds a profile whose bundle URLs are pinned, so it is refused wherever a URL or pasted entries belong (`deeplinkNotSupported`).

An inspection of a profile's URL answers `profile: { name, defaultExit, order, routeOrder, domainStrategy, fingerprint, ignored, buckets }`. `defaultExit` is where what no bucket matches goes, `proxy` when the profile's `GlobalProxy` is on and `direct` otherwise. `buckets` holds each bucket it holds, in the order they match, every `Sites` bucket by the route order before every `Ip` one, each as `{ bucket, cell, action, kind, domains, ips, skipped, missing }`, `cell` the slice it is stored as (`block:domains`): `missing` names the tags of it its bundles lack (`geosite:twitch-ads`). The profile's bundle URLs never come back.

A profile is read whole each time, the profile and each bundle it names once, never on a validator, since a bundle's URL may hold other lists while the profile is unchanged. A read that fails, for a tag its bundles lack, a bucket whose entries give none, a bucket written wrong, or anything else, keeps every cell as it was and says why on the feed, `missingTags` naming each tag. Otherwise each bucket moves its cell, and a new bucket adds one, which an action a rule refers to stands for at once. A bucket gone takes its cell away, unless a rule stands for it, directly or by its action: then the cell keeps what it held, `failure` `missing_upstream`, and no rule newly refers to it (`bucketRemoved`), though a route's save that keeps the ref may, until the bucket is back or the last rule standing for it goes, and the cell with it. A profile with no cell left keeps its schedule, for buckets yet to come.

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

A check reads `GET <releases>/latest/download/sidegate.json`. With candidates enabled it also reads `GET <repo>/raw/refs/heads/rc/sidegate.json` concurrently (derived from `<releases>` without `/releases`) and takes the higher version. If one returns 404 it uses the other valid manifest. Other errors fail the check. Both requests go over HTTPS to the address the build was linked with, at most 5 redirects and 64 KiB, with `User-Agent: sidegated` and no other header of its own. It tells GitHub the gateway's WAN address, that sidegate runs behind it, and when the page was opened or the check pressed. It names neither the version that runs nor anything that identifies the gateway. An update also tells it which release is downloaded and when. A page that is never opened sends nothing, and with `checkForUpdates` off neither does one that is opened.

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

### LAN clients

`GET api/unifi/clients` reads active devices and known reservations from UniFi Network with a five-second timeout. It returns `{ "clients": [{ "ip": "192.168.1.14", "name": "MacBook Pro", "fixedIP": true, "online": true }] }`. An empty list is `[]`. A device name falls back to its hostname, then `""`.

Each IPv4 address appears once. An enabled reservation supplies its address even offline. A conflicting live assignment clears `fixedIP`. Other active devices use their current address. Fixed addresses come first, then names in case-insensitive order with empty names last, then IPv4 address. The picker saves only IPv4 addresses and prefixes. Enforcement needs no UniFi read.

A missing key returns `409 conflict` with `noKey`, a refused key returns `422 validation` with `keyRefused`, and a failed or unreadable response returns `503 unavailable` with `notAnswering`.

### UniFi's key

`PUT api/unifi/key` replaces the Network API key with `{ "key": "..." }`, one line, spaces around it dropped. The daemon tries the key on UniFi with one read before storing it, so a key UniFi refuses is `422 keyRefused` and one whose try UniFi didn't answer is `422 notAnswering`, each at the current revision, and the stored key stays and keeps working. An accepted key is written root-only where `bootstrap.json` names it, or to `network-key` beside `state.db`, which `bootstrap.json` then names; it takes over at once, with no restart, and the answer's revision is a view with no `unifiTrouble`. No route returns the key or any part of it, and no log line, refusal or event carries it.

`DELETE api/unifi/key` deletes the key's file and stops using the key at once. UniFi isn't asked anything, so VPN Clients made with the key stay in it and keep working. The view then reads as on a start with no key: `unifiTrouble` is `noKey`, `unifi.acceptedAt` is null, `vpnClients` and each slot's `unifi` have `known: false`, and nothing UniFi said about names, routes or other clients holds back a write.

### Traffic recorder

**New connections and Network routing blocks only.** Record and Clear both start with an empty table. The daemon attaches the new generation's routing webhooks and LAN meter observers, then samples open connections. It remembers existing socket and meter identities privately so they contribute no rows, open flows or bytes, even when a new connection uses the same destination. New events can arrive while the request is in progress.

A browser tab owns the recording it starts, on any of its pages, until Clear. It reads once when Traffic opens, unless it holds a stopped recording. While recording it reads half a second after Start or Clear, then every two seconds with Traffic shown and every ten without. While `busy` it reads every five seconds with Traffic shown. A read that finds the recording gone, as after the daemon restarted or the computer slept, leaves the tab the rows it last had, as a stopped recording. A tab that closes sends End on its way out, so any tab can record at once. One that can't leaves its recording to end for want of reads, as below.

One gateway can hold one recording. The owning tab generates a secret random token and sends it in `X-Sidegate-Record` on every recorder request. Use 16 to 128 printable, non-space ASCII characters. Keep the token in the tab and out of URLs. The daemon retains only its SHA-256 digest. The four POSTs require the usual CSRF headers, and those with a body `Content-Type: application/json`. They take no idempotency key or precondition. All five routes return `200` with a `RecordingView` on success and carry `Cache-Control: no-store`. Recording data lives only in RAM. No client IP, device name, destination, token or snapshot enters a receipt, log, database or event stream.

The empty `RecordingView` has this shape. A GET without the matching token while a live or frozen session exists returns an empty view with `state` set to `"busy"`. Every response includes the current `tcpDestroyAvailable` value, even while idle, busy or stopped.

```json
{
  "state": "idle",
  "generation": "",
  "scope": "",
  "startedAt": null,
  "stoppedAt": null,
  "expiresAt": null,
  "tcpAvailable": false,
  "tcpDestroyAvailable": false,
  "interrupted": false,
  "capped": false,
  "expired": false,
  "dropped": 0,
  "limit": 4096,
  "items": []
}
```

`tcpDestroyAvailable` says whether the gateway can attempt to close transparent IPv4 TCP sockets. It is false without a worker, when the kernel lacks the IPv4 dump or destroy operation, or during a permission cooldown. The first probe names an impossible socket. A kernel with a destroy handler can still refuse a real close. `tcpAvailable` separately describes open-flow sampling. LAN closes work independently of both fields.

- Start takes an optional `slot`. Omit it or send `""` for all slots. The owner receives `state: "recording"`, an opaque nonempty `generation`, the slot ID or `""` in `scope`, and UTC RFC 3339 times for `startedAt` and `expiresAt` ten minutes apart. `stoppedAt` stays null until the session freezes. The daemon keeps the slot's existing sniffing settings.
- Owner GETs refresh the session and sample open flows while recording. After 30 seconds without an owner read, the daemon stops and erases the capture. Other tabs cannot extend it.
- Stop returns `state: "stopped"` with the final rows and a UTC RFC 3339 `stoppedAt`. The daemon also freezes at `expiresAt` (`expired: true`), at 4,096 groups (`capped: true`), or when the core restarts (`interrupted: true`). An unconfirmed detach also sets `interrupted`. Rows are never evicted to make room. `dropped` counts events lost when the 4,096-event queue fills. Frozen results expire after 60 seconds without an owner read. The owner can start a new recording over a frozen one.
- Clear during recording starts a new generation, discards all rows and resets the loss and byte counters. The same scope and ten-minute deadline apply. Clear after Stop erases the snapshot and returns `idle`.
- End erases the tab's recording, running or stopped, and returns `idle`, as it does when the tab has none. It takes no generation, since a closing page may still wait for the answer that names it.
- A missing or invalid token on a POST, an invalid body or an absent generation on Stop or Clear gets `400 malformed`. An unknown scope gets `400 badQuery`. A different owner's write or a Start while recording gets `409 conflict` with reason `busy`. A stale generation or a Stop or Clear with no session gets `409 conflict` with reason `stale`. A failed arm gets `503 unavailable`.

`items` is always an array. Each `RecordingItem` groups events by `(slot, clientIP, network, destination)`. For Network routing, a name asked for at a real address is also grouped by `originalDestination` and `byAddress`. The network is `tcp`, `udp` or `dns`. Rows with an unknown client share the empty `clientIP` for that slot, network and destination. The newest `lastSeenAt` comes first, with ties ordered by slot, network, destination, client IP, original destination and `id`. A routed TCP example follows.

```json
{
  "id": "7",
  "slot": "vpn",
  "clientIP": "192.168.1.23",
  "clientName": "Living room TV",
  "network": "tcp",
  "destination": "video.example:443",
  "originalDestination": "203.0.113.5:443",
  "byAddress": false,
  "protocol": "tls",
  "lastRoute": "sr-split",
  "lastRule": "media",
  "lastExit": { "kind": "server", "server": "9a0635806642df3537b0" },
  "firstSeenAt": "2026-12-14T09:03:00Z",
  "lastSeenAt": "2026-12-14T09:03:02Z",
  "hits": 2,
  "openFlows": 1,
  "up": null,
  "down": null
}
```

`id` stays the row's when a name learned later changes `destination` or `originalDestination`. It is no other row's until the daemon restarts, across Clear and new recordings too. A row whose name turns out to be another row's joins that one and is gone.

`clientIP` is the LAN device's canonical IP address without a port. Proxies, port forwards and Network routing relays use the socket peer. For VPN Clients, the daemon asks Linux connection tracking for the IPv4 source before masquerading. If it cannot identify a distinct source, `clientIP` is `""`. UniFi OS traffic originates on the gateway and always has `""` for both client fields.

`clientName` is the device name UniFi Network lists for that IP, or its hostname if no name is configured. It is `""` while unknown, including when the API key is missing or UniFi is unavailable. The daemon reads active clients in the background at Start and refreshes on owner polls at most once every 30 seconds. Names can change on existing rows. The lookup table lives only in memory during recording. A frozen snapshot keeps the names shown at Stop until the snapshot is erased.

For TCP and UDP, `destination` is a host and port. When routing or the recording relay recognized a different hostname, `originalDestination` holds the original address and port. Otherwise it is `""`. `byAddress` is true when Network routing picked the exit before it learned the name in `destination`. `protocol` is the observed protocol or `""` when unknown. `lastRoute` is the split route’s ID at the last decision, or null for a standalone exit or unknown decision. `lastRule` is the matched RuleID or null for a default or unknown rule. `lastExit` is null when unknown, or one of `{ "kind": "direct" }`, `{ "kind": "block" }` and `{ "kind": "server", "server": LineageID }`. It describes the last observed decision after balancer selection.

`firstSeenAt` and `lastSeenAt` are the UTC RFC 3339 times of the first and last recorded events in the group. `hits` counts new route decisions for transparent traffic and meter opens for LAN traffic. Every row has at least one hit. For LAN rows, meter opens and closes set the times. A routing decision can update multiple active LAN rows at the same destination, for Network routing only those on the same rule. A closed row without a decision can receive one within two seconds of closing. Polling never changes these timestamps or adds hits.

`openFlows` counts connections from this generation that were open at the latest sample. It is null for transparent UDP. For transparent TCP, it is null when the latest sample is unavailable (`tcpAvailable: false`) or several rows on the slot share an original address and port, including when different clients reach the same destination. If the initial TCP sample at Record or Clear fails or the baseline exceeds 65,536 identities, transparent TCP counts stay null for that generation, even if later samples succeed.

LAN counts remain available independently. `up` and `down` are nonnegative byte totals for LAN meters opened during this generation, including meters that have since closed. Closing a meter that was open before Record or Clear adds no bytes. Both fields are null for transparent traffic.

Network routing records relayed TCP and UDP traffic as LAN flows. FakeIP connections keep their DNS name. On TCP ports 443 and 80, where a domain rule could take a real IP, the relay reads the TLS server name or HTTP Host before it dials, so the exit follows the name and `byAddress` is false. On any other new TCP connection to a real IP, while recording, it looks for one in the first 8 KiB already sent upstream. That name labels its meter alone: the exit was picked by the address, and `byAddress` is true. A proxy default records the selected server. A mirrored Direct connection records its domain rule and `lastExit: { "kind": "direct" }`. Native Direct traffic bypasses the relay.

Each Block event adds one hit with the device's `clientIP` and `lastExit: { "kind": "block" }`. An explicit rule supplies `lastRule`. A catch-all Block, either the slot's Exit or a route's default, sets `lastRule` to null. Block hits have no meter, so `up` and `down` are null.

- A blocked DNS query sets `network` and `protocol` to `dns`. The `destination` is the queried name alone and `openFlows` is null. Other DNS queries produce no rows.
- A blocked IPv4 connection sets `network` to `tcp` or `udp`, `destination` to the IP and port (such as `203.0.113.12:8443`) and `protocol` to `""`. One whose name was read first has the name and port in `destination`, the address in `originalDestination` and `tls` or `http` in `protocol`.

### Close live flows

`POST api/slots/{id}/close-flows` takes the usual CSRF headers and `Content-Type: application/json`. Send `{}` for all live flows on that connection or `{ "clientIP": "192.168.1.23" }` for a single LAN device. It takes no recording token, idempotency key or precondition. The operation runs once and leaves any recording active. A new request can close newly reconnected clients, so do not retry a lost response automatically. The daemon keeps no receipt and writes no client address to logs, events or storage.

A successful request returns `200` and `Cache-Control: no-store`. This example `CloseFlowsView` is for one device on a VPN Client.

```json
{
  "tcpClosed": 3,
  "tcpSkipped": 1,
  "tcpSupported": true,
  "udpReset": false,
  "lanClosed": 0
}
```

- For a VPN Client, `tcpClosed` counts closed TCP sockets. A device close also counts matching sockets that disappeared during the attempt. It requires the tunnel peer, an exact socket cookie and a current connection-tracking match. `tcpSkipped` counts sockets that could not be attributed safely. A known different device contributes to neither count. A device close leaves UDP alone.
- A whole VPN Client or UniFi OS close also cycles that slot's UDP inbound. `udpReset` records success. A gateway without transparent TCP close support reports `tcpSupported: false` and can still reset UDP.
- For Network routing, `lanClosed` counts relayed TCP connections and UDP sessions closed across the slot's bridges, optionally limited to the selected client. A running relay reports `tcpSupported: true` and `udpReset: false`. DNS and native Direct traffic continue. An inert Direct bridge returns zero counts.
- A LAN proxy or port forward keeps listening. `lanClosed` counts each accepted TCP connection, including a SOCKS5 UDP association, and each forwarded UDP peer once. Their upstream sockets close with them. `tcpSupported` is true and `udpReset` is false.
- An inactive slot returns zero counts and `udpReset: false` with the applicable TCP capability.

An invalid object, extra or repeated key, null value, wrong type or empty string gets `400 malformed`. A noncanonical IPv4 address, an unspecified or loopback address, or a device target on `gateway` gets `400 badQuery`. A missing slot gets `404 slotGone`. An unavailable worker or an operation that cannot finish gets `503 unavailable`. Some flows may already have closed.

### The gateway's disk

`storageFault` in `api/state` is `{ kind, since }` while the daemon can't write its disk, else null. `kind` is `readOnly`, `full`, or `failing` for any other error. Meanwhile traffic goes on from what was last stored, and a failed server is still replaced, which `api/state` shows at once and `api/switches` once the fault ends. No timed switch returns, nothing is fetched or recorded, and every keyed write is refused with `503 storageFault`. Tests still answer. The daemon tries the disk every 10 s, or every minute if it started without one, and clears the fault once its moves are stored. A restart before that starts from what was last stored.

A rule list that is a bundle or a compiled rule-set is downloaded to the disk before it is read. One the disk doesn't take fails its feed as `storage_fault`, and an inspection or a save that needs it as `503 storageFault`.

### Resources

`GET api/resources` is `ResourcesView`: `daemon` and `core`, each `{ running, cpuPercent, rssBytes, uptimeSeconds }`; `host`, `{ cpus, memTotalBytes }`; and `storage`, `{ stateDbBytes, metricsDbBytes, dataDirBytes, diskFreeBytes }`. The daemon samples `/proc` and the data dir only when asked, and keeps nothing between reads but each process's last CPU sample, keyed by its PID and start time so a restarted process starts over. `cpuPercent` is the process's CPU time since the read before over the whole host's, every CPU, from 0 to 100, and `null` on a process's first read; a read within a second of the last answers the last share. `rssBytes` is its resident memory, and `uptimeSeconds` how long it has run. Each is `null` where the gateway doesn't say it, as off Linux, and a core that isn't running is `running: false` with every figure `null`. Each database's bytes count its WAL and shared memory, `dataDirBytes` every regular file under the data dir with no link followed, and `diskFreeBytes` what the daemon may still write to its filesystem, `null` when it can't say. Settings reads it every 5 s while it is open and the tab is shown.

### Xray's version

`core.version` in `api/state` is the release's pinned Xray and `core.running` the one running, each as its binary says, such as `26.10.31`. Either is null while unknown, `running` while no core runs. They differ after an upgrade whose core restart didn't happen, until the next upgrade restarts it. The daemon reads each core run's version once, in the background, so a binary that doesn't answer holds nothing up and leaves its version null. No route restarts the core.

`unifi.trouble` on a slot is what the last pass that read UniFi couldn't do for its VPN Client: `nameTaken` when another network holds the slot's name, so its client keeps the old name or has none; `limitReached` when UniFi's limit left no room to create it; `refused` when UniFi refused the write; null otherwise. A client kept after its slot went is a row of `vpnClients.foreign` whose `trouble` is `routed` while Policy Table routes still point at it, or `refused` when UniFi refused its delete. One of a slot `state.db` never held stays in UniFi, for a restored `state.db` to take back, and its `trouble` is null. A client UniFi deleted is `client: "deleted"`, never a trouble. Each problem's words and error go to the daemon's log.

### Health and the week

A server's `health` reads its record, which outlives restarts and refreshes: its last result and when (`current` while that is under 10 minutes old), the median and p95 of its pings and new connections to the ranking site whatever their age, and `pingAt` the newest of those samples (a heartbeat measures no ping, so this can be older than the last result). `score` is its ping plus jitter times `factor`, in ms, null with no ping to the ranking site. `factor` is one plus its expected incidents per day: 1.25 unknown, down toward about 1.02 as it is seen working, up with each incident, every part halving in a week. `incidents7d` counts its outages in the week. `seenDays` is its days seen working, by heartbeat while it serves or by passing a comparison, halving in a week like the rest: what pays `factor` down. `seenWorking7dMs` is how long its checks found it up in the last 7 days, not decayed: the time between two passes with no failure between them, at most 30 minutes a pass, so neither the time since it was added nor the time it was checked. It is null until the record has kept it for the whole week, or since the server was first seen, which a record written before the field was kept does from its next result. `lastOnlineAt` is the newest passing check (ping or heartbeat), null if never seen online. `lastFailureAt` is when its newest failure began, an outage's start or a slowness move off it, whatever its age, and `firstSeenAt` when the daemon first saw the server, by a refresh that listed it or its first result. A group's and a source's `moves7d` counts its forced moves (failure, slowness, UDP) once per move, and `firstChoice` is rank 1 of its `order`. A group's `order` is its members, and a source's its present servers, by class (passed or never probed, then recovering, then failed), each by score, and those it left in the last 5 minutes last. An analytics bucket's `servedSeconds` is how long slots used the server in it, each from its own readback of the move onto it, and `incidents` the failure and slowness moves off it. Its `probeAttempts` and `probeSuccesses` count the heartbeats of the server while a slot served it, one a minute and one every 10 s under suspicion, and `wanExcluded` and `unknown` those that could judge nothing. Its pings come from the full probes: checks, rounds and Tests.

### LAN listeners

`host.interfaces` lists one row per active bridge IPv4 address as `{ name, address, prefix, ipv6, network?, localDomain? }`. Group rows by `name` for the network picker. `prefix` is the masked subnet. `ipv6` indicates a global or unique-local IPv6 address. `network` is UniFi's display name from its network inventory or DHCP fragments. `localDomain` is the bridge's DNS suffix.

| Create ingress | Required fields |
|---|---|
| `vpnClient` | Only `kind` |
| `smartDns` | `kind, interfaces, allow`, and optional `whole` |
| `proxy` | `kind, interfaces, port, allow, username, udp` and `password` if `username` is nonempty |
| `forward` | `kind, interfaces, port, allow, target, targetPort, network` |

`ingressApplying` stays true until the runtime reports the current Network, Proxy or Port forward configuration. Renaming a slot leaves it unchanged. A confirmed plan failure takes precedence.

`IngressDTO.interfaces` selects 1–64 distinct bridge names, each `br` followed by 1–13 digits. Writes accept any order. Reads return lexical order, for example `["br0","br20"]`. The gateway tracks address changes automatically. Each newly selected bridge needs a live IPv4 address or the write returns `409 interfaceDown`. Saved bridges stay editable while down. VPN Client and gateway ingresses omit `interfaces`. Only a VPN Client has `unifi`. The gateway has a dedicated write at `api/slots/gateway`.

Proxies, forwards and Network routing share 32 slots, independent of VPN Client capacity. A proxy or forward uses one port from 1024–65535 across all selected bridges. Slots on disjoint bridges can share a port. On an overlapping bridge, two forwards can share a port only for disjoint protocols. A forward takes a hostname or IPv4 address, a target port of 1–65535 and a `network` of `tcp`, `udp` or `tcp,udp`.

An assigned socket or reserved port yields `409 portBusy`. Ports 12341–12349 and 53299 are reserved for all listeners. Ports 51831–51838 are also reserved for proxies and forwards carrying UDP. Network routing reserves its assigned DNS and relay ports on its bridges. An upgraded listener on a reserved port stays closed with `port_busy` until moved. If listeners formerly used different addresses on one bridge and now conflict, both report `port_busy` until the conflict is resolved.

`allow` takes up to 64 distinct IPv4 addresses (normalized to `/32`) or masked IPv4 prefixes. For proxies and forwards an empty array admits each bridge's connected subnets. For Network routing, an empty array reserves each selected bridge exclusively among Network slots. A nonempty list applies to every selected bridge not in `whole`, with their number times `allow.length` capped at 256. Network slots can share a bridge only if all lists are nonempty and no prefix overlaps a prefix from another slot. A whole-network conflict returns `409 bridgeBusy` and takes precedence over `409 allowOverlap`. Reservations last until the runtime acknowledges removal.

`whole` names the `interfaces` a Network slot takes with every client whatever their subnets, beside the `allow` of its others: `{ "interfaces": ["br0","br20"], "allow": ["192.168.20.8/32"], "whole": ["br0"] }`. It follows the bridge as UniFi renumbers it, adds a subnet or takes its IPv4 away. Another slot can share such a bridge only for clients outside its current subnets, such as those behind a router there. Clients a renumbered bridge comes to cover stay with the slot that lists them. Reads return it in lexical order and omit it when empty or when `allow` is. Other kinds refuse it.

A proxy accepts HTTP and SOCKS5 on one TCP port. With `udp: true`, SOCKS5 UDP ASSOCIATE returns a separate UDP port for the lifetime of the control connection. A username and password each take up to 255 bytes. Omit the password on an edit to retain it for the same username. An empty username clears sign-in. Responses omit the password.

Proxies and forwards accept connections to any gateway IPv4 address on a ready bridge in the same slot. Peer admission still uses the arriving bridge.

Only proxies and forwards have `SlotView.endpoints`. Each `ListenerBridgeDTO` is `{ bridge, addresses, ready, errorCode? }`, one per selected bridge in `interfaces` order. `addresses` lists the bridge's IPv4 gateway addresses, or `[]` when missing. Before runtime readback the daemon uses discovery and reports `ready: false`. A working bridge can keep serving while another reports `port_busy`, `interface_down` or `listener_failed`. Check each row even when `runtime.errorCode` is null.

### Network routing

For `ingress.kind: "smartDns"`, Sidegate assigns the ports. The current Exit and a timed switch's return Exit can each be a server, a group, a source, All servers, Direct, Block or any route. A leaf Exit acts as the default with no rules. A non-Direct default covers unmatched public IPv4 destinations. IPv4 interception excludes gateway addresses, private networks and local bridge subnets.

Only Network routing slots have `SlotView.smartDns`. Its `SmartDNSDTO` is `{ dnsEnabled, ipEnabled, dnsReady, proxyReady, ipv6Bridge, ipv6Nat, ipv6Redirect, ipv6Blocked, contentFiltering, bridges }`.

`bridges` contains one `SmartDNSBridgeDTO` per selected bridge in `interfaces` order. Each row is `{ bridge, addresses, dnsReady, proxyReady, ipv6Bridge, ipv6Nat, ipv6Redirect, ipv6Blocked, contentFiltering, externalDns?, errorCode? }`. The address list follows the same rules as listener endpoints. A per-bridge error can coexist with a ready slot. Runtime errors include `interface_down`, `smart_dns_overlap` (reserved address range), `smart_dns_routing` (routing or redirect setup) and `smart_dns_pool` (FakeIP storage).

- `dnsEnabled` is true when a rule contains domain entries, inline or in a loaded list. `ipEnabled` is true for a non-Direct default or a non-Direct rule with IPv4 entries. Both reflect the configured Exit, including changes awaiting runtime verification.
- `dnsReady` means interception setup is verified. `proxyReady` means the relay policy is verified or no relay is needed. Each slot flag is true if any bridge reports it. `runtime.networkEstablished` follows `dnsReady`. Once both flags are true, `runtime.applied.kind` reports the default as `direct`, `block`, `up` with `appliedServer`, or `down` for a verified drop when no server is available.
- `ipv6Bridge` is true if any bridge has IPv6. `ipv6Nat` reports kernel support. The slot reports `ipv6Redirect` only with DNS enabled, at least one IPv6 bridge and active IPv6 DNS interception on every IPv6 bridge. On a bridge not taken whole whose subnets the IPv4 allow list only partly covers, or without IPv6 NAT, clients can use another IPv6 resolver.
- `ipv6Blocked` is true if any bridge rejects IPv6 fallback to `2000::/3` through non-bridge interfaces. This applies to each bridge taken whole when the default is non-Direct: it is in `whole`, or `allow` is empty or covers all of its subnets. Local and inter-bridge traffic is unaffected.
- `contentFiltering` is true on a bridge whose packets UniFi's own DNS filter redirects while DNS is enabled. UniFi's filter chains alone, or its filter on another bridge, don't set it. With DNS disabled it and `ipv6Redirect` are false.
- `externalDns` lists the IPv4 DNS servers a bridge's DHCP hands out besides the bridge's own addresses, whatever the Exit. Options for some hosts only don't count. It is absent if there are none or UniFi's DHCP configuration can't be read.

Plain Direct is inert. So is a route with a Direct default and either no rules or only Direct IP rules. Both interception flags are false. Once the runtime verifies that interception is off, both readiness flags are true and Direct is applied.

Network routing checks domain rules in route order at DNS time. The first match can block the lookup or return a synthetic IPv4 address (FakeIP). Connections to a FakeIP follow the domain rule even if an earlier IP rule matches the real address. The relay handles TCP and UDP except UDP/443, which it rejects. A connection to a real address follows the first matching IPv4 rule, then the default. On TCP ports 443 and 80, a domain rule above that one takes it if it matches the name in the TLS or HTTP request, unless that rule blocks the address: no name overrides an IP Block rule. An address whose own match is Direct never reaches the relay.

A Direct domain is mirrored when a later IP rule or the default could take its traffic off Direct. If the native answer would be intercepted, Sidegate returns a FakeIP and relays the connection through Direct. Native Direct answers can stay cached for up to 300 seconds. Relayed traffic terminates on the gateway, so UniFi forwarding policies may not see it.

### Timed switches

An edit of a slot sends exactly one of these, and anything else, a client's `at`, a return Exit, an unknown key or a field of another arm included, is `400 malformed`:

| Body | What it does |
|---|---|
| `{ "kind": "setIngress", "ingress": … }` | Replaces a proxy, forward or Network routing configuration of the same kind, preserving the Exit and timed switch |
| `{ "kind": "rename", "name": "…" }` | Renames the slot. Its Exit and any timed switch stay as they are |
| `{ "kind": "setExit", "exit": Exit, "duration": "always" }` | Puts the slot on `exit` for good, ending any timed switch |
| `{ "kind": "setExit", "exit": Exit, "duration": { "seconds": 3600 \| 14400 \| 86400 } }` | Puts the slot on `exit` for 1, 4 or 24 hours, then back. Another number of seconds is `422 malformed` |
| `{ "kind": "keep" }` | Makes the Exit a timed switch put the slot on its own for good |
| `{ "kind": "revertNow" }` | Ends a timed switch now, back on the Exit it would return to |

`revert` on a `SlotView` or an enabled `GatewayView` is `{ exit, at }` while a timed switch holds, `at` in RFC 3339 UTC, and null otherwise. The daemon sets `at` from its own clock when the edit lands. A timed switch returns to the Exit the slot is on for good: a second timed switch on top of one returns where the first would have, at the second's time. Picking that Exit, for any duration, goes back at once. Picking the Exit the slot is on, timed, starts the hold again toward the same return. No switch is timed to return where it already is. A rename, a keep, and a hold started again keep the slot's flows open and its owner's memory. Revert now, like the return at `at`, puts the slot back on its Exit for good, so the slot's route follows that Exit's owner, and a move to another server ends its open connections as any switch does. A return to the server the slot is on moves nothing. Keep and revert now of a slot with no timed switch change nothing and keep its `version`. A create (`If-None-Match: *`) makes a slot with no timed switch.

At `at` the daemon returns the slot as revert now would, in a commit of its own, also when it was down then: it returns before its first view. The slot's `version` moves, so an editor holding the one before gets `412`, and a `slot` event follows. The daemon restores the saved Exit even if it has no usable server. In that case UniFi OS falls back to WAN and other slots fail closed. A deleted slot never returns, and one made again at its ID has no timed switch. A resend under a key replays the first answer, its `at` included.

### Host capabilities

`api/state` always includes `host.capabilities`. Its optional metadata is `kernel` and `iptablesBackend` (`legacy` or `nf_tables`). The five required fields `base`, `policyRouting`, `network`, `vpnClient` and `gateway` each hold `{ supported, indeterminate?, missing? }`. The first two are installation requirements. IPv6 NAT is reported only in `smartDns` and its bridge rows.

- `supported: true` means the checks passed.
- `supported: false` with `indeterminate: true` means the probe is pending or could not finish. `missing` may list probe errors. The daemon keeps planning saved slots and allows creates.
- `supported: false` with `indeterminate` absent or false means a prerequisite in `missing` failed. The daemon omits affected slots from the runtime plan and reports `runtime.errorCode: "unsupported"`. Saved VPN Clients keep their UniFi IDs.

For a confirmed gap, Network and VPN Client slots allow rename and delete. The normal UniFi route check still applies to deletion. UniFi OS allows turning the exit off. Creates, other slot edits and any gateway write that leaves the exit on return `422 unsupported`. Proxy and Port forward remain available when optional features fail.

### Gateway services

`api/state` exposes `host` with `hostname`, `available`, `osStatus`, `interfaces` and `capabilities` even when Gateway services is off. `hostname` is the system name at daemon startup or an empty string if unavailable. The page also shows its own host and port to distinguish identically named sites. An enabled gateway appears once in `slots` with id `gateway` and ingress `{kind:"gateway",scope}`. The gateway control writes return a `GatewayView` with `enabled`, `scope`, `available` and `osStatus`, plus its route and runtime state while active. It always takes UniFi OS and Network: their users in `/etc/passwd` (`_apt`, `unifi`, `ulp-go`, `ucs-update`, `unifi-innerspace`, `unifi-homekit`, `unifi-directory`, `unifi-base`, `unifi-credential-server`) and `unifi-core.service` by UniFi OS's own `unifi-core` group, at a gid other than 0. `scope` and `available` are `{ protect, drive, access, talk, connect }`: the optional apps it takes besides, by their users, and the ones this gateway has installed, each by its unit (`unifi-protect.service` and so on) loaded in systemd, read with `unifi-core.service` in one `systemctl show -p Id -p LoadState`. `/etc/passwd` can't say which are installed: UniFi OS keeps every app's user whether it is or not. An app in `scope` that isn't installed takes nothing until it is. It isn't a VPN Client: it takes none of UniFi's, none of the eight slots, and only its own control can change it.

Its Exit is any but Block (`gatewayBlock`): Direct, a server, a group, a source, All servers or a route, whose rules may be Block. A route of it with no server up sends its traffic out the WAN, failing open, while `status` and `downReason` still say it is down; a Block rule still drops what it matches. Turning it on without `scope` takes no app. A `PUT` that only changes `scope` moves `version` and leaves the Exit, its selection and its timed switch as they are. A `PUT` with `exit` makes that Exit permanent and ends any timed switch, even on the same Exit. Turning it off removes it at once: the next on starts at the version after the last one, with a new Exit, scope and selection.

On a gateway with `unifi-core.service`, the exit puts unifi-core in UniFi OS's own `unifi-core` group through `/etc/systemd/system/unifi-core.service.d/90-sidegate.conf`, `Group=unifi-core` with `SupplementaryGroups=root`, and claims its connections by that group's gid, read from `/etc/group` on each pass. Nothing is added to `/etc/group`. The drop-in is written and loaded (`daemon-reload`) before a `PUT` that leaves the exit on is taken, so sending one again while on puts back a drop-in that went missing; a load that fails takes it away again and answers `503 unavailable`, committing nothing. Once the controller has answered a `PUT`, the drop-in goes (and systemd reloads) unless the exit as committed is on, a refused write included. A client that leaves mid-`PUT` changes none of this: the write runs to the controller's answer and settles the drop-in on it, so a resend under the key replays an answer the drop-in agrees with. At startup the daemon removes any stale drop-in while the exit is off and reloads systemd if needed. unifi-core is never restarted for it but by `POST api/host/restart-os`. `osStatus` is `inactive` while the exit is off or the gateway has no `unifi-core.service`, `missing` while the drop-in isn't in place as written or systemd hasn't loaded it, `restartRequired` while unifi-core still runs in another group, and `active` once its main process runs in the `unifi-core` gid. A `PUT`'s answer, and the view at its revision, show the read taken once the drop-in was in place, so turning the exit on shows `restartRequired` at once. The daemon checks after writes and every 30 seconds while the exit is on.

### What a slot uses

One rule covers groups, sources, routes and lists, and the Exit a timed switch returns to counts as one a route uses. A `DELETE` of a group a route uses is `409 referenced`, and so is a `DELETE` of a list a rule refers to, of a route a slot is on or returns to, and of a source when a route's Exit is the source, one of its servers, a group the delete would remove, or All servers when the delete would take the last server it would use. The message names the slots, and each rule by its route and place, and the refusal's `usedBy` lists them, `{ "kind": "slotRevert", "slot": "…" }` for a timed switch's return included. `usedBy` on each lists the routes before the delete is asked, as a `UsageRef`, `{ "kind": "slot", "slot": "…" }` for a slot's leaf Exit, `{ "kind": "slotRevert", "slot": "…" }` for the Exit a slot's timed switch returns to, or `{ "kind": "route", "route": "…", "rule": "…" }` for a route's rule, with a null `rule` for its default, and `{ "kind": "gateway" }` or `{ "kind": "gatewayRevert" }` for the Gateway services exit's own Exit or the one its timed switch returns to, which a refusal's message names as Gateway services: on a group, the routes whose Exit is the group; on a list, the rules that refer to it; on a source, every route its delete would be refused for, so the page draws each as a row to repoint. A source's `resolved` is its present servers the core hasn't refused. A source's `removes` names the groups its delete would remove with it. Deleting a source leaves its servers as tombstones that keep their `label`, `name`, `country`, `protocol` and `transport`, so history still names them, and nothing they were reached by. The 2xx says the delete landed. What it removed leaves state.db's free space then, or, when a page read in progress or a full disk holds that up, within a minute of it clearing. A tombstone leaves `api/servers` once it was deleted longer ago than `analyticsRetentionDays`, with no result since, no sample analytics can still show, and nothing else still names it. It rewrites the groups that name it and removes one whose sources condition named only it, because an unset condition means any source, and one that is `"box": "ticked"` alone and loses all its ticks. A `PUT` of a group naming a source that is gone drops that source, and a rule left with none is `422`, so the owner chooses. An Exit naming a missing group or a tombstoned server is `422`.

## Events

`api/events` is a stream of `id:` and `data:` frames, where the data is a `ChangeEvent`. A stream quiet for 15 s gets `event: keepalive` with `data: {}`, so reverse proxies and tunnels keep it open, and a page that hears nothing for longer knows the stream is dead. The `kind` field identifies which reads went stale. The kinds are `slot`, `state`, `switch`, `source`, `group`, `list` (including feed fetch outcomes), `route`, `builtIn`, `catalogue`, `settings`, `analytics` and `host` (including `osStatus`, `available`, `interfaces` and `capabilities`). An unknown kind makes the page fetch everything again.

Each state publication sends at most one event per kind. A `slot` or `source` ID is a hint when a single item changed. The `state` event refreshes `api/state` for changes outside the individual sections, including WAN transitions and UniFi status, even when the intent revision is unchanged.

The page runs its own retry: a stream that fails, hasn't opened in 10 s or says nothing for 40 s is closed, and a new one opens after a wait that doubles up to 30 s. After any failure it fetches everything again when the next connection opens, so it doesn't rely on `Last-Event-ID`. The first stream's opening makes it read `api/state` once more, for a change made since its first read. An event that finds a read it made stale still out leaves that read to land, and one more follows it.
