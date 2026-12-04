import AsyncStorage from '@react-native-async-storage/async-storage';
import { ClientResponseError } from 'pocketbase';
import { useEffect, useSyncExternalStore } from 'react';
import { AppState, Platform } from 'react-native';
import { pb } from './api';
import { BackupDay, ImportCounts, backupFile } from './backup';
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
  forgetWeeks,
  inWindow,
  lostOnLogin,
  markDirty,
  onMissing,
  onPushConflict,
  onPushed,
  openedWeek,
  pendingDates,
  pullRange,
  pullVersions,
  readSavedState,
  resolveConflict,
  retryDelay,
  weekRange,
  weeksToDrop,
} from './syncLogic';

/**
 * Automatic sync with the server: local edits go up, other devices' edits to recent weeks come
 * down (pullRange). Runs on start / login, when the app returns to the foreground (at most every
 * 30 s), 3 s after an edit, when the network comes back, when the user opens a week outside the
 * window (downloaded then), and retries with a growing delay while offline. Push first, then pull.
 * The device keeps only the window and recently opened weeks (keepWeeks); older ones are dropped
 * after each sync and downloaded again when opened.
 *
 * One engine per app (module state), like the `pb` client; useSync connects it to the DB.
 */

const SYNC_KEY = 'tmarlog/sync/v1';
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
  | 'update-app' // server has data in a newer format; sync stopped
  | 'confirm-login'; // login to another account would delete unsent days: waiting for confirmLogin()

export type SyncStatus = {
  phase: SyncPhase;
  /** Days with local edits not on the server yet. */
  pending: number;
  /** Days where the server and this device disagree; waiting for the user's choice. */
  conflicts: number;
  lastSync: number | null;
  /** The saved sync state is loaded (until then `account` is unknown). */
  ready: boolean;
  /** Account the journal on this device belongs to; stays when the session expires. */
  account: { id: string; email: string | null } | null;
  /** With 'confirm-login': days the new login would delete. */
  loginLoss: number;
  /** Download of the opened week outside the window (null: inside the window). */
  week: WeekLoad | null;
};

/**
 * - loading: downloading,
 * - ready: downloaded (shown from the device even before that, if it has the week),
 * - offline / error: download failed; retried with the sync,
 * - no-session: can't download without logging in again.
 */
export type WeekLoad = { week: string; state: 'loading' | 'ready' | 'offline' | 'error' | 'no-session' };

type Host = {
  getDb: () => Db | null;
  /** Writes downloaded days; `loadedWeeks` are marked as on the device even if empty. Resolves once saved. */
  applyRemote: (days: { date: string; exercises: Exercise[] }[], loadedWeeks?: string[]) => Promise<void>;
  /** Removes weeks from the device's journal now; saves it once `after` resolves. */
  dropWeeks: (weeks: string[], after: Promise<void>) => void;
  /** Clears the journal and this app's stored data, except the session (another account logs in). */
  reset: () => Promise<void>;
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
    emit();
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
let loginLoss = 0;
let weekLoad: WeekLoad | null = null;
let status: SyncStatus = { phase, pending: 0, conflicts: 0, lastSync, ready: false, account: null, loginLoss, week: null };
const listeners = new Set<() => void>();

function emit() {
  status = {
    phase,
    pending: countPending(state),
    conflicts: countConflicts(state),
    lastSync,
    ready: loaded,
    account: state.userId ? { id: state.userId, email: state.email } : null,
    loginLoss,
    week: weekLoad,
  };
  listeners.forEach((l) => l());
}

function setPhase(p: SyncPhase) {
  phase = p;
  emit();
}

function setWeekLoad(w: WeekLoad | null) {
  weekLoad = w;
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
let userEmail: string | null = null;
/** The user agreed that this login deletes the other journal's unsent days. */
let loginConfirmed = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
let again = false;
let attempt = 0; // consecutive failures, for the retry delay
/** Week outside the window to download with the next sync (the one the user opened). */
let wantedWeek: string | null = null;

/** Called by storage for every local edit (also while the session is expired: uploaded after login). */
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

function setUser(id: string | null, email: string | null) {
  userEmail = email;
  if (id === userId) return;
  userId = id;
  attempt = 0;
  loginConfirmed = false;
  loginLoss = 0;
  if (id) {
    if (weekLoad && weekLoad.state !== 'ready') weekLoad = { ...weekLoad, state: 'loading' };
    schedule(0);
  } else {
    if (timer) clearTimeout(timer);
    timer = null;
    if (weekLoad && weekLoad.state !== 'ready') weekLoad = { ...weekLoad, state: 'no-session' };
    setPhase('off');
  }
}

/**
 * The user switched to `week`. Outside the window it is downloaded with a sync right away, also
 * when the device has it (another device may have changed it), and stays on the device as one of
 * the recently opened weeks.
 */
export function openWeek(week: string) {
  const today = new Date();
  if (inWindow(week, today)) {
    wantedWeek = null;
    if (weekLoad) setWeekLoad(null);
    return;
  }
  if (loaded) setState(openedWeek(state, week, today));
  wantedWeek = week;
  setWeekLoad({ week, state: userId ? 'loading' : 'no-session' });
  if (userId) syncNow();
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
  setUser(null, null);
  state = emptySyncState();
  queuedDates = [];
  lastSync = null;
  wantedWeek = null;
  weekLoad = null;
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

/**
 * 'confirm-login' answered yes: delete the other journal and load this account's. (No = log out:
 * the device goes back to how it was.)
 */
export function confirmLogin() {
  if (phase !== 'confirm-login') return;
  loginConfirmed = true;
  syncNow();
}

// ---- Backup (account panel) ---------------------------------------------------------

/**
 * The backup file's content: the account's whole journal from the server, plus this device's
 * unsent days. Offline: only the weeks on this device (`fromServer` false). Throws on other errors.
 */
export async function exportBackup(): Promise<{ db: Db; fromServer: boolean }> {
  const db = host?.getDb();
  if (!db) throw new Error('no journal');
  const unsent = Object.keys(state.days)
    .filter((date) => state.days[date].dirty)
    .map((date) => ({ date, exercises: dayData(db, date) }));
  try {
    const res = await pb.send<{ days: ServerDay[] }>('/api/sync/export', { method: 'GET' });
    return { db: backupFile(res.days, unsent), fromServer: true };
  } catch (e) {
    if (isOffline(e)) return { db, fromServer: false };
    throw e;
  }
}

/**
 * Writes a backup's days to the server (one transaction: all or nothing). `dryRun` only counts.
 * After a real import this device syncs, so it gets the imported days of the window.
 */
export async function importBackup(days: BackupDay[], overwrite: boolean, dryRun: boolean): Promise<ImportCounts> {
  const res = await pb.send<ImportCounts>('/api/sync/import', { method: 'POST', body: { overwrite, dryRun, days } });
  if (!dryRun) syncNow();
  return res;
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
    if (state.userId !== uid) {
      // The journal on the device belongs to another account (or to none): this account's comes
      // from the server. Deleting days that exist nowhere else needs the user's yes (confirmLogin).
      const loss = lostOnLogin(state, uid, check().getDb()!);
      if (loss > 0 && !loginConfirmed) {
        loginLoss = loss;
        setPhase('confirm-login');
        return;
      }
      loginConfirmed = false;
      loginLoss = 0;
      // The sync state is written only after the old data is gone (setState waits for dbSaved).
      dbSaved = check().reset();
      setState(emptySyncState(uid, userEmail));
    } else if (state.email !== userEmail) {
      setState({ ...state, email: userEmail });
    }
    await push(check);
    await pull(check);
    if (wantedWeek) await pullWeek(check, wantedWeek);
    dropOldWeeks(check());
    attempt = 0;
    lastSync = Date.now();
    setPhase('idle');
  } catch (e) {
    if (e instanceof Stale) {
      // A newer run for the current account is (or will be) scheduled by setUser.
    } else if (e instanceof SchemaTooNewError) {
      weekFailed('error');
      setPhase('update-app');
    } else if (e instanceof ClientResponseError && e.status === 401) {
      pb.authStore.clear(); // session no longer valid: log in again
    } else {
      attempt++;
      weekFailed(isOffline(e) ? 'offline' : 'error');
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

/** The opened week could not be downloaded (shown only while the device doesn't have it yet). */
function weekFailed(state: 'offline' | 'error') {
  if (weekLoad && weekLoad.state === 'loading') weekLoad = { ...weekLoad, state };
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
  await pullDates(check, pullRange(new Date()));
}

/**
 * Downloads a week outside the window (plus the last week with training before it, which the
 * server adds for the "last time" hints). It is then on the device even if empty.
 */
async function pullWeek(check: () => Host, week: string) {
  await pullDates(check, weekRange(week), [week]);
  if (wantedWeek === week) wantedWeek = null;
  if (weekLoad?.week === week) setWeekLoad({ week, state: 'ready' });
}

async function pullDates(check: () => Host, { from, to }: { from: string; to: string }, loadedWeeks: string[] = []) {
  const res = await pb.send<{ days: ServerDay[]; missing: string[] }>('/api/sync/pull', {
    method: 'POST',
    body: { from, to, versions: pullVersions(state, check().getDb()!, from, to) },
  });
  const h = check();
  const { state: next, writes } = applyPulled(state, res.days, (date) => dayData(h.getDb()!, date));
  // DB and sync state change in the same tick, so no edit can slip in between.
  dbSaved = h.applyRemote(writes, loadedWeeks);
  setState(onMissing(next, res.missing ?? []));
  if (res.missing?.length) await push(check);
}

/**
 * Drops weeks the device no longer keeps (keepWeeks). Their versions are forgotten and saved
 * first: a crash in between leaves days without a version, which the next download replaces,
 * never a version over days that are gone.
 */
function dropOldWeeks(h: Host) {
  const db = h.getDb();
  if (!db) return;
  const weeks = weeksToDrop(state, db, new Date());
  if (weeks.length === 0) return;
  setState(forgetWeeks(state, weeks));
  h.dropWeeks(weeks, saving);
}

/**
 * Connects the sync engine to the app's DB and the logged-in account.
 * Pass storage's stable getDb / applyRemote / dropWeeks / clearForLogin (as reset), and the
 * logged-in user (null without a valid session).
 */
export function useSync(
  getDb: Host['getDb'],
  applyRemote: Host['applyRemote'],
  dropWeeks: Host['dropWeeks'],
  reset: Host['reset'],
  ready: boolean,
  user: { id: string; email: string } | null,
) {
  useEffect(() => {
    host = { getDb, applyRemote, dropWeeks, reset };
    return () => {
      host = null;
    };
  }, [getDb, applyRemote, dropWeeks, reset]);

  const id = user?.id ?? null;
  const email = user?.email ?? null;
  useEffect(() => {
    if (ready) setUser(id, email);
  }, [ready, id, email]);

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
