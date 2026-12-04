import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Db, Exercise, emptyDb, migrate } from './model';
import { changedDates, setDays } from './syncLogic';

const KEY = 'tmarlog/db/v1'; // storage key stays; the schema version lives inside the document
const LEGACY_KEY = 'training-log/db/v1'; // pre-rename key, read once and migrated

/** Keys owned by this app: everything under tmarlog/ or training-log/, and the session. */
const isAppKey = (k: string) => k.startsWith('tmarlog/') || k.startsWith('training-log/') || k === 'pb_auth';

/**
 * Loads the whole DB once, keeps it in state, persists every change (debounced).
 * `onLocalChange` gets the dates (YYYY-MM-DD) of days the user changed, for sync;
 * days written by sync itself (applyRemote) are not reported.
 */
export function useDb(onLocalChange?: (dates: string[]) => void) {
  const [db, setDb] = useState<Db | null>(null);
  // Latest DB, ahead of `db` between an update and the next render. Updates build on it.
  const dbRef = useRef<Db | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    (async () => {
      let raw = await AsyncStorage.getItem(KEY);
      if (!raw) {
        raw = await AsyncStorage.getItem(LEGACY_KEY);
        if (raw) await AsyncStorage.setItem(KEY, raw);
      }
      if (!raw) return emptyDb();
      try {
        return migrate(JSON.parse(raw));
      } catch {
        // Unreadable data: keep a copy before starting empty, so the next save can't destroy it.
        await AsyncStorage.setItem(`${KEY}/unreadable-${Date.now()}`, raw);
        return emptyDb();
      }
    })()
      .catch(() => emptyDb())
      .then((loaded) => {
        dbRef.current = loaded;
        setDb(loaded);
      });
  }, []);

  /** Sets the new DB and saves it: after 300 ms (coalescing typing) or right away. */
  const commit = useCallback((next: Db, now: boolean): Promise<void> => {
    dbRef.current = next;
    setDb(next);
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const save = () => AsyncStorage.setItem(KEY, JSON.stringify(next)).catch(() => {});
    if (now) return save();
    timer.current = setTimeout(save, 300);
    return Promise.resolve();
  }, []);

  const change = useCallback(
    (next: Db, now: boolean) => {
      const cur = dbRef.current;
      if (!cur || next === cur) return;
      commit(next, now);
      const dates = changedDates(cur, next);
      if (dates.length) onLocalChange?.(dates);
    },
    [commit, onLocalChange],
  );

  const update = useCallback(
    (fn: (db: Db) => Db) => {
      if (dbRef.current) change(fn(dbRef.current), false);
    },
    [change],
  );

  const replace = useCallback((next: Db) => change(next, true), [change]);

  /**
   * Writes days pulled from the server. The in-memory DB changes synchronously; the returned
   * promise resolves once it is saved, so sync can record the new revisions only after that.
   */
  const applyRemote = useCallback(
    (days: { date: string; exercises: Exercise[] }[]): Promise<void> => {
      const cur = dbRef.current;
      if (!cur || days.length === 0) return Promise.resolve();
      return commit(setDays(cur, days), true);
    },
    [commit],
  );

  const getDb = useCallback(() => dbRef.current, []);

  /**
   * Removes every key of this app (journal, sync state, conflict copies, unreadable-data copies,
   * the pre-rename key and, unless kept, the session) and starts from an empty journal.
   */
  const wipe = useCallback(async (keepSession: boolean) => {
    if (timer.current) clearTimeout(timer.current); // a pending save would bring the old journal back
    timer.current = null;
    const empty = emptyDb();
    dbRef.current = empty;
    setDb(empty);
    const keys = (await AsyncStorage.getAllKeys()).filter((k) => isAppKey(k) && !(keepSession && k === 'pb_auth'));
    await AsyncStorage.multiRemove(keys);
  }, []);

  /** Logout. Stop sync first (stopAndForgetSync), so it cannot write its state back afterwards. */
  const clearAll = useCallback(() => wipe(false), [wipe]);

  /** Another account logged in: its journal comes from the server (sync's reset). */
  const clearForLogin = useCallback(() => wipe(true), [wipe]);

  return { db, update, replace, applyRemote, getDb, clearAll, clearForLogin };
}
