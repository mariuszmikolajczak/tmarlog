// Pure sync bookkeeping: no I/O, no React. Tested with node --test (src/syncLogic.test.mjs),
// hence the explicit .ts extensions and type-only imports.
import { dateKey, fromDateKey } from './dates.ts';
import { DAY_SCHEMA, migrateExercises } from './model.ts';
import type { Db, Exercise } from './model.ts';

/** A day as the sync API sends it. */
export type ServerDay = { date: string; rev: number; schema: number; data: unknown; updated?: string };

/** Server version that clashes with a local edit; resolved by the user (COD-74). */
export type Conflict = { rev: number; data: Exercise[] };

export type DayMeta = {
  /** Last server revision this device has (0 = never on the server). Sent as baseRev. */
  rev: number;
  /** Local edits not yet accepted by the server. */
  dirty: boolean;
  /** Bumped on every local edit, so an edit made while a push is in flight keeps the day dirty. */
  editSeq: number;
  conflict?: Conflict;
};

export type SyncState = {
  /** Account the revisions and cursor belong to (null = never logged in on this device). */
  userId: string | null;
  /** `updated` of the newest server change already pulled ('' = pull everything). */
  cursor: string;
  days: Record<string, DayMeta>;
};

export const emptySyncState = (userId: string | null = null): SyncState => ({ userId, cursor: '', days: {} });

const meta = (s: SyncState, date: string): DayMeta => s.days[date] ?? { rev: 0, dirty: false, editSeq: 0 };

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

/** Writes whole days into the DB (immutably). */
export const setDays = (db: Db, days: { date: string; exercises: Exercise[] }[]): Db => {
  const weeks = { ...db.weeks };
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

/** True when logging `userId` in merges this device's data into that account (see forUser). */
export const needsMerge = (s: SyncState, userId: string) => s.userId !== userId;

/**
 * State for the account now logged in. Same account: unchanged. Different (or first) account:
 * merge. Revisions and cursor start over and every non-empty local day is queued for upload:
 * - only on the device → created on the server,
 * - same on both → the 409 reply matches, nothing changes,
 * - different → conflict, both versions kept until the user chooses,
 * - only on the server → arrives with the pull.
 * Empty local days are not uploaded: logging in never clears a day on the server.
 */
export const forUser = (s: SyncState, userId: string, db: Db): SyncState => {
  if (!needsMerge(s, userId)) return s;
  const dates = dbDates(db).filter((date) => dayData(db, date).length > 0);
  return markDirty(emptySyncState(userId), dates);
};

/** Days to upload, oldest first. Days in conflict wait for the user's choice. */
export const pendingDates = (s: SyncState): string[] =>
  Object.keys(s.days)
    .filter((date) => s.days[date].dirty && !s.days[date].conflict)
    .sort();

export const countPending = (s: SyncState) => Object.values(s.days).filter((m) => m.dirty).length;
export const countConflicts = (s: SyncState) => Object.values(s.days).filter((m) => m.conflict).length;

/** 200 from PUT: the server took the version sent when the day's editSeq was `sentSeq`. */
export const onPushed = (s: SyncState, date: string, sentSeq: number, rev: number): SyncState => {
  const m = meta(s, date);
  return withDay(s, date, { ...m, rev, dirty: m.editSeq !== sentSeq });
};

/** Thrown when the server holds a day format this app version can't read. */
export class SchemaTooNewError extends Error {
  constructor() {
    super('Server data needs a newer app version.');
    this.name = 'SchemaTooNewError';
  }
}

const readServer = (day: ServerDay): Exercise[] => {
  // rev 0 = "no such day on the server" (schema 0, empty list) in a 409 reply.
  if (day.rev === 0) return [];
  if (day.schema > DAY_SCHEMA) throw new SchemaTooNewError();
  return migrateExercises(day.schema, day.data);
};

/**
 * A server version that may clash with the local day. Same content: adopt its rev.
 * Different content while the day has local edits: conflict, keep both.
 */
const reconcile = (s: SyncState, date: string, server: Exercise[], rev: number, local: Exercise[], sentSeq?: number) => {
  const m = meta(s, date);
  if (sameData(server, local)) {
    const stillDirty = sentSeq !== undefined ? m.editSeq !== sentSeq : false;
    return withDay(s, date, { rev, dirty: stillDirty, editSeq: m.editSeq });
  }
  return withDay(s, date, { ...m, rev: m.rev, dirty: true, conflict: { rev, data: server } });
};

/**
 * 409 from PUT. `local` is the day as it is now. A server without the day (rev 0) means the
 * device's revision is stale (e.g. server restored): forget it, the next push creates the day.
 */
export const onPushConflict = (
  s: SyncState,
  date: string,
  sentSeq: number,
  server: ServerDay,
  local: Exercise[],
): SyncState => {
  if (server.rev === 0) return withDay(s, date, { ...meta(s, date), rev: 0 });
  return reconcile(s, date, readServer(server), server.rev, local, sentSeq);
};

/**
 * Pulled changes. Returns the new state and the days to write into the local DB.
 * Server versions the device already has (rev not newer: our own pushes, `>=` cursor repeats)
 * are skipped. Throws SchemaTooNewError before changing anything if a day is too new.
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
    if (day.rev <= m.rev) continue;
    if (!m.dirty) {
      state = withDay(state, day.date, { ...m, rev: day.rev });
      writes.push({ date: day.date, exercises });
    } else {
      state = reconcile(state, day.date, exercises, day.rev, localOf(day.date));
    }
  }
  return { state, writes };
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
 * The user picked a version for a day in conflict. Both answers adopt the server's rev:
 * - 'mine': the local day stays and is uploaded over the server's (baseRev = server rev),
 * - 'server': the caller writes conflict.data into the DB; the day is clean.
 */
export const resolveConflict = (s: SyncState, date: string, choice: ConflictChoice): SyncState => {
  const m = meta(s, date);
  if (!m.conflict) return s;
  const { conflict: _drop, ...rest } = m;
  return withDay(s, date, { ...rest, rev: m.conflict.rev, dirty: choice === 'mine' });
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
    .map((date) => ({ date, rev: s.days[date].conflict!.rev, mine: localOf(date), server: s.days[date].conflict!.data }));
