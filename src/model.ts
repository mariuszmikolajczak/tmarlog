/** Ramp-up sets come first, then working sets, then drop sets. */
export type GroupKind = 'ramp' | 'work' | 'drop';

/** One block of identical sets: e.g. 3 x 8 @ 100 kg. Values kept as strings (raw input). */
export type SetGroup = {
  id: string;
  kind: GroupKind;
  weight: string;
  sets: string;
  reps: string;
  /** Cluster set: number of mini-sets per set (reps = reps per mini-set). */
  clusters?: string;
  /** Cluster set: rest between mini-sets, seconds. */
  restSec?: string;
};

export type Exercise = {
  id: string;
  name: string;
  /** Reps are entered per side: 5 → "5|5", 10 total. */
  perSide?: boolean;
  /** Weight is entered per hand: 20 → "2×20 kg", 40 total. */
  perHand?: boolean;
  /** Show cluster fields (mini-sets, rest) on every set group. */
  cluster?: boolean;
  /** Set blocks in the order they are performed. Never empty. */
  groups: SetGroup[];
};

/** Day index: 0 = Monday ... 6 = Sunday */
export type Week = { days: Record<number, Exercise[]> };

/** Weeks keyed by the Monday date, 'YYYY-MM-DD' (local time). */
export type Db = { version: 2; weeks: Record<string, Week> };

export const emptyDb = (): Db => ({ version: 2, weeks: {} });

export const uid = () => Math.random().toString(36).slice(2, 8) + Date.now().toString(36);

export const newGroup = (kind: GroupKind, from?: Partial<SetGroup>): SetGroup => {
  const g: SetGroup = { kind, weight: '', sets: '', reps: '', id: uid() };
  for (const k of ['weight', 'sets', 'reps', 'clusters', 'restSec'] as const) {
    if (from?.[k] !== undefined) g[k] = from[k];
  }
  return g;
};

export const newExercise = (): Exercise => ({
  id: uid(),
  name: '',
  groups: [newGroup('work')],
});

/** Deep copy with fresh ids — used when copying a day/week forward. */
export const cloneExercise = (e: Exercise): Exercise => ({
  ...e,
  id: uid(),
  groups: e.groups.map((g) => newGroup(g.kind, g)),
});

// ---- Migration -------------------------------------------------------------

type V1Group = { weight?: string; sets?: string; reps?: string; clusters?: string; restSec?: string };
type V1Exercise = Omit<Exercise, 'groups'> & { main?: V1Group; drops?: V1Group[] };

/** Format version of one day's exercise list. Synced days carry it as `schema`; equals Db.version. */
export const DAY_SCHEMA = 2;

/**
 * Brings one day's exercise list from format `schema` up to DAY_SCHEMA.
 * v1 → v2: `main` + `drops[]` become one ordered `groups[]` (work, then drops);
 * RPE/RIR (effort, effortType) is dropped — it lives in the coach's plan.
 * Throws on a format this app does not know (newer, or not a list).
 */
export const migrateExercises = (schema: number, data: unknown): Exercise[] => {
  if (!Array.isArray(data)) throw new Error('bad day');
  if (schema === DAY_SCHEMA) return data as Exercise[];
  if (schema !== 1) throw new Error(`unknown day schema ${schema}`);
  return (data as V1Exercise[]).map((e) => ({
    id: e.id,
    name: e.name ?? '',
    ...(e.perSide && { perSide: true }),
    ...(e.perHand && { perHand: true }),
    ...(e.cluster && { cluster: true }),
    groups: [newGroup('work', e.main), ...(e.drops ?? []).map((g) => newGroup('drop', g))],
  }));
};

/** Brings any stored/imported DB up to the current version (see migrateExercises). */
export const migrate = (raw: any): Db => {
  if (!raw || typeof raw.weeks !== 'object') throw new Error('bad db');
  if (raw.version === 2) return raw as Db;
  const weeks: Record<string, Week> = {};
  for (const [key, week] of Object.entries<any>(raw.weeks)) {
    const days: Record<number, Exercise[]> = {};
    for (const [d, list] of Object.entries<V1Exercise[]>(week?.days ?? {})) {
      days[Number(d)] = migrateExercises(1, list);
    }
    weeks[key] = { days };
  }
  return { version: 2, weeks };
};

// ---- Group ordering & labels -------------------------------------------------

const KIND_ORDER: Record<GroupKind, number> = { ramp: 0, work: 1, drop: 2 };
export const KIND_CYCLE: Record<GroupKind, GroupKind> = { ramp: 'work', work: 'drop', drop: 'ramp' };

/** Insert at the natural place for its kind: after the last group of the same or an earlier kind. */
export const insertGroup = (groups: SetGroup[], g: SetGroup): SetGroup[] => {
  let at = 0;
  groups.forEach((x, i) => {
    if (KIND_ORDER[x.kind] <= KIND_ORDER[g.kind]) at = i + 1;
  });
  return [...groups.slice(0, at), g, ...groups.slice(at)];
};

/** Change a group's kind and move it to the natural place for the new kind. */
export const changeKind = (groups: SetGroup[], id: string, kind: GroupKind): SetGroup[] => {
  const g = groups.find((x) => x.id === id);
  if (!g) return groups;
  return insertGroup(groups.filter((x) => x.id !== id), { ...g, kind });
};

export const moveGroup = (groups: SetGroup[], from: number, to: number): SetGroup[] => {
  if (from === to) return groups;
  const next = [...groups];
  const [g] = next.splice(from, 1);
  next.splice(to, 0, g);
  return next;
};

/** 1-based position of groups[i] among groups of the same kind. */
const ordinal = (groups: SetGroup[], i: number) =>
  groups.slice(0, i + 1).filter((g) => g.kind === groups[i].kind).length;

export const groupLabel = (groups: SetGroup[], i: number) => {
  const { kind } = groups[i];
  const n = ordinal(groups, i);
  if (kind === 'ramp') return `Rampa ${n}`;
  if (kind === 'drop') return `Drop ${n}`;
  return groups.filter((g) => g.kind === 'work').length === 1 ? 'Seria główna' : `Seria ${n}`;
};

/** Matching group from last time: same kind, same position among that kind. */
export const previousGroup = (prev: Exercise | undefined, groups: SetGroup[], i: number) => {
  if (!prev) return undefined;
  const n = ordinal(groups, i);
  return prev.groups.filter((g) => g.kind === groups[i].kind)[n - 1];
};

export const dayExercises = (db: Db, weekKey: string, day: number): Exercise[] =>
  db.weeks[weekKey]?.days[day] ?? [];

/**
 * Copy one day's exercises (fresh ids) onto any day of any week.
 * 'replace' overwrites the target day, 'append' adds after what is already there.
 */
export const copyDayTo = (
  db: Db,
  from: { week: string; day: number },
  to: { week: string; day: number },
  mode: 'replace' | 'append',
): Db => {
  const copied = dayExercises(db, from.week, from.day).map(cloneExercise);
  const target = db.weeks[to.week] ?? { days: {} };
  const list = mode === 'append' ? [...(target.days[to.day] ?? []), ...copied] : copied;
  return { ...db, weeks: { ...db.weeks, [to.week]: { ...target, days: { ...target.days, [to.day]: list } } } };
};

export const weekHasData = (db: Db, weekKey: string) =>
  Object.values(db.weeks[weekKey]?.days ?? {}).some((list) => list.length > 0);

/** Most recent week before `weekKey` that contains any exercises. */
export const previousWeekWithData = (db: Db, weekKey: string): string | undefined =>
  Object.keys(db.weeks)
    .filter((k) => k < weekKey && weekHasData(db, k))
    .sort()
    .pop();

const norm = (s: string) => s.trim().toLowerCase();

/**
 * Find the same exercise in an earlier week (for the "last time" hint).
 * Prefers the same weekday, falls back to any day of that week.
 */
export const findPrevious = (
  db: Db,
  weekKey: string,
  day: number,
  name: string,
): Exercise | undefined => {
  if (!norm(name)) return undefined;
  const prevKey = previousWeekWithData(db, weekKey);
  if (!prevKey) return undefined;
  const week = db.weeks[prevKey];
  const same = (week.days[day] ?? []).find((e) => norm(e.name) === norm(name));
  if (same) return same;
  for (const list of Object.values(week.days)) {
    const hit = list.find((e) => norm(e.name) === norm(name));
    if (hit) return hit;
  }
  return undefined;
};

type FormatOpts = Pick<Exercise, 'perSide' | 'perHand' | 'cluster'>;

const num = (s: string | undefined) => {
  const n = parseFloat(s ?? '');
  return Number.isFinite(n) ? n : undefined;
};

const fmtNum = (n: number) => String(Math.round(n * 100) / 100);

/** Reps of one set as written: "5", "5|5" per side, "1+1+1+1+1" for a cluster. */
const repsPattern = (g: SetGroup, ex: FormatOpts) => {
  const r = g.reps || '?';
  const one = ex.perSide ? `${r}|${r}` : r;
  const n = ex.cluster ? num(g.clusters) : undefined;
  return n && n > 0 ? Array.from({ length: Math.min(n, 20) }, () => one).join('+') : one;
};

const isCluster = (g: SetGroup, ex: FormatOpts) => !!ex.cluster && (num(g.clusters) ?? 0) > 0;

export const formatGroup = (g: SetGroup, ex: FormatOpts) => {
  const parts: string[] = [];
  if (g.weight) parts.push(ex.perHand ? `2×${g.weight} kg` : `${g.weight} kg`);
  if (g.sets || g.reps) {
    const reps = repsPattern(g, ex);
    parts.push(`${g.sets || '?'}×${isCluster(g, ex) ? `(${reps})` : reps}`);
  }
  if (ex.cluster && g.restSec) parts.push(`${g.restSec}s`);
  return parts.join(' · ');
};

/** "łącznie" line: total load, reps per set, reps across all sets. */
export const groupTotals = (g: SetGroup, ex: FormatOpts) => {
  const parts: string[] = [];
  const w = num(g.weight);
  if (w !== undefined) parts.push(`${fmtNum(ex.perHand ? w * 2 : w)} kg`);
  const reps = num(g.reps);
  if (reps !== undefined) {
    const perSet = reps * (ex.perSide ? 2 : 1) * (ex.cluster ? num(g.clusters) ?? 1 : 1);
    // Clusters show the mini-set breakdown (1+1+1+1+1) instead of the summed count.
    parts.push(`${isCluster(g, ex) ? repsPattern(g, ex) : fmtNum(perSet)} powt./serię`);
    const sets = num(g.sets);
    if (sets !== undefined) parts.push(`${fmtNum(perSet * sets)} powt.`);
  }
  return parts.join(' · ');
};
