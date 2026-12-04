// Backup file <-> synced days. Pure, tested with node --test (src/backup.test.mjs).
// The file keeps the app's DB format ({version, weeks}), so old and new backups are interchangeable.
import { dateKey, dateLabel, fromKey, mondayKey, toKey } from './dates.ts';
import { DAY_SCHEMA, emptyDb, migrate, migrateExercises } from './model.ts';
import type { Db, Exercise } from './model.ts';
import { plural } from './syncText.ts';
import { setDays } from './syncLogic.ts';
import type { ServerDay } from './syncLogic.ts';

export type BackupDay = { date: string; schema: number; data: Exercise[] };

const isWeekKey = (k: string) => /^\d{4}-\d{2}-\d{2}$/.test(k) && mondayKey(fromKey(k)) === k;

/**
 * Days with exercises from a backup file (any format version, see migrate), oldest first.
 * Throws if the file is not a backup.
 */
export const backupDays = (raw: unknown): BackupDay[] => {
  const db = migrate(raw);
  const out: BackupDay[] = [];
  for (const [week, w] of Object.entries(db.weeks)) {
    if (!isWeekKey(week) || !w || typeof w.days !== 'object') throw new Error('bad week');
    for (const [d, list] of Object.entries(w.days)) {
      const day = Number(d);
      if (!Number.isInteger(day) || day < 0 || day > 6 || !Array.isArray(list)) throw new Error('bad day');
      if (list.length > 0) out.push({ date: dateKey(week, day), schema: DAY_SCHEMA, data: list });
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
};

/**
 * The backup file: the account's days from the server, with this device's unsent days on top
 * (they are the newest version), so nothing not yet uploaded is missing from it.
 */
export const backupFile = (server: ServerDay[], unsent: { date: string; exercises: Exercise[] }[]): Db =>
  setDays(
    setDays(emptyDb(), server.map((d) => ({ date: d.date, exercises: migrateExercises(d.schema, d.data) }))),
    unsent,
  );

export const backupFileName = (now: Date) => `tmarlog-${toKey(now)}.json`;

/** What the server would do with the backup (a dry run with overwrite). */
export type ImportCounts = { created: number; overwritten: number; skipped: number; unchanged: number; empty: number };

const days = (n: number) => `${n} ${plural(n, 'dzień', 'dni', 'dni')}`;

/** What the file holds: "12 dni z treningiem, od Pn 2 mar 2026 do Pt 4 gru 2026." */
export const fileSummary = (list: BackupDay[]) =>
  list.length === 0
    ? 'Plik nie zawiera żadnego treningu.'
    : `${days(list.length)} z treningiem, od ${dateLabel(list[0].date)} do ${dateLabel(list[list.length - 1].date)}.`;

/** What the server would do with it (a dry run with overwrite). */
export const importPreview = (c: ImportCounts) => {
  const parts = [`nowe: ${c.created}`, `identyczne: ${c.unchanged}`, `różne od serwera: ${c.overwritten}`];
  return `Na serwerze: ${parts.join(' · ')}.`;
};

/** Result line after the import. */
export const importResult = (c: ImportCounts, overwrite: boolean) => {
  if (overwrite) return `Dodano ${days(c.created)}, nadpisano ${days(c.overwritten)}.`;
  return c.skipped > 0
    ? `Dodano ${days(c.created)}, pominięto ${c.skipped} ${plural(c.skipped, 'dzień różniący', 'dni różniące', 'dni różniących')} się od serwera.`
    : `Dodano ${days(c.created)}.`;
};

export const overwriteWarning = (n: number) =>
  `${days(n)} na serwerze ${plural(n, 'zostanie zastąpiony', 'zostaną zastąpione', 'zostanie zastąpionych')} danymi z kopii na wszystkich urządzeniach.`;
