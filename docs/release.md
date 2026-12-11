# Release process

## Cutting a release

1. Run `scripts/quick.sh` and the relevant [lab checks](../lab/README.md#checks) against `main`.
2. Push `main` first (the release workflow refuses a tag that isn't an ancestor of `origin/main`), then push one semver tag strictly greater than the current Latest (no leading zeros):

   ```sh
   git push origin main
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```

3. [release.yml](../.github/workflows/release.yml) runs CI, validates the tag, builds the `linux/arm64` bundle, checks every asset, creates a draft release, and publishes it as Latest when higher than all existing releases.
4. If the workflow fails before publishing, re-run it — the Publish step replaces any leftover draft. Never reuse a published tag; cut a new patch release instead.

After publishing, verify that the release contains the tarball, `sidegate.json`, `SHA256SUMS`, `install.sh`, and `XRAY-LICENSE`, and that a gateway upgrades cleanly from **Settings → Updates**. (Upgrading from `v0.1.0` to `v0.2.0` requires a [clean install](operate.md#upgrading-from-v010).)

## Compatibility contract

Because the installed `sidegated` starts an update and the new bundle's `sidegated` performs the switch (and writes rollback state the old binary may have to read), every release must preserve:

- **Releases URL.** Keep the original releases URL reachable and unchanged in `release.yml`'s `RELEASES` variable, or in-place updates break.
- **Release assets.** `latest/download/sidegate.json` (`version`, `bundle`, `size`, `sha256`, `core`, ≤ 64 KiB), `download/vX.Y.Z/sidegate-vX.Y.Z-arm64.tar.gz` containing only `sidegated` and `xray` (≤ 256 MiB), `install.sh`, and `SHA256SUMS`.
- **CLI contract:**
  - `version` prints the version and releases URL on two lines.
  - `upgrade --data-dir DIR --bundle FILE --yes --lock-fd 3 --expect RELEASE --restarts-core=yes|no --outcome FILE`, writing `{outcome, message}` (`landed`, `landedWithError`, `refused`, `rolledBack`, `putBackFailed`, `busy`, `moved`, or `planChanged`).
  - `recover --data-dir DIR --yes`, `settle-update --data-dir DIR`, `serve --data-dir DIR`, `close-gates --run-dir DIR`, and `update --yes`.
- **Systemd units & files.** `sidegated.service`, `sidegate-core.service`, `sidegate-update`; `ExecStartPre`/`ExecStart` recovery wiring; `rollback/` layout (`sidegated`, `record.json`, `state.db`, `answered`, `started`); `update/attempt.json` and `update/<attempt>/outcome.json`; `/data/sidegate` and `/run/sidegate-lifecycle.lock`.
- **HTTP responses.** `release` in `api/session` and backwards-compatible schemas for `api/session` and `api/update` (older open tabs reject unknown fields or enum values).
- **Database schemas.** `state.db` is at schema 20 (clean install from `v0.1.0`'s schema 15; future bumps must include a migration). `metrics.db` moves corrupt or mismatched schema files aside to `metrics.db.bad` and recreates them.
