import AsyncStorage from '@react-native-async-storage/async-storage';
import { ClientResponseError } from 'pocketbase';
import { useEffect, useSyncExternalStore } from 'react';
import { AppState, Platform } from 'react-native';
import { pb } from './api';
import { DAY_SCHEMA, Db, Exercise } from './model';
import {
  ConflictChoice,
  DiscardedCopy,
  SchemaTooNewError,
  ServerDay,
  SyncState,
  addDiscarded,
  applyPulled,
  conflictDays,
  countConflicts,
  countPending,
  dayData,
  emptySyncState,
  forUser,
  needsMerge,
  markDirty,
  onMissing,
  onPushConflict,
  onPushed,
  pendingDates,
  pullRange,
  pullVersions,
  readSavedState,
  resolveConflict,
  retryDelay,
} from './syncLogic';

/**
 * Automatic sync with the server: local edits go up, other devices' edits to recent weeks come
 * down (pullRange). Runs on start / login, when the app returns to the foreground (at most every 30 s), 3 s after an
 * edit, when the network comes back, and retries with a growing delay while offline. Push first,
 * then pull.
 *
 * One engine per app (module state), like the `pb` client; useSync connects it to the DB.
 */

const SYNC_KEY = 'tmarlog/sync/v1';
/** Copy of the local DB taken right before it is merged into an account (importable as JSON). */
export const PRE_SYNC_BACKUP_KEY = 'tmarlog/db/pre-sync-backup';
/** Versions the user did not choose when resolving conflicts (newest first, capped). */
export const CONFLICT_COPIES_KEY = 'tmarlog/conflict-copies/v1';
const EDIT_DELAY = 3000;
/** Returning to the app syncs only if the last sync is older than this (on web: every tab switch). */
const FOREGROUND_SYNC_GAP = 30_000;

export type SyncPhase =
  | 'off' // not logged in
  | 'idle' // up to date as of lastSync (pending edits wait for their timer)
  | 'syncing'
  | 'offline' // no connection; retrying later
  | 'error' // server refused or failed; retrying later
  | 'update-app'; // server has data in a newer format; sync stopped

export type SyncStatus = {
  phase: SyncPhase;
  /** Days with local edits not on the server yet. */
  pending: number;
  /** Days where the server and this device disagree; waiting for the user's choice. */
  conflicts: number;
  lastSync: number | null;
};

type Host = {
  getDb: () => Db | null;
  applyRemote: (days: { date: string; exercises: Exercise[] }[]) => Promise<void>;
};

// ---- State + persistence ----------------------------------------------------

let state: SyncState = emptySyncState();
let queuedDates: string[] = []; // edits made before the saved state finished loading
let loaded = false;

const loading = AsyncStorage.getItem(SYNC_KEY)
  .then((raw) => {
    state = readSavedState(raw ? JSON.parse(raw) : null) ?? state;
  })
  .catch(() => {})
  .finally(() => {
    loaded = true;
    if (queuedDates.length) setState(markDirty(state, queuedDates));
    queuedDates = [];
  });

// Writes are chained so the newest state always lands last.
let saving: Promise<void> = Promise.resolve();
let dbSaved: Promise<void> = Promise.resolve();

function setState(next: SyncState) {
  state = next;
  // Versions are recorded only once the days they describe are saved (see pull),
  // so a crash can never leave "up to date" metadata over missing local data.
  const snapshot = JSON.stringify(state);
  const after = dbSaved;
  saving = saving.then(() => after).then(() => AsyncStorage.setItem(SYNC_KEY, snapshot)).catch(() => {});
  emit();
}

// ---- Status (read by the UI through useSyncStatus) ------------------------------

let phase: SyncPhase = 'off';
let lastSync: number | null = null;
let status: SyncStatus = { phase, pending: 0, conflicts: 0, lastSync };
const listeners = new Set<() => void>();

function emit() {
  status = { phase, pending: countPending(state), conflicts: countConflicts(state), lastSync };
  listeners.forEach((l) => l());
}

function setPhase(p: SyncPhase) {
  phase = p;
  emit();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

export const useSyncStatus = () => useSyncExternalStore(subscribe, () => status);

// ---- Engine -------------------------------------------------------------------

let host: Host | null = null;
let userId: string | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
let again = false;
let attempt = 0; // consecutive failures, for the retry delay

/** Called by storage for every local edit (logged in or not: a later login uploads them). */
export function markLocalChange(dates: string[]) {
  if (!loaded) {
    queuedDates.push(...dates);
    return;
  }
  setState(markDirty(state, dates));
  if (userId) schedule(EDIT_DELAY);
}

let currentRun: Promise<void> = Promise.resolve();

function schedule(delay: number) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    currentRun = run();
  }, delay);
}

/** Sync right away, skipping any retry wait. */
export function syncNow() {
  attempt = 0;
  schedule(0);
}

function setUser(id: string | null) {
  if (id === userId) return;
  userId = id;
  attempt = 0;
  if (id) {
    schedule(0);
  } else {
    if (timer) clearTimeout(timer);
    timer = null;
    setPhase('off');
  }
}

const LOGOUT_SYNC_TIMEOUT = 10_000;
const within = (p: Promise<void>, ms: number) =>
  Promise.race([p, new Promise<void>((resolve) => setTimeout(resolve, ms))]);

/**
 * Last upload before logout: waits for a sync in progress, then syncs once more (at most ~10 s
 * each). Returns how many days still have changes that are not on the server (conflicts too).
 */
export async function syncBeforeLogout(): Promise<number> {
  if (timer) clearTimeout(timer);
  timer = null;
  attempt = 0;
  await within(currentRun, LOGOUT_SYNC_TIMEOUT);
  if (userId) await within((currentRun = run()), LOGOUT_SYNC_TIMEOUT);
  return countPending(state);
}

/**
 * Logout: stops sync (a request still in flight is ignored when it returns) and forgets its
 * state. Resolves once no write of the old state can land any more; the caller then removes
 * the stored keys (storage's clearAll).
 */
export async function stopAndForgetSync() {
  setUser(null);
  state = emptySyncState();
  queuedDates = [];
  lastSync = null;
  emit();
  await saving;
}

/** Days in conflict, with this device's version (from `db`) and the server's. */
export const getConflicts = (db: Db) => conflictDays(state, (date) => dayData(db, date));

/**
 * Settles a conflict with the user's choice. The other version is saved to CONFLICT_COPIES_KEY
 * first; if that fails, nothing changes (throws). Returns false, also changing nothing, when the
 * day moved on while saving (newer server version, or a local edit): the list shows it again.
 */
export async function chooseVersion(date: string, choice: ConflictChoice): Promise<boolean> {
  const h = host;
  const conflict = state.days[date]?.conflict;
  const db = h?.getDb();
  if (!h || !db || !conflict) return false;
  const local = dayData(db, date);

  let copies: DiscardedCopy[] = [];
  try {
    const saved = JSON.parse((await AsyncStorage.getItem(CONFLICT_COPIES_KEY)) ?? '[]');
    if (Array.isArray(saved)) copies = saved;
  } catch {
    // unreadable list: start a new one
  }
  const discarded = choice === 'mine' ? conflict.data : local;
  await AsyncStorage.setItem(
    CONFLICT_COPIES_KEY,
    JSON.stringify(addDiscarded(copies, { date, at: Date.now(), kept: choice, discarded })),
  );

  const now = h.getDb();
  if (host !== h || !now || state.days[date]?.conflict?.version !== conflict.version || dayData(now, date) !== local) return false;
  // DB and sync state change in the same tick (see pull).
  if (choice === 'server') dbSaved = h.applyRemote([{ date, exercises: conflict.data }]);
  setState(resolveConflict(state, date, choice));
  if (userId) syncNow();
  return true;
}

/** The account changed (logout / other login) while a request was in flight: drop its result. */
class Stale extends Error {}

async function run() {
  const uid = userId;
  if (!uid || !host || !host.getDb()) return;
  if (running) {
    again = true;
    return;
  }
  running = true;
  setPhase('syncing');
  const check = () => {
    if (userId !== uid || !host) throw new Stale();
    return host;
  };
  try {
    await loading;
    if (needsMerge(state, uid)) {
      // Login merges this device's days into the account: keep a copy first. No backup, no merge
      // (a failed write throws, and the run is retried). An empty DB keeps the earlier copy.
      const db = check().getDb()!;
      if (Object.keys(db.weeks).length > 0) await AsyncStorage.setItem(PRE_SYNC_BACKUP_KEY, JSON.stringify(db));
    }
    // Same tick as reading the DB, so the queued days match it.
    setState(forUser(state, uid, check().getDb()!));
    await push(check);
    await pull(check);
    attempt = 0;
    lastSync = Date.now();
    setPhase('idle');
  } catch (e) {
    if (e instanceof Stale) {
      // A newer run for the current account is (or will be) scheduled by setUser.
    } else if (e instanceof SchemaTooNewError) {
      setPhase('update-app');
    } else if (e instanceof ClientResponseError && e.status === 401) {
      pb.authStore.clear(); // session no longer valid: log in again
    } else {
      attempt++;
      setPhase(isOffline(e) ? 'offline' : 'error');
      schedule(retryDelay(attempt));
    }
  } finally {
    running = false;
    if (again) {
      again = false;
      if (userId && phase !== 'offline' && phase !== 'error') schedule(0);
    }
  }
}

const isOffline = (e: unknown) => e instanceof ClientResponseError && e.status === 0;

/** Uploads edited days. A 409 is settled per day (same content, or a conflict to resolve). */
async function push(check: () => Host) {
  let rejected: unknown = null;
  for (const date of pendingDates(state)) {
    const m = state.days[date];
    const data = dayData(check().getDb()!, date);
    const sentSeq = m.editSeq;
    try {
      const res = await pb.send<{ version: string }>(`/api/sync/days/${date}`, {
        method: 'PUT',
        body: { baseVersion: m.version, schema: DAY_SCHEMA, data },
      });
      check();
      setState(onPushed(state, date, sentSeq, res.version));
    } catch (e) {
      if (e instanceof Stale || !(e instanceof ClientResponseError)) throw e;
      if (e.status === 409) {
        const h = check();
        setState(onPushConflict(state, date, sentSeq, e.response as ServerDay, dayData(h.getDb()!, date)));
      } else if (e.status === 400 || e.status === 413) {
        // This day is refused (e.g. too large): keep it queued, still sync the rest.
        rejected = e;
      } else {
        throw e;
      }
    }
  }
  if (rejected) throw rejected;
}

/**
 * Downloads the recent weeks' days that differ from this device's versions into the local DB.
 * Days the server no longer has are queued for upload and sent right away.
 */
async function pull(check: () => Host) {
  const { from, to } = pullRange(new Date());
  const res = await pb.send<{ days: ServerDay[]; missing: string[] }>('/api/sync/pull', {
    method: 'POST',
    body: { from, to, versions: pullVersions(state, check().getDb()!, from, to) },
  });
  const h = check();
  const { state: next, writes } = applyPulled(state, res.days, (date) => dayData(h.getDb()!, date));
  // DB and sync state change in the same tick, so no edit can slip in between.
  dbSaved = h.applyRemote(writes);
  setState(onMissing(next, res.missing ?? []));
  if (res.missing?.length) await push(check);
}

/**
 * Connects the sync engine to the app's DB and the logged-in account.
 * Pass storage's stable getDb / applyRemote, and the user id (null when logged out).
 */
export function useSync(getDb: Host['getDb'], applyRemote: Host['applyRemote'], ready: boolean, user: string | null) {
  useEffect(() => {
    host = { getDb, applyRemote };
    return () => {
      host = null;
    };
  }, [getDb, applyRemote]);

  useEffect(() => {
    if (ready) setUser(user);
  }, [ready, user]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active' && userId && (lastSync === null || Date.now() - lastSync >= FOREGROUND_SYNC_GAP)) syncNow();
    });
    const online = () => userId && syncNow();
    if (Platform.OS === 'web' && typeof window !== 'undefined') window.addEventListener('online', online);
    return () => {
      sub.remove();
      if (Platform.OS === 'web' && typeof window !== 'undefined') window.removeEventListener('online', online);
    };
  }, []);

  return useSyncStatus();
}
