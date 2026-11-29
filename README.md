# tmarlog

**My personal strength-training log — a mobile-first, offline-capable PWA built with Expo / React Native.**

> 🚧 **Proof of concept, under active development.** Core logging works and I use it at the gym; expect rough edges and frequent changes.

**▶ Live demo: [tmarlog.codeby.pro](https://tmarlog.codeby.pro)**. Open it on your phone and add it to the home screen to use it like a native app. Data stays in your browser, so feel free to experiment. The UI is currently in Polish (English localisation is on the roadmap).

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
- **Offline-first:** works without network after the first visit, and all data is stored on the device.
- **Backup:** export and import the whole log as JSON.

## Engineering notes

A few decisions I'd point a reviewer to:

- **One codebase, two targets.** Built with Expo + `react-native-web`. The same components run as a PWA today and can ship as a native iOS/Android app via EAS without a rewrite.
- **Offline-first by design, not by accident.** A hand-written service worker (`public/sw.js`) caches the app shell. It parses `index.html` at install time so the hashed JS bundle is cached on the *first* visit, not the second. Navigations are network-first, so a new deploy is picked up as soon as the device is online, and stale bundles are evicted.
- **Simple, sync-ready data model.** The whole log is a document keyed by the week's Monday (`weeks["2026-10-12"].days[0] = Exercise[]`). It has client-generated IDs and versioned storage with a migration path. Schema v2 stores each exercise as `groups[]`, where each group has a `kind` (`ramp` / `work` / `drop`), plus optional `perSide`, `perHand`, `cluster`, `clusters` and `restSec` fields. On load and on JSON import, v1 data (`main` + `drops[]`, with RPE/RIR) is migrated automatically. Old backups still import, and unreadable data is kept under a separate key instead of being overwritten. The next step (see roadmap) maps it to a Rails + PostgreSQL API without reshaping the client.
- **Separation of concerns.** Pure domain logic lives in `src/model.ts`: copying weeks, finding the previous result, formatting. Date maths is in `src/dates.ts` and persistence in `src/storage.ts`, so the UI components stay thin.
- **Production-grade static hosting.** nginx behind Cloudflare (Full-strict TLS with a per-host origin certificate). Per-path cache policy: immutable hashed bundles, revalidated `index.html` / manifest, and a service worker that is never cached.

## Tech stack

TypeScript · React Native · Expo (SDK 57) · react-native-web · AsyncStorage · Service Worker / Web App Manifest · nginx · Cloudflare

## Getting started

Requires Node.js 20+.

```bash
npm install
npx expo start --web        # dev server in the browser
npx expo start              # native, via Expo Go on a phone
npx tsc --noEmit            # type-check
```

Build and deploy the PWA:

```bash
npx expo export -p web      # static build into ./dist
rsync -av --delete dist/ <server>:/var/www/<site>/
```

The service worker requires HTTPS (or `localhost`).

## Project structure

```
App.tsx               screen: week/day navigation, copy flows, backup
src/CopyDaySheet.tsx  "copy this day to…" picker (any week, any day)
src/model.ts          data types and domain logic
src/ExerciseCard.tsx  exercise card: per-side / per-hand / cluster toggles, typed set blocks, drag to reorder
src/dates.ts          ISO weeks, Monday-keyed week helpers
src/storage.ts        useDb hook: load / persist / migrate
public/               manifest, service worker, icons, HTML template
docs/                 screenshots
```

## Roadmap

- [ ] Accounts and sync across devices: Rails 8 API + PostgreSQL, token auth, offline queue with conflict handling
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