import { StatusBar } from 'expo-status-bar';
import { useState } from 'react';
import { ActivityIndicator, Alert, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { AccountSheet, LoginConfirm, LoginScreen } from './src/AccountSheet';
import { logout, useAuth } from './src/api';
import { ConflictSheet } from './src/ConflictSheet';
import { CopyDaySheet } from './src/CopyDaySheet';
import { ExerciseCard } from './src/ExerciseCard';
import { DAYS, addWeeks, dayDate, isoWeek, mondayKey, weekRangeLabel, weekdayIndex } from './src/dates';
import {
  Db,
  Exercise,
  cloneExercise,
  copyDayTo,
  dayExercises,
  findPrevious,
  newExercise,
  previousWeekWithData,
  weekHasData,
} from './src/model';
import { useDb } from './src/storage';
import { markLocalChange, openWeek, stopAndForgetSync, syncNow, useSync } from './src/sync';
import { SyncButton } from './src/SyncButton';
import { weekOnDevice } from './src/syncLogic';
import { expiredLabel, weekMissingText } from './src/syncText';
import { C } from './src/theme';

/** Cross-platform confirm (Alert.alert buttons don't work on web). */
function confirm(title: string, message: string): Promise<boolean> {
  if (Platform.OS === 'web') return Promise.resolve(window.confirm(`${title}\n\n${message}`));
  return new Promise((resolve) =>
    Alert.alert(title, message, [
      { text: 'Anuluj', style: 'cancel', onPress: () => resolve(false) },
      { text: 'OK', onPress: () => resolve(true) },
    ]),
  );
}

export default function App() {
  const { db, update, applyRemote, dropWeeks, getDb, clearAll, clearForLogin } = useDb(markLocalChange);
  const today = new Date();
  const thisWeek = mondayKey(today);
  const [weekKey, setWeekKey] = useState(thisWeek);
  const [day, setDay] = useState(weekdayIndex(today));
  const [dragging, setDragging] = useState(false); // a set block is being dragged: freeze scrolling
  const [copyOpen, setCopyOpen] = useState(false); // "copy this day to…" sheet
  const [accountOpen, setAccountOpen] = useState(false);
  const [conflictsOpen, setConflictsOpen] = useState(false);
  const auth = useAuth();
  const sync = useSync(getDb, applyRemote, dropWeeks, clearForLogin, db !== null && auth.ready, auth.user);
  // Weeks outside the sync window are downloaded when opened (the device keeps only some).
  const goToWeek = (week: string) => {
    setWeekKey(week);
    openWeek(week);
  };

  // The journal needs an account. Without a session it stays usable only if it belongs to one
  // (the session expired: log in again). A login to another account first replaces it.
  if (auth.ready && sync.ready && auth.user && sync.phase === 'confirm-login') {
    return <LoginConfirm user={auth.user} sync={sync} />;
  }
  if (auth.ready && sync.ready && !auth.user && !sync.account) return <LoginScreen />;
  if (!db || !auth.ready || !sync.ready || (auth.user && sync.account?.id !== auth.user.id)) {
    return (
      <View style={[s.root, { justifyContent: 'center' }]}>
        <ActivityIndicator color={C.accent} />
      </View>
    );
  }

  const onDevice = weekOnDevice(db, weekKey, today);
  const missing = onDevice ? null : weekMissingText(sync.week?.week === weekKey ? sync.week.state : undefined);
  const exercises = dayExercises(db, weekKey, day);
  const sourceWeek = previousWeekWithData(db, weekKey);
  const sourceDay = sourceWeek ? dayExercises(db, sourceWeek, day) : [];

  const setDayList = (fn: (list: Exercise[]) => Exercise[]) =>
    update((d) => {
      const week = d.weeks[weekKey] ?? { days: {} };
      return {
        ...d,
        weeks: {
          ...d.weeks,
          [weekKey]: { ...week, days: { ...week.days, [day]: fn(week.days[day] ?? []) } },
        },
      };
    });

  const copyWeek = async () => {
    if (!sourceWeek) return;
    if (weekHasData(db, weekKey)) {
      const ok = await confirm('Nadpisać tydzień?', 'Ten tydzień ma już wpisy. Skopiowanie zastąpi wszystkie dni.');
      if (!ok) return;
    }
    update((d) => {
      const days: Record<number, Exercise[]> = {};
      for (const [k, list] of Object.entries(d.weeks[sourceWeek].days)) {
        days[Number(k)] = list.map(cloneExercise);
      }
      return { ...d, weeks: { ...d.weeks, [weekKey]: { days } } };
    });
  };

  const copyDay = () => setDayList(() => sourceDay.map(cloneExercise));

  const removeExercise = async (ex: Exercise) => {
    if (await confirm('Usunąć ćwiczenie?', ex.name || 'Bez nazwy')) {
      setDayList((list) => list.filter((e) => e.id !== ex.id));
    }
  };

  return (
    <View style={s.root}>
      <StatusBar style="light" />

      <View style={s.top}>
        {auth.user && <SyncButton status={sync} onSync={syncNow} onOpenAccount={() => setAccountOpen(true)} />}
        {/* Week switcher — tap the title to jump back to the current week */}
        <View style={s.weekRow}>
          <Pressable onPress={() => goToWeek(addWeeks(weekKey, -1))} style={s.arrow} accessibilityLabel="Poprzedni tydzień">
            <Text style={s.arrowText}>‹</Text>
          </Pressable>
          <Pressable onPress={() => goToWeek(thisWeek)} style={{ alignItems: 'center', flex: 1 }}>
            <Text style={s.weekTitle}>Tydzień {isoWeek(weekKey)}</Text>
            <Text style={s.weekSub}>
              {weekRangeLabel(weekKey)}
              {weekKey === thisWeek ? ' · bieżący' : ''}
            </Text>
          </Pressable>
          <Pressable onPress={() => goToWeek(addWeeks(weekKey, 1))} style={s.arrow} accessibilityLabel="Następny tydzień">
            <Text style={s.arrowText}>›</Text>
          </Pressable>
        </View>

        <View style={s.days}>
          {DAYS.map((label, i) => {
            const active = i === day;
            const has = dayExercises(db, weekKey, i).length > 0;
            const isToday = weekKey === thisWeek && i === weekdayIndex(today);
            return (
              <Pressable key={label} onPress={() => setDay(i)} style={[s.dayTab, active && s.dayTabOn]}>
                <Text style={[s.dayLabel, active && s.onAccent, isToday && !active && { color: C.accent }]}>{label}</Text>
                <Text style={[s.dayNum, active && s.onAccent]}>{dayDate(weekKey, i)}</Text>
                <View style={[s.dot, has && { backgroundColor: active ? C.accentText : C.accent }]} />
              </Pressable>
            );
          })}
        </View>

        {!auth.user && (
          <Pressable onPress={() => setAccountOpen(true)} style={s.conflictBar} accessibilityRole="button">
            <Text style={s.conflictText}>{expiredLabel(sync.pending)}</Text>
            <Text style={s.conflictAction}>Zaloguj się</Text>
          </Pressable>
        )}

        {sync.conflicts > 0 && (
          <Pressable onPress={() => setConflictsOpen(true)} style={s.conflictBar} accessibilityRole="button">
            <Text style={s.conflictText}>
              ⚠ {sync.conflicts === 1 ? 'Dzień różni się od serwera' : `Dni różniące się od serwera: ${sync.conflicts}`}
            </Text>
            <Text style={s.conflictAction}>Wybierz wersję</Text>
          </Pressable>
        )}
      </View>

      <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled" scrollEnabled={!dragging}>
        {missing && (
          <View style={s.empty}>
            {missing.action === null && <ActivityIndicator color={C.accent} />}
            <Text style={[s.emptyTitle, { textAlign: 'center' }]}>{missing.text}</Text>
            {missing.action && (
              <Pressable
                onPress={() => (missing.action === 'login' ? setAccountOpen(true) : syncNow())}
                style={s.primaryOutline}
              >
                <Text style={s.primaryOutlineText}>{missing.action === 'login' ? 'Zaloguj się' : 'Spróbuj ponownie'}</Text>
              </Pressable>
            )}
          </View>
        )}

        {!missing && (
          <>
            {exercises.length === 0 && (
              <View style={s.empty}>
                <Text style={s.emptyTitle}>Brak ćwiczeń w tym dniu</Text>
                {sourceWeek && !weekHasData(db, weekKey) && (
                  <Pressable onPress={copyWeek} style={s.primary}>
                    <Text style={s.primaryText}>Skopiuj cały tydzień {isoWeek(sourceWeek)}</Text>
                  </Pressable>
                )}
                {sourceDay.length > 0 && (
                  <Pressable onPress={copyDay} style={s.primaryOutline}>
                    <Text style={s.primaryOutlineText}>
                      Tylko {DAYS[day]} z tyg. {isoWeek(sourceWeek!)} ({sourceDay.length} ćw.)
                    </Text>
                  </Pressable>
                )}
              </View>
            )}

            {exercises.map((ex) => (
              <ExerciseCard
                key={ex.id}
                exercise={ex}
                previous={findPrevious(db, weekKey, day, ex.name)}
                onChange={(next) => setDayList((list) => list.map((e) => (e.id === ex.id ? next : e)))}
                onDelete={() => removeExercise(ex)}
                onDragActive={setDragging}
              />
            ))}

            <Pressable onPress={() => setDayList((list) => [...list, newExercise()])} style={s.addEx}>
              <Text style={s.addExText}>+ Dodaj ćwiczenie</Text>
            </Pressable>

            {exercises.length > 0 && (
              <Pressable onPress={() => setCopyOpen(true)} style={s.secondary}>
                <Text style={s.secondaryText}>Kopiuj ten dzień na inny…</Text>
              </Pressable>
            )}

            {sourceWeek && weekHasData(db, weekKey) && (
              <Pressable onPress={copyWeek} style={s.secondary}>
                <Text style={s.secondaryText}>
                  Skopiuj cały tydzień {isoWeek(sourceWeek)} ({weekRangeLabel(sourceWeek)})
                </Text>
              </Pressable>
            )}
          </>
        )}

        {Platform.OS === 'web' && <Backup db={db} />}

        <Pressable onPress={() => setAccountOpen(true)} style={s.account}>
          <Text style={s.link}>{auth.user ? `Konto: ${auth.user.email}` : 'Zaloguj się ponownie'}</Text>
        </Pressable>
      </ScrollView>

      {accountOpen && (
        <AccountSheet
          user={auth.user}
          sync={sync}
          onClose={() => setAccountOpen(false)}
          onLogout={async () => {
            // Order matters: sync must not write its state back after the keys are gone.
            await stopAndForgetSync();
            logout();
            await clearAll();
          }}
          onResolveConflicts={() => {
            setAccountOpen(false);
            setConflictsOpen(true);
          }}
        />
      )}

      {conflictsOpen && <ConflictSheet db={db} onClose={() => setConflictsOpen(false)} />}

      {copyOpen && (
        <CopyDaySheet
          db={db}
          source={{ week: weekKey, day }}
          onCancel={() => setCopyOpen(false)}
          onCopy={(to, mode) => {
            update((d) => copyDayTo(d, { week: weekKey, day }, to, mode));
            setCopyOpen(false);
            // Show the result: jump to the day we just copied onto.
            goToWeek(to.week);
            setDay(to.day);
          }}
        />
      )}
    </View>
  );
}

/** Web-only JSON export of the journal on this device. */
function Backup({ db }: { db: Db }) {
  const exportJson = () => {
    const blob = new Blob([JSON.stringify(db, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `tmarlog-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  return (
    <View style={s.backup}>
      <Text style={s.backupText}>Kopia dziennika z tego urządzenia:</Text>
      <Pressable onPress={exportJson}><Text style={s.link}>Eksportuj JSON</Text></Pressable>
    </View>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },
  top: {
    width: '100%',
    maxWidth: 600,
    alignSelf: 'center',
    paddingHorizontal: 16,
    paddingTop: Platform.OS === 'web' ? 12 : 52,
    paddingBottom: 8,
    gap: 12,
  },
  weekRow: { flexDirection: 'row', alignItems: 'center' },
  arrow: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  arrowText: { color: C.text, fontSize: 30, lineHeight: 34 },
  weekTitle: { color: C.text, fontSize: 20, fontWeight: '800' },
  weekSub: { color: C.muted, fontSize: 13, marginTop: 2 },
  days: { flexDirection: 'row', gap: 4 },
  dayTab: { flex: 1, alignItems: 'center', paddingVertical: 8, borderRadius: 10, gap: 2 },
  dayTabOn: { backgroundColor: C.accent },
  dayLabel: { color: C.muted, fontSize: 12, fontWeight: '700' },
  dayNum: { color: C.text, fontSize: 16, fontWeight: '700' },
  onAccent: { color: C.accentText },
  dot: { width: 5, height: 5, borderRadius: 3, marginTop: 2, backgroundColor: 'transparent' },
  content: { width: '100%', maxWidth: 600, alignSelf: 'center', padding: 16, gap: 12, paddingBottom: 48 },
  empty: { alignItems: 'center', paddingVertical: 28, gap: 14 },
  emptyTitle: { color: C.muted, fontSize: 15 },
  primary: { backgroundColor: C.accent, paddingHorizontal: 18, paddingVertical: 12, borderRadius: 12 },
  primaryText: { color: C.accentText, fontWeight: '800', fontSize: 15 },
  primaryOutline: { borderColor: C.accent, borderWidth: 1.5, paddingHorizontal: 18, paddingVertical: 10, borderRadius: 12 },
  primaryOutlineText: { color: C.accent, fontWeight: '700', fontSize: 14 },
  addEx: {
    borderWidth: 1.5,
    borderStyle: 'dashed',
    borderColor: C.inputBorder,
    borderRadius: 14,
    paddingVertical: 16,
    alignItems: 'center',
  },
  addExText: { color: C.text, fontSize: 16, fontWeight: '700' },
  secondary: { alignSelf: 'center', paddingVertical: 8 },
  secondaryText: { color: C.muted, fontSize: 13, textDecorationLine: 'underline' },
  backup: { marginTop: 24, alignItems: 'center', gap: 6 },
  backupText: { color: C.faint, fontSize: 12 },
  account: { alignSelf: 'center', paddingVertical: 8 },
  conflictBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    borderColor: C.danger,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  conflictText: { color: C.danger, fontSize: 13, fontWeight: '600', flexShrink: 1 },
  conflictAction: { color: C.text, fontSize: 13, fontWeight: '800', flexShrink: 0 },
  link: { color: C.muted, fontSize: 13, textDecorationLine: 'underline' },
});
