# sidegate relay on Cloudflare Workers

The remote-access relay as a Worker, with one SQLite-backed Durable Object per gateway. It runs on the Free plan and speaks the same protocol as `sidegate-relay`. Trust model and pairing: [docs/operate.md](../../docs/operate.md#remote-access).

## Deploy

Needs Node 22+ and a Cloudflare account.

```sh
cd relay/cloudflare
npm install
npx wrangler login
npx wrangler secret put RELAY_SECRET   # the secret Settings → Remote access generated, at least 32 characters
npx wrangler deploy
```

`wrangler deploy` prints the Worker's `https://sidegate-relay.<account>.workers.dev` address. Enter it as the **Relay URL** in Settings. Without `RELAY_SECRET` every request answers `503`.

- **Custom domain.** Add one under the Worker's **Settings → Domains & Routes** in the Cloudflare dashboard and use that address instead. It also helps where `*.workers.dev` is blocked.
- **New secret.** Run `wrangler secret put RELAY_SECRET` again, then save the same secret in Settings. Open pairing links stop working, and every browser needs a new pairing link.
- **Versions.** `MIN_VERSION` in `wrangler.jsonc` is the oldest gateway release the relay serves the app for. It fetches each release's `remote*` files from `RELEASES_BASE`.

## Develop

```sh
cp .dev.vars.example .dev.vars   # set RELAY_SECRET
npx wrangler dev
```

`src/launcher.ts` is generated from `internal/relay/launcher` by `node scripts/sync-launcher.mjs`; the tests fail while the two differ.
