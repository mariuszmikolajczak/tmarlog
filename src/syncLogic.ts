// Pure sync bookkeeping: no I/O, no React. Tested with node --test (src/syncLogic.test.mjs),
// hence the explicit .ts extensions and type-only imports.
import { addWeeks, dateKey, fromDateKey, mondayKey } from './dates.ts';
import { DAY_SCHEMA, migrateExercises, previousWeekWithData } from './model.ts';
import type { Db, Exercise } from './model.ts';

/** A day as the sync API sends it. */
export type ServerDay = { date: string; version: string; schema: number; data: unknown; updated?: string };

/** Server version that clashes with a local edit; resolved by the user (COD-74). */
export type Conflict = { version: string; data: Exercise[] };

export type DayMeta = {
  /** Server version of the day this device has ('' = never on the server). Sent as baseVersion. */
  version: string;
  /** Local edits not yet accepted by the server. */
  dirty: boolean;
  /** Bumped on every local edit, so an edit made while a push is in flight keeps the day dirty. */
  editSeq: number;
  conflict?: Conflict;
};

export type SyncState = {
  /**
   * Account the journal on this device belongs to (null = none: never logged in, or logged out).
   * It stays when the session expires, so the journal stays usable until the next login.
   */
  userId: string | null;
  /** That account's e-mail, for "log in again" (the session that held it may be gone). */
  email: string | null;
  days: Record<string, DayMeta>;
  /** Weeks (Monday keys) outside the sync window the user opened, most recent first (keepWeeks). */
  recent: string[];
};

export const emptySyncState = (userId: string | null = null, email: string | null = null): SyncState => ({
  userId,
  email,
  days: {},
  recent: [],
});

/**
 * Sync state as saved on the device, or null if unusable. A state from before day versions keeps
 * its account and unsent edits: without a version, an edited day goes up as new and the server's
 * 409 settles it by content (same = adopted, different = conflict); other days come with the pull.
 */
export const readSavedState = (saved: unknown): SyncState | null => {
  if (!saved || typeof saved !== 'object') return null;
  const { userId, email, days, recent } = saved as Partial<SyncState>;
  if (!days || typeof days !== 'object') return null;
  const out: Record<string, DayMeta> = {};
  for (const [date, m] of Object.entries(days as Record<string, Partial<DayMeta>>)) {
    if (!m || typeof m !== 'object') return null;
    if (typeof m.version === 'string') out[date] = m as DayMeta;
    else if (m.dirty) out[date] = { version: '', dirty: true, editSeq: typeof m.editSeq === 'number' ? m.editSeq : 0 };
  }
  return {
    userId: typeof userId === 'string' ? userId : null,
    email: typeof email === 'string' ? email : null,
    days: out,
    recent: Array.isArray(recent) ? recent.filter((w) => typeof w === 'string').slice(0, RECENT_WEEKS) : [],
  };
};

const meta = (s: SyncState, date: string): DayMeta => s.days[date] ?? { version: '', dirty: false, editSeq: 0 };

const withDay = (s: SyncState, date: string, m: DayMeta): SyncState => ({ ...s, days: { ...s.days, [date]: m } });

/** Every calendar date that has a day entry in the DB (possibly an empty list). */
export const dbDates = (db: Db): string[] =>
  Object.entries(db.weeks).flatMap(([week, w]) => Object.keys(w.days).map((d) => dateKey(week, Number(d))));

/**
 * Dates whose exercise list differs between two DB snapshots. Updates are immutable, so an
 * untouched week or day keeps its reference and a reference check is enough.
 */
export const changedDates = (prev: Db, next: Db): string[] => {
  if (prev.weeks === next.weeks) return [];
  const out: string[] = [];
  for (const week of new Set([...Object.keys(prev.weeks), ...Object.keys(next.weeks)])) {
    const a = prev.weeks[week];
    const b = next.weeks[week];
    if (a === b) continue;
    for (const d of new Set([...Object.keys(a?.days ?? {}), ...Object.keys(b?.days ?? {})])) {
      const x = a?.days[Number(d)];
      const y = b?.days[Number(d)];
      if (x !== y && !(isEmpty(x) && isEmpty(y))) out.push(dateKey(week, Number(d)));
    }
  }
  return out;
};

const isEmpty = (list: Exercise[] | undefined) => !list || list.length === 0;

export const dayData = (db: Db, date: string): Exercise[] => {
  const { week, day } = fromDateKey(date);
  return db.weeks[week]?.days[day] ?? [];
};

/**
 * Writes whole days into the DB (immutably). `loadedWeeks` get an entry even without days: a week
 * downloaded from the server that is empty there is then known to be empty (weekOnDevice).
 */
export const setDays = (db: Db, days: { date: string; exercises: Exercise[] }[], loadedWeeks: string[] = []): Db => {
  const weeks = { ...db.weeks };
  for (const week of loadedWeeks) weeks[week] ??= { days: {} };
  for (const { date, exercises } of days) {
    const { week, day } = fromDateKey(date);
    const w = weeks[week] ?? { days: {} };
    weeks[week] = { ...w, days: { ...w.days, [day]: exercises } };
  }
  return { ...db, weeks };
};

/** Local edits: mark the dates for upload. */
export const markDirty = (s: SyncState, dates: string[]): SyncState => {
  let out = s;
  for (const date of dates) {
    const m = meta(out, date);
    out = withDay(out, date, { ...m, dirty: true, editSeq: m.editSeq + 1 });
  }
  return out;
};

/**
 * Days that logging in to account `userId` would delete. The journal on the device belongs to one
 * account; another login (or the first one, over a journal kept without logging in) clears it
 * and loads that account's days from the server. Lost are:
 * - another account's days not on the server yet (edited or in conflict),
 * - every non-empty day of a journal that belongs to no account (kept before login was required:
 *   none of it is known to be on a server).
 * 0 = nothing to lose (same account, or an empty journal): no need to ask.
 */
export const lostOnLogin = (s: SyncState, userId: string, db: Db): number => {
  if (s.userId === userId) return 0;
  if (s.userId !== null) return countPending(s);
  return dbDates(db).filter((date) => dayData(db, date).length > 0).length;
};

/** Days to upload, oldest first. Days in conflict wait for the user's choice. */
export const pendingDates = (s: SyncState): string[] =>
  Object.keys(s.days)
    .filter((date) => s.days[date].dirty && !s.days[date].conflict)
    .sort();

export const countPending = (s: SyncState) => Object.values(s.days).filter((m) => m.dirty).length;
export const countConflicts = (s: SyncState) => Object.values(s.days).filter((m) => m.conflict).length;

/** 200 from PUT: the server took the version sent when the day's editSeq was `sentSeq`. */
export const onPushed = (s: SyncState, date: string, sentSeq: number, version: string): SyncState => {
  const m = meta(s, date);
  return withDay(s, date, { ...m, version, dirty: m.editSeq !== sentSeq });
};

/** Thrown when the server holds a day format this app version can't read. */
export class SchemaTooNewError extends Error {
  constructor() {
    super('Server data needs a newer app version.');
    this.name = 'SchemaTooNewError';
  }
}

const readServer = (day: ServerDay): Exercise[] => {
  // version '' = "no such day on the server" (schema 0, empty list) in a 409 reply.
  if (day.version === '') return [];
  if (day.schema > DAY_SCHEMA) throw new SchemaTooNewError();
  return migrateExercises(day.schema, day.data);
};

/**
 * A server version that may clash with the local day. Same content: adopt its version.
 * Different content while the day has local edits: conflict, keep both.
 */
const reconcile = (s: SyncState, date: string, server: Exercise[], version: string, local: Exercise[], sentSeq?: number) => {
  const m = meta(s, date);
  if (sameData(server, local)) {
    const stillDirty = sentSeq !== undefined ? m.editSeq !== sentSeq : false;
    return withDay(s, date, { version, dirty: stillDirty, editSeq: m.editSeq });
  }
  return withDay(s, date, { ...m, dirty: true, conflict: { version, data: server } });
};

/**
 * 409 from PUT. `local` is the day as it is now. A server without the day (version '') means the
 * device's version is stale (e.g. server restored): forget it, the next push creates the day.
 */
export const onPushConflict = (
  s: SyncState,
  date: string,
  sentSeq: number,
  server: ServerDay,
  local: Exercise[],
): SyncState => {
  if (server.version === '') return withDay(s, date, { ...meta(s, date), version: '' });
  return reconcile(s, date, readServer(server), server.version, local, sentSeq);
};

/**
 * Pulled days. Returns the new state and the days to write into the local DB.
 * Versions the device already has (e.g. our own push that raced the pull) are skipped.
 * Throws SchemaTooNewError before changing anything if a day is too new.
 */
export const applyPulled = (
  s: SyncState,
  days: ServerDay[],
  localOf: (date: string) => Exercise[],
): { state: SyncState; writes: { date: string; exercises: Exercise[] }[] } => {
  const parsed = days.map((d) => ({ day: d, exercises: readServer(d) }));
  let state = s;
  const writes: { date: string; exercises: Exercise[] }[] = [];
  for (const { day, exercises } of parsed) {
    const m = meta(state, day.date);
    if (day.version === m.version) continue;
    if (!m.dirty) {
      state = withDay(state, day.date, { ...m, version: day.version });
      writes.push({ date: day.date, exercises });
    } else {
      state = reconcile(state, day.date, exercises, day.version, localOf(day.date));
    }
  }
  return { state, writes };
};

// ---- Pull range ----------------------------------------------------------------------

/** Weeks before the current one that every sync checks for changes from other devices. */
export const PULL_WEEKS_BACK = 8;

/**
 * Dates every sync compares with the server: from 8 weeks before the current week to the end of
 * the next one. (The server adds the last week with training before it.)
 */
export const pullRange = (today: Date) => {
  const monday = mondayKey(today);
  return { from: addWeeks(monday, -PULL_WEEKS_BACK), to: dateKey(addWeeks(monday, 1), 6) };
};

/** The week range [first Monday, last Monday] every sync keeps up to date (pullRange). */
export const inWindow = (week: string, today: Date) => {
  const { from, to } = pullRange(today);
  return week >= from && week <= to;
};

/** Older (or later) weeks opened by the user that stay on the device, besides the window. */
export const RECENT_WEEKS = 20;

/** The user opened `week`: it moves to the front of the recently opened weeks (inside the window: no-op). */
export const openedWeek = (s: SyncState, week: string, today: Date): SyncState => {
  if (inWindow(week, today) || s.recent[0] === week) return s;
  return { ...s, recent: [week, ...s.recent.filter((w) => w !== week)].slice(0, RECENT_WEEKS) };
};

/**
 * The week's days are on the device, so it can be shown without the server: the window (kept up to
 * date by every sync) or a week in the local DB (downloaded before, or kept with unsent edits).
 */
export const weekOnDevice = (db: Db, week: string, today: Date) => inWindow(week, today) || week in db.weeks;

/**
 * Weeks the device keeps; the rest of the history stays on the server only:
 * - the window (current and next week, 8 before),
 * - the recently opened weeks,
 * - weeks with days not on the server yet (edited or in conflict): never dropped,
 * - for each of these, the last earlier week with training ("last time" hints, "copy week").
 */
export const keepWeeks = (s: SyncState, db: Db, today: Date): Set<string> => {
  const keep = new Set(Object.keys(db.weeks).filter((w) => inWindow(w, today)));
  keep.add(pullRange(today).from);
  for (const w of s.recent) keep.add(w);
  for (const [date, m] of Object.entries(s.days)) if (m.dirty || m.conflict) keep.add(fromDateKey(date).week);
  for (const w of [...keep]) {
    const prev = previousWeekWithData(db, w);
    if (prev) keep.add(prev);
  }
  return keep;
};

/** Weeks in the local DB to drop (see keepWeeks). */
export const weeksToDrop = (s: SyncState, db: Db, today: Date): string[] => {
  const keep = keepWeeks(s, db, today);
  return Object.keys(db.weeks).filter((w) => !keep.has(w)).sort();
};

/** Forgets the versions of the days of dropped weeks, so the next download of a week sends them all. */
export const forgetWeeks = (s: SyncState, weeks: string[]): SyncState => {
  const drop = new Set(weeks);
  const days = Object.fromEntries(
    Object.entries(s.days).filter(([date, m]) => m.dirty || m.conflict || !drop.has(fromDateKey(date).week)),
  );
  return { ...s, days, recent: s.recent.filter((w) => !drop.has(w)) };
};

/** Removes whole weeks from the DB (immutably). */
export const withoutWeeks = (db: Db, weeks: string[]): Db => {
  const out = { ...db.weeks };
  for (const w of weeks) delete out[w];
  return { ...db, weeks: out };
};

/** Date range of one week, for downloading a week outside the window. */
export const weekRange = (week: string) => ({ from: week, to: dateKey(week, 6) });

/**
 * Versions the device has for the pull: days in [from, to] and in the last local week with
 * training before `from`, so the server sends only what changed. Days never on the server
 * ('' version) are left out: they go up with the push.
 */
export const pullVersions = (s: SyncState, db: Db, from: string, to: string): Record<string, string> => {
  const prev = previousWeekWithData(db, from);
  const prevEnd = prev ? dateKey(prev, 6) : '';
  const out: Record<string, string> = {};
  for (const [date, m] of Object.entries(s.days)) {
    const inRange = date >= from && date <= to;
    const inPrev = prev !== undefined && date >= prev && date <= prevEnd;
    if (m.version && (inRange || inPrev)) out[date] = m.version;
  }
  return out;
};

/**
 * Days the device has a version for but the server has none (e.g. the server was restored from
 * a backup): forget the version and upload the day again. Days in conflict wait for the user.
 */
export const onMissing = (s: SyncState, dates: string[]): SyncState => {
  let out = s;
  for (const date of dates) {
    const m = meta(out, date);
    if (m.conflict) continue;
    out = withDay(out, date, { ...m, version: '', dirty: true, editSeq: m.editSeq + 1 });
  }
  return out;
};

/** Structural equality of JSON values, ignoring object key order. */
export const sameData = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((x, i) => sameData(x, bb[i]));
  }
  const ka = Object.keys(a).filter((k) => (a as any)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as any)[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => sameData((a as any)[k], (b as any)[k]));
};

/** Delay before retry number `attempt` (1, 2, …) after a network error: 5 s doubling, max 5 min. */
export const retryDelay = (attempt: number) => Math.min(5000 * 2 ** Math.max(0, attempt - 1), 5 * 60_000);

// ---- Conflict resolution -----------------------------------------------------------

export type ConflictChoice = 'mine' | 'server';

/**
 * The user picked a version for a day in conflict. Both answers adopt the server's version:
 * - 'mine': the local day stays and is uploaded over the server's (baseVersion = server's),
 * - 'server': the caller writes conflict.data into the DB; the day is clean.
 */
export const resolveConflict = (s: SyncState, date: string, choice: ConflictChoice): SyncState => {
  const m = meta(s, date);
  if (!m.conflict) return s;
  const { conflict: _drop, ...rest } = m;
  return withDay(s, date, { ...rest, version: m.conflict.version, dirty: choice === 'mine' });
};

/** The version the user did not choose, kept on the device (tmarlog/conflict-copies/v1). */
export type DiscardedCopy = { date: string; at: number; kept: ConflictChoice; discarded: Exercise[] };

export const MAX_DISCARDED_COPIES = 50;

/** Newest first, oldest dropped past the cap. */
export const addDiscarded = (list: DiscardedCopy[], copy: DiscardedCopy): DiscardedCopy[] =>
  [copy, ...list].slice(0, MAX_DISCARDED_COPIES);

/** Days in conflict with both versions, oldest date first. */
export const conflictDays = (s: SyncState, localOf: (date: string) => Exercise[]) =>
  Object.keys(s.days)
    .filter((date) => s.days[date].conflict)
    .sort()
    .map((date) => ({ date, version: s.days[date].conflict!.version, mine: localOf(date), server: s.days[date].conflict!.data }));
