// User-facing (Polish) sync status texts. Pure, tested with node --test (src/syncText.test.mjs).
import type { SyncStatus } from './sync.ts';

/** Polish noun form for a count: 1 zmiana, 2–4 zmiany, 5+ zmian (12–14 zmian, 22 zmiany). */
export const plural = (n: number, one: string, few: string, many: string) => {
  if (n === 1) return one;
  const tens = n % 100;
  return n % 10 >= 2 && n % 10 <= 4 && (tens < 12 || tens > 14) ? few : many;
};

/** "2 zmiany czekają" — the verb agrees with the noun form. */
export const waitingChanges = (n: number) =>
  `${n} ${plural(n, 'zmiana czeka', 'zmiany czekają', 'zmian czeka')}`;

const pad = (n: number) => String(n).padStart(2, '0');
export const clock = (ts: number) => {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export type SyncTone = 'ok' | 'pending' | 'warn' | 'muted';

/** Short label next to the header ↻ button, with how loudly to show it. */
export const syncLabel = (s: SyncStatus): { text: string; tone: SyncTone } => {
  const waiting = s.pending - s.conflicts; // days in conflict are counted separately
  if (s.phase === 'update-app') return { text: '⚠ zaktualizuj aplikację', tone: 'warn' };
  if (s.conflicts > 0) return { text: `⚠ ${plural(s.conflicts, 'konflikt', 'konflikty', 'konfliktów')}`, tone: 'warn' };
  if (s.phase === 'syncing') return { text: 'synchronizuję…', tone: 'muted' };
  if (s.phase === 'offline') return { text: waiting > 0 ? `offline · ${waitingChanges(waiting)}` : 'offline', tone: 'muted' };
  if (s.phase === 'error') return { text: '⚠ błąd synchronizacji', tone: 'warn' };
  if (waiting > 0) return { text: `● ${waitingChanges(waiting)}`, tone: 'pending' };
  if (s.lastSync) return { text: `✓ zsynchronizowano ${clock(s.lastSync)}`, tone: 'ok' };
  return { text: '', tone: 'muted' };
};

/** Longer explanation for the account panel; null when there is nothing to add. */
export const syncDetail = (s: SyncStatus): string | null => {
  switch (s.phase) {
    case 'offline':
      return 'Brak połączenia z serwerem. Zmiany są zapisane na tym urządzeniu i zostaną wysłane, gdy wróci sieć.';
    case 'error':
      return 'Serwer nie przyjął synchronizacji. Ponowimy próbę automatycznie.';
    case 'update-app':
      return 'Na serwerze są dane z nowszej wersji aplikacji. Zaktualizuj aplikację (odśwież stronę), żeby dalej synchronizować.';
  }
  if (s.conflicts > 0) {
    return `${s.conflicts} ${plural(s.conflicts, 'dzień różni', 'dni różnią', 'dni różni')} się od wersji na serwerze. Twoja wersja jest zachowana na tym urządzeniu.`;
  }
  return null;
};

/** Logout warning: "2 zmienione dni nie zostały wysłane. Wylogowanie je usunie." */
export const unsentWarning = (n: number) =>
  `${n} ${plural(n, 'zmieniony dzień nie został wysłany', 'zmienione dni nie zostały wysłane', 'zmienionych dni nie zostało wysłanych')}. Wylogowanie ${n === 1 ? 'go' : 'je'} usunie.`;
