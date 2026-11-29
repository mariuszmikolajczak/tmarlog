export type EffortType = 'RPE' | 'RIR';

/** One block of identical sets: e.g. 3 x 8 @ 100 kg, RPE 8. Values kept as strings (raw input). */
export type SetGroup = {
  id: string;
  weight: string;
  sets: string;
  reps: string;
  effort: string;
  /** Cluster set: number of mini-sets per set (reps = reps per mini-set). */
  clusters?: string;
  /** Cluster set: rest between mini-sets, seconds. */
  restSec?: string;
};

export type Exercise = {
  id: string;
  name: string;
  effortType: EffortType;
  /** Reps are entered per side: 5 → "5|5", 10 total. */
  perSide?: boolean;
  /** Weight is entered per hand: 20 → "2×20 kg", 40 total. */
  perHand?: boolean;
  /** Show cluster fields (mini-sets, rest) on every set group. */
  cluster?: boolean;
  main: SetGroup;
  drops: SetGroup[];
};

/** Day index: 0 = Monday ... 6 = Sunday */
export type Week = { days: Record<number, Exercise[]> };

/** Weeks keyed by the Monday date, 'YYYY-MM-DD' (local time). */
export type Db = { version: 1; weeks: Record<string, Week> };

export const emptyDb = (): Db => ({ version: 1, weeks: {} });

export const uid = () => Math.random().toString(36).slice(2, 8) + Date.now().toString(36);

export const newSetGroup = (from?: Partial<SetGroup>): SetGroup => ({
  weight: '',
  sets: '',
  reps: '',
  effort: '',
  ...from,
  id: uid(),
});

export const newExercise = (): Exercise => ({
  id: uid(),
  name: '',
  effortType: 'RPE',
  main: newSetGroup(),
  drops: [],
});

/** Deep copy with fresh ids — used when copying a day/week forward. */
export const cloneExercise = (e: Exercise): Exercise => ({
  ...e,
  id: uid(),
  main: newSetGroup(e.main),
  drops: e.drops.map((d) => newSetGroup(d)),
});

export const dayExercises = (db: Db, weekKey: string, day: number): Exercise[] =>
  db.weeks[weekKey]?.days[day] ?? [];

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

type FormatOpts = Pick<Exercise, 'effortType' | 'perSide' | 'perHand' | 'cluster'>;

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
  if (g.effort) parts.push(`${ex.effortType} ${g.effort}`);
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
