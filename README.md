# tmarlog

**My personal strength-training log — a mobile-first, offline-capable PWA built with Expo / React Native, synced across devices through a small Go + PocketBase backend.**

> 🚧 **Proof of concept, under active development.** Core logging works and I use it at the gym; expect rough edges and frequent changes.

**▶ Live: [tmarlog.codeby.pro](https://tmarlog.codeby.pro)**. Open it on your phone and add it to the home screen to use it like a native app. The journal needs an account, and sign-up is closed for now (accounts are created by the server's administrator), so to try it yourself, run it locally: see [Getting started](#getting-started). The UI is currently in Polish (English localisation is on the roadmap).

<p>
  <img src="docs/screenshot-week.png" width="300" alt="A squat with ramp-up sets, two working sets and a drop set, each with totals and last week's numbers" />
  &nbsp;&nbsp;
  <img src="docs/screenshot-options.png" width="300" alt="A cluster-set bench press (3×(1+1+1+1+1), 30 s rest) and a per-side, per-hand DB box step-up" />
  &nbsp;&nbsp;
  <img src="docs/screenshot-copy.png" width="300" alt="Starting a new week: copy the previous week or a single day" />
</p>

## Why

Gym-tracking apps tend to be either bloated or built around rigid programmes. I wanted something that matches how I actually train: the same weekly split, progressing load and reps week over week, with ramp-up sets, working sets and drop sets. Effort targets (RPE/RIR) live in my coach's plan, so the log records only what was lifted. And it had to work in a basement gym with no signal.

The name is a nod to my coach: **t**rener **Mar**ian **log**.

## What it does

- **Weekly structure:** navigate by ISO week and switch between Monday and Sunday. Days with entries are marked.
- **Exercises:** each exercise is an ordered list of set blocks (weight, sets, reps). A block is a **ramp-up**, a **working set** or a **drop set**. A new block starts as a working set. Tapping its label changes the type and moves the block to its natural place (ramps first, drops last), and blocks can be dragged into any order.
- **Unilateral work and dumbbells:** mark an exercise as *per side* and/or *per hand* and enter the numbers for one side. A DB box step-up with 20 kg in each hand and 5 reps per leg reads `2×20 kg · 3×5|5`.
- **Cluster sets:** enter the mini-sets per set and the rest between them. A bench press of three sets of five singles with 30 s rest reads `3×(1+1+1+1+1) · 30s`.
- **Totals at a glance:** every block shows the total load, reps per set and reps across all sets. For example, `łącznie: 40 kg · 10 powt./serię · 30 powt.`, or `1+1+1+1+1 powt./serię` for a cluster.
- **Progressive overload in one tap:** start a new week by copying the whole previous week or a single day, then just adjust the numbers.
- **Copy a day anywhere:** copy the current day onto any day of any week. If the target day already has exercises, choose whether to replace them or append the copied ones.
- **"Last time" hints:** every block shows what you did in the previous week for the same exercise, so you know what to beat.
- **Accounts and sync:** log in with e-mail and password, and the log is the same on the phone and the computer. Changes sync automatically in the background.
- **Offline-first:** works without network after the first visit. Edits made offline are kept on the device and sent when the connection is back.
- **Conflicts are your call:** if the same day was changed on two devices, the app shows both versions side by side and you pick one. The other one is kept on the device.
- **Backup:** export the whole log from the server as JSON, and import a backup back. Days missing on the server are added; days that differ are left alone unless you choose to overwrite them.

## How sync works

- **The server holds the log; each device keeps a window of it.** A device stores the current and next week, the 8 weeks before, the last week with training before those (for the "last time" hints and copying a week) and up to 20 recently opened older weeks. Older weeks are downloaded when you open them. Days with changes not yet on the server are never dropped.
- **One record per day.** The server stores each training day as a JSON document with a random **version** id that changes on every write.
- **Push, then pull.** Edited days are uploaded with the version they were based on (`PUT /api/sync/days/{date}`). If the server's version has moved on, it answers `409` with its copy: identical content is simply adopted, different content becomes a conflict for the user to resolve. Then the app sends the versions it has for its window (`POST /api/sync/pull`) and the server returns only the days that differ.
- **When:** on start and login, 3 s after an edit, when the app returns to the foreground (at most every 30 s), when the network comes back, when you open a week outside the window, and on the ↻ button. Failures retry with a growing delay.
- **The device belongs to one account.** Logging out deletes the log from the device (after a last sync, with a warning if something could not be sent). If the session expires, the log stays usable and unsent changes go up after logging in again.
- **Only the sync API touches the data.** The `day_logs` collection is closed to PocketBase's generic REST API; the custom endpoints always scope queries to the logged-in user.

## Engineering notes

A few decisions I'd point a reviewer to:

- **One codebase, two targets.** Built with Expo + `react-native-web`. The same components run as a PWA today and can ship as a native iOS/Android app via EAS without a rewrite.
- **Offline-first by design, not by accident.** A hand-written service worker (`public/sw.js`) caches the app shell. It parses `index.html` at install time so the hashed JS bundle is cached on the *first* visit, not the second. Navigations are network-first, so a new deploy is picked up as soon as the device is online, and stale bundles are evicted.
- **Simple data model that maps cleanly to the server.** On the device the log is a document keyed by the week's Monday (`weeks["2026-10-12"].days[0] = Exercise[]`); on the server it is one row per calendar date. The two meet at a `YYYY-MM-DD` key, so the client did not need reshaping for sync. Exercises have client-generated IDs, and the format is versioned with a migration path. Schema v2 stores each exercise as `groups[]`, where each group has a `kind` (`ramp` / `work` / `drop`), plus optional `perSide`, `perHand`, `cluster`, `clusters` and `restSec` fields. v1 data (`main` + `drops[]`, with RPE/RIR) is migrated automatically, so old backups still import, and unreadable data is kept under a separate key instead of being overwritten.
- **A backend that stays small.** [PocketBase](https://pocketbase.io) is used as a Go library, with the version pinned: it provides accounts, password reset, rate limiting, backups and SQLite (WAL), and the app adds four endpoints and schema migrations in Go. The sync API does not depend on PocketBase's own REST conventions, so the server could be replaced (e.g. by PostgreSQL behind another framework) without changing the client.
- **Sync logic you can test without a network.** The bookkeeping (what to upload, how to apply a pull, conflicts, which weeks to keep) is pure functions in `src/syncLogic.ts`, covered by `node --test`. `src/sync.ts` only schedules requests and wires the results in. The server's endpoints are covered by Go tests on a temporary database.
- **Separation of concerns.** Pure domain logic lives in `src/model.ts`: copying weeks, finding the previous result, formatting. Date maths is in `src/dates.ts` and persistence in `src/storage.ts`, so the UI components stay thin.
- **Production-grade static hosting.** nginx behind Cloudflare (Full-strict TLS with a per-host origin certificate). Per-path cache policy: immutable hashed bundles, revalidated `index.html` / manifest, and a service worker that is never cached.

## Tech stack

TypeScript · React Native · Expo (SDK 57) · react-native-web · AsyncStorage · Service Worker / Web App Manifest · Go · PocketBase · SQLite · nginx · systemd · Cloudflare · GitHub Actions

## Getting started

Requires Node.js 20+ and, for the backend, Go (version in `server/go.mod`).

**Backend** (PocketBase on `http://127.0.0.1:8090`, data in `server/pb_data/`):

```bash
cd server
go run . serve                              # applies migrations, starts the API
go run . superuser upsert you@example.com <password>
```

Open the dashboard at `http://127.0.0.1:8090/_/`, log in as the superuser and add an account for the app under **Collections → users → New record**. Without SMTP configured the backend sends no e-mail at all (it only logs what it would have sent), so the password reset e-mail needs SMTP set in the dashboard.

**App:**

```bash
cp .env.example .env.local  # points the app at the local backend
npm install
npx expo start --web        # dev server in the browser
npx expo start              # native, via Expo Go (set EXPO_PUBLIC_API_URL to your computer's LAN address)
```

**Checks** (the same run in CI):

```bash
npm run lint && npm run typecheck && npm test
cd server && gofmt -l . && go vet ./... && go test ./...
```

## Deployment

The PWA and the API share one domain: nginx serves the static app and forwards `/api/` to the backend on localhost.

```bash
npm run build:web           # static build into ./dist (ignores .env files, so the app uses its own origin)
rsync -av --delete dist/ <server>:/var/www/<site>/
```

The backend is a single static binary run by systemd. [`server/deploy/README.md`](server/deploy/README.md) is a step-by-step guide to self-hosting it: build, systemd unit, nginx snippets with rate limits, dashboard over an SSH tunnel, SMTP, and daily backups with an off-site copy. The service worker requires HTTPS (or `localhost`).

## Project structure

```
App.tsx                 screen: week/day navigation, copy flows, login gate
src/model.ts            data types and domain logic
src/ExerciseCard.tsx    exercise card: per-side / per-hand / cluster toggles, typed set blocks, drag to reorder
src/CopyDaySheet.tsx    "copy this day to…" picker (any week, any day)
src/dates.ts            ISO weeks, Monday-keyed week helpers, calendar dates
src/storage.ts          useDb hook: load / persist / migrate the device's copy
src/api.ts              PocketBase client and login
src/sync.ts             sync engine: scheduling, push / pull, week downloads
src/syncLogic.ts        pure sync bookkeeping (tested)
src/backup.ts           backup file <-> synced days (tested)
src/AccountSheet.tsx    login, account panel, backup export / import
src/ConflictSheet.tsx   pick a version for days changed on two devices
src/SyncButton.tsx      sync status and ↻ in the header
server/                 Go backend: PocketBase + sync and backup endpoints, migrations, tests
server/deploy/          systemd, nginx and backup files, self-hosting guide
public/                 manifest, service worker, icons, HTML template, password reset page
docs/                   screenshots
```

## Roadmap

- [x] Accounts and sync across devices: Go + PocketBase backend, offline queue, conflict resolution, backups through the server
- [ ] Sign in with Google and Apple
- [ ] Live updates between open devices (server-sent events) and open sign-up
- [ ] Progress charts per exercise (estimated 1RM from weight × reps, weekly volume)
- [ ] Exercise name autocomplete and reordering
- [ ] Quick ±2.5 kg / ±1 rep controls
- [ ] English localisation
- [ ] Native build for iOS / Android via EAS

## License

[MIT](LICENSE) © 2026 Mariusz Mikołajczak

## About me

I'm **Mariusz Mikołajczak**, a senior Ruby on Rails developer from Wrocław, Poland. I work end to end: feature design, PostgreSQL performance, Rails upgrades, releases and infrastructure. tmarlog is a side project where I'm stretching into TypeScript and React Native and building something I use every week.

📫 mariusz [at] codeby [dot] pl · [codeby.pl](https://codeby.pl)