# Release process

## Cutting a release

A tag is `vX.Y.Z` for a stable release or `vX.Y.Z-rc.N` for a release candidate of it. Each number is `0` or has no leading zero and at most nine digits; [release-version.sh](../scripts/release-version.sh) holds that rule and orders `vX.Y.Z-rc.N` by `N`, below `vX.Y.Z`.

1. Run `scripts/quick.sh full` and the relevant [lab checks](../lab/README.md#checks) against the commit you tag.
2. Push the branch first, then wait for green branch CI and tag through [release-tag.sh](../scripts/release-tag.sh):

   ```sh
   git push origin main            # or the release branch vX.Y, for a candidate
   scripts/release-tag.sh vX.Y.Z   # or vX.Y.Z-rc.N
   ```

   A stable release must be an ancestor of `origin/main`. A candidate must be an ancestor of `origin/main` or of its release branch `origin/vX.Y`, so a fix can be tried on an older line without landing on `main` first.
3. [release.yml](../.github/workflows/release.yml) runs CI, unless a branch push's CI already passed on the tag's commit on `main` or its `vX.Y` line ([release-ci.sh](../scripts/release-ci.sh)): it waits out one still running, and refuses the tag if that run failed. Then the `build` job validates the tag, checks its branch, builds the `linux/arm64` bundle and checks every asset, with a token that can only read. The `release` job takes those files, runs none of them, creates a draft release, and publishes it. A stable release becomes Latest when it is higher than every published stable release. A candidate is published as a prerelease and never becomes Latest.
4. The workflow then points the `rc` channel at the highest published release (see below).
5. If the workflow fails before publishing, re-run it — the Publish step replaces any leftover draft. Never reuse a published tag; cut a new patch release or a new candidate instead.

The workflow refuses, before building anything, a malformed tag, a tag already published, and a candidate whose stable release `vX.Y.Z` is already published. Tags publish one at a time, and each is checked again when its turn comes, so what was published while it was built can refuse it or keep Latest. A candidate below a published stable release, such as `v0.5.1-rc.1` from the release branch `v0.5` after `v0.6.0`, is allowed; it is published but the channel stays on the higher release.

Both kinds carry the same assets. Their notes install that release's own `install.sh` (`download/vX.Y.Z[-rc.N]/install.sh`), never Latest's, so a candidate's notes install the candidate and an old release's notes keep installing that release.

After publishing, verify that the release contains the tarball, `sidegate.json`, `SHA256SUMS`, `install.sh` and `XRAY-LICENSE`, and that a gateway upgrades cleanly from **Settings → Updates**.

### The rc channel

The orphan branch `rc` holds only `sidegate.json`, copied byte for byte from the highest published release, stable or candidate. Its history starts with a root commit independent of `main`. Protect `rc` with a branch ruleset that blocks deletion and force pushes and allows the workflow to create the branch and push fast-forward updates.

A gateway that takes candidates reads `/OWNER/REPO/releases/latest/download/sidegate.json` and `/OWNER/REPO/raw/refs/heads/rc/sidegate.json` concurrently and offers the higher version. If one returns 404, the other valid manifest suffices. Other failures fail the check. Gateways on stable read Latest alone. GitHub's CDN can briefly serve the previous manifest or a cached 404 after a push, so a newly published or withdrawn candidate may take time to appear or disappear.

After each release, the workflow's `channel` job runs [release-channel.sh](../scripts/release-channel.sh) in its own concurrency group. It fetches the current branch before listing all releases, considers only candidates published as prereleases and stable versions published as stable, then checks the winner's manifest and `SHA256SUMS`. If the tree already matches, it writes nothing. Otherwise it pushes a commit whose only parent is the observed tip and verifies the remote ref. If another publisher wins, the job fetches and picks the winner afresh, making up to three attempts in all.

### Pointing the channel again

Choose **Actions → release → Run workflow** on `main`. This runs only the `channel` job, takes no version input and builds or publishes no release. A dispatch from another branch stops before checkout.

- **After a failed channel job**, fix the reported problem and re-run just the failed job, or use **Run workflow**. The next release's channel job also recomputes the branch. Check the tip on GitHub first if the raw URL still shows the previous version, then allow time for the CDN to catch up.
- **To withdraw a candidate**, delete its release, keep its version tag and use **Run workflow** on `main`.

  ```sh
  gh release delete vX.Y.Z-rc.N --yes   # without --cleanup-tag
  ```

  The next commit on `rc` points to the highest remaining release. If none remain, the job commits an empty tree so the raw URL returns 404. If the branch has never existed, it waits for the first release. Never re-run the withdrawn tag's own workflow, which would publish it again. Gateways that installed the candidate keep it until a higher version reaches them. Ship the fix as the next candidate or the stable release. For a faulty stable release, cut a new patch release.

## Compatibility contract

The user command is `sidegate`. Each installed release and recovery directory gives it a relative link to `sidegated`, the executable used by systemd. Keep the archive members `sidegated` and `xray` unchanged. The v0.3.0 updater rejects renamed or extra files.

Because the installed `sidegated` starts an update and the new bundle's `sidegated` performs the switch (and writes rollback state the old binary may have to read), every release must preserve:

- **Releases URL.** Keep the original releases URL reachable and unchanged in `release.yml`'s `RELEASES` variable, or in-place updates break.
- **Release assets.** Keep `latest/download/sidegate.json` (`version`, `bundle`, `size`, `sha256`, `core`, ≤ 64 KiB), `download/vX.Y.Z/sidegate-vX.Y.Z-arm64.tar.gz` (and `vX.Y.Z-rc.N`'s alike) containing only `sidegated` and `xray` (≤ 256 MiB), `install.sh`, and `SHA256SUMS` with exactly one line for the bundle.
- **The rc branch.** Keep `raw/refs/heads/rc/sidegate.json` reachable relative to the repository root whenever a release is published. Preserve its branch history and the same manifest format and limits as Latest. Bundles always come from the versioned release.
- **CLI contract:**
  - `version` prints the version and releases URL on two lines.
  - `upgrade --data-dir DIR --bundle FILE --yes --lock-fd 3 --expect RELEASE --restarts-core=yes|no --outcome FILE`, writing `{outcome, message}` (`landed`, `landedWithError`, `refused`, `rolledBack`, `putBackFailed`, `busy`, `moved`, or `planChanged`).
  - `recover --data-dir DIR --yes`, `settle-update --data-dir DIR`, `serve --data-dir DIR`, `close-gates --run-dir DIR`, `dns-failopen --run-dir DIR`, and `update --yes`.
- **Systemd units & files.** `sidegated.service`, `sidegate-wan-guard.service` with `wan-guard` and `wan-guard6`, `sidegate-core.service`, `sidegate-update`; `ExecStartPre`/`ExecStart` recovery wiring; `rollback/` layout (`sidegated`, `record.json`, `state.db`, `answered`, `started`); `update/attempt.json` and `update/<attempt>/outcome.json`; `/data/sidegate` and `/run/sidegate-lifecycle.lock`.
- **HTTP responses.** `release` in `api/session` and backwards-compatible schemas for `api/session` and `api/update` (older open tabs reject unknown fields or enum values).
- **Database schemas.** `state.db` upgrades from every schema since v0.3.0's, including those of candidates and dev builds. The released ones are 21 (v0.3.0), 24 (v0.4.0), and 30 (v0.5.0); 22–23 drop pairing state. A new schema must include a migration from the one before it. `metrics.db` moves corrupt or mismatched schema files aside to `metrics.db.bad` and recreates them.
