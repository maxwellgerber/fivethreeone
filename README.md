# Five Three One

A 5/3/1 Forever training log that runs as an installable web app on your phone. Everything lives in your browser's storage and works offline; behind the Cloudflare Worker it also syncs between your devices, and you can export a JSON backup any time.

## What it does

- Program engine for 5/3/1 Forever: leader/anchor phases, 5s PRO or PR sets, FSL / SSL / BBB supplemental, 7th-week deload or TM test, per-cycle TM increments, warm-ups, rounding, plate math.
- A "?" on each main lift opens setup, execution and common-fault cues for that lift.
- Joker sets: in any PR-set phase (unless turned off on the phase), once the PR set hits its target, the lift offers a joker set (5% of TM above the top set, same reps), one at a time, with a way to remove it if it was a mistake.
- Gym logging built for one thumb: tap a set to log it (a 5×5 supplemental block is one row you tap five times), PR/TM-test sets open a rep stepper with a "reps to beat your best e1RM" hint, a rest timer starts automatically (3:00 main / 1:30 supplemental / 1:00 assistance by default) with sound and vibration, and the screen stays awake.
- Assistance tracked against the phase's push / pull / single-leg-core rep targets, with suggestions: what you did last time on this day of the split, then movements that pair with today's main lifts, each prefilled from your most recent set of it.
- History with edit-as-text in the same shorthand as a notebook (`Squat 225x5, 175x5x5`), rep PRs, e1RM chart per lift, weekly tonnage.
- Import: paste freeform notes (years are inferred from date order) or restore a JSON backup.
- Sync: when served by the Worker, every change is pushed to a per-user KV document and pulled on launch and when the app returns to the foreground. Conflicts merge per workout (newest edit wins, deletes are tombstoned); program and settings are last-writer-wins. Status and a "Sync now" link live under Program → Your data.

## Develop

React 19 + TypeScript, bundled by esbuild (no framework CLI). Pure logic lives in plain modules and is unit-tested with Node's built-in runner; React only owns rendering and per-sheet UI state.

```
src/engine.ts        5/3/1 math: percentages, TM, e1RM, plates, phase/cycle/week/day position
src/model.ts         types + defaults
src/notesImport.ts   freeform notes -> workouts ("Squat 225x5, 175x5x5", years inferred)
src/workoutText.ts   workouts -> notebook text, summaries
src/stats.ts         PRs, e1RM series, tonnage
src/assist.ts        assistance suggestions (last time on this day + pairings for today's lifts)
src/cues.ts          technique cues per main lift
src/store.ts         IndexedDB persistence, JSON export/import, seed history
src/merge.ts         conflict-free merge of two app states (sync); tombstones expire after a year
src/sync.ts          sync client (pull on boot/foreground, debounced push, 409 -> merge -> retry); createSyncClient(deps) is unit-tested with a fake server
src/app/             React shell: store context (commit/replace), sheet, toast, rest timer, sync status, wake lock
src/components/      Stepper, Field, NumInput
src/screens/         Today, History, Progress, Program
worker/index.ts      Cloudflare Worker: login, static assets, /api/state
worker/oidc.ts       OpenID Connect client: discovery, PKCE, private_key_jwt, ID token verification
```

State changes go through `commit(mutator)` from `useStore()`: the mutator runs on a structured clone, the result is persisted (debounced) and queued for sync.

```
npm install          # react, esbuild, typescript, wrangler
npm test             # engine, importer and sync-merge tests (node --test)
npm run typecheck    # app + worker
npm run build        # -> dist/
npm run build:deploy # embeds public-history.json (no longer deployed: it would seed every new account)
npm run build:seeded # same, plus dist/single.html for previews
npm run serve        # preview on http://localhost:3000
```

History in `public-history.json` was embedded by the deploy build and folded into each device's state on first load (by workout id, skipping anything you have since deleted), then synced like any other change. It is now in the `maxwell` account, and CI deploys the plain build so new accounts start empty; `build:deploy` / `build:seeded` still embed it for previews. `tools/import-notes.ts` converts a notes file to that JSON:

```
npm run import-notes -- notes.txt public-history.json
```

## Deploy to Cloudflare Workers

The Worker in `worker/index.ts` serves `dist/` as static assets and gates everything behind a login (cookie session, HMAC-signed, 30 days). Sign-in is OpenID Connect when `OIDC_ISSUER` is set, otherwise a single username/password from env vars (below).

```
npm install
npx wrangler login
npx wrangler kv namespace create SYNC    # paste the id into wrangler.toml [[kv_namespaces]]
npx wrangler secret put AUTH_PASS        # the login password
npx wrangler secret put SESSION_SECRET   # openssl rand -hex 32
npm run deploy                           # builds dist/ then wrangler deploy
```

Until both secrets exist the deployed Worker answers every request with a plain-text 503 that names what is missing. Secrets survive redeploys, so this is a one-time step per Worker.

### Sign in with OpenID Connect

`worker/oidc.ts` is a dependency-free relying party: authorization code flow with PKCE (S256), `state` and `nonce` in a 10-minute signed cookie, endpoints from the issuer's discovery document, and ID tokens verified against the issuer's JWKS (RS/PS/ES/EdDSA; `none` and HS* refused; `iss`, `aud`/`azp`, `exp`, `nonce` checked). Subjects listed in `OIDC_USERS` map to a local user name, so the KV sync key (`state:maxwell`) doesn't depend on the provider. With `OIDC_OPEN_SIGNUP = "true"` anyone else the provider signs in gets their own empty account keyed `state:oidc-<sub>` (the `oidc-` prefix is reserved, so an unlisted sub can never land on a mapped account); without it they are refused. Sign out (Program → Your data) pushes pending changes, then clears this device's copy, so the next person to sign in on the same phone starts from their own account.

Register the client at your provider with:

| Setting | Value |
| --- | --- |
| Redirect URI | `https://<host>/auth/callback` (one per host you sign in on) |
| Grant / response type | `authorization_code` / `code`, PKCE S256 |
| Token endpoint auth | `private_key_jwt`, ES256 |
| JWKS URI | `https://<host>/.well-known/jwks.json` |

Then configure the Worker:

```
node -e "crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign']).then(k=>crypto.subtle.exportKey('jwk',k.privateKey)).then(j=>console.log(JSON.stringify({...j,key_ops:undefined,ext:undefined,kid:new Date().toISOString().slice(0,10),alg:'ES256'})))" \
  | npx wrangler secret put OIDC_CLIENT_PRIVATE_JWK
# wrangler.toml [vars]: OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_USERS = "<your sub>=maxwell"
```

The client assertion is signed with that key (`iss` = `sub` = client id, `aud` = token endpoint, 60 s). A provider that only does client secrets works too: set `OIDC_CLIENT_SECRET` instead (`client_secret_basic`, or `_post` if that's all discovery lists). With OIDC on, `AUTH_PASS` is no longer read and `/login` redirects straight to the provider. A sign-in from an unlisted subject shows its `sub` on the error page, which is the easiest way to find the value for `OIDC_USERS`.

### Sync API

`worker/index.ts` exposes one document per signed-in user in the `SYNC` KV namespace:

| Route | Behaviour |
| --- | --- |
| `GET /api/state` | `{ rev, updatedAt, state }`, or 404 `{ rev: 0 }` before the first push |
| `PUT /api/state` | body `{ baseRev, state }`; 200 `{ rev }` on success, 409 with the current document if `baseRev` is stale |
| `DELETE /api/state` | wipe the server copy |

The client (`src/sync.ts`) merges a 409 with `src/merge.ts` and retries, so two devices editing at once converge without losing either side's work.

## CI/CD

`.github/workflows/ci.yml` runs tests, typechecks and the build on every push and pull request. Pushes to `main` then deploy with `wrangler deploy`; that job needs two repository secrets (Settings → Secrets → Actions), ideally scoped to a `production` environment:

- `CLOUDFLARE_API_TOKEN`: an API token with the "Edit Cloudflare Workers" template plus Workers KV Storage: Edit.
- `CLOUDFLARE_ACCOUNT_ID`: from the Workers overview page in the dashboard.

The deploy also needs the real KV namespace id in `wrangler.toml`; `wrangler dev` runs fine against the placeholder.

`AUTH_USER` lives in `wrangler.toml` (`maxwell`). For local dev, `.dev.vars` holds the two secrets and `npm run dev` runs the Worker at http://localhost:8787.

Then open the workers.dev URL (or a custom domain) in Safari on iOS, sign in, Share → Add to Home Screen. The service worker makes it work offline after the first load; `/login`, `/logout` and `/whoami` are never cached.

Data is stored in IndexedDB for the origin you load it from and mirrored to KV through the Worker, so a fresh device picks up your history after signing in. Export a backup from Program → Your data before moving hosts.
