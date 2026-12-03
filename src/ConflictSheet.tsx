import { useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { dateLabel } from './dates';
import { Db, Exercise, formatGroup, groupLabel } from './model';
import { chooseVersion, getConflicts, useSyncStatus } from './sync';
import { ConflictChoice } from './syncLogic';
import { C } from './theme';

type Props = { db: Db; onClose: () => void };

/**
 * Days changed on two devices: show both versions and let the user keep one.
 * The other one is saved on the device (tmarlog/conflict-copies/v1). Rendered only while open.
 */
export function ConflictSheet({ db, onClose }: Props) {
  useSyncStatus(); // re-render when conflicts are added or settled
  const conflicts = getConflicts(db);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const choose = async (date: string, choice: ConflictChoice) => {
    setBusy(date);
    setError(null);
    try {
      await chooseVersion(date, choice);
    } catch {
      setError('Nie udało się zapisać kopii odrzuconej wersji, więc nic nie zmieniono. Spróbuj ponownie.');
    }
    setBusy(null);
  };

  return (
    <Modal transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={s.backdrop} onPress={onClose}>
        <Pressable style={s.sheet} onPress={() => {}}>
          <Text style={s.title}>Różne wersje dnia</Text>
          <Text style={s.text}>
            {conflicts.length > 0
              ? 'Ten sam dzień zmieniono na dwóch urządzeniach. Wybierz, którą wersję zostawić. Druga zostanie zachowana w kopii na tym urządzeniu.'
              : 'Wszystkie konflikty rozwiązane.'}
          </Text>
          {error && (
            <Text style={s.error} accessibilityRole="alert">
              {error}
            </Text>
          )}

          <ScrollView style={s.list} contentContainerStyle={{ gap: 16 }}>
            {conflicts.map((c) => (
              <View key={c.date} style={s.day}>
                <Text style={s.dayTitle}>{dateLabel(c.date)}</Text>
                <Version title="Twoja wersja" hint="na tym urządzeniu" exercises={c.mine} />
                <Version title="Wersja z serwera" hint="z innego urządzenia" exercises={c.server} />
                <Text style={s.text}>Którą wersję zostawić?</Text>
                {busy === c.date ? (
                  <ActivityIndicator color={C.accent} />
                ) : (
                  <View style={s.actions}>
                    <Pressable disabled={busy !== null} onPress={() => choose(c.date, 'mine')} style={[s.btnOutline, s.btnHalf]}>
                      <Text style={s.btnOutlineText}>Twoja wersja</Text>
                    </Pressable>
                    <Pressable disabled={busy !== null} onPress={() => choose(c.date, 'server')} style={[s.btnOutline, s.btnHalf]}>
                      <Text style={s.btnOutlineText}>Wersja z serwera</Text>
                    </Pressable>
                  </View>
                )}
              </View>
            ))}
          </ScrollView>

          <View style={s.footer}>
            <Pressable onPress={onClose} style={s.btnGhost}>
              <Text style={s.btnGhostText}>{conflicts.length > 0 ? 'Później' : 'Zamknij'}</Text>
            </Pressable>
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

function Version({ title, hint, exercises }: { title: string; hint: string; exercises: Exercise[] }) {
  return (
    <View style={s.version}>
      <Text style={s.versionTitle}>
        {title} <Text style={s.versionHint}>· {hint}</Text>
      </Text>
      {exercises.length === 0 && <Text style={s.faint}>(pusty dzień)</Text>}
      {exercises.map((ex) => (
        <View key={ex.id} style={{ gap: 2 }}>
          <Text style={s.exName}>{ex.name.trim() || 'Bez nazwy'}</Text>
          {ex.groups.map((g, i) => (
            <Text key={g.id} style={s.groupLine}>
              {groupLabel(ex.groups, i)}: {formatGroup(g, ex) || '–'}
            </Text>
          ))}
        </View>
      ))}
    </View>
  );
}

const s = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'center', padding: 16 },
  sheet: {
    width: '100%',
    maxWidth: 480,
    maxHeight: '90%',
    alignSelf: 'center',
    backgroundColor: C.card,
    borderColor: C.cardBorder,
    borderWidth: 1,
    borderRadius: 16,
    padding: 16,
    gap: 12,
  },
  title: { color: C.text, fontSize: 17, fontWeight: '800' },
  text: { color: C.muted, fontSize: 14, lineHeight: 20 },
  error: { color: C.danger, fontSize: 13 },
  list: { flexGrow: 0 },
  day: { gap: 10, paddingTop: 12, borderTopWidth: 1, borderTopColor: C.cardBorder },
  dayTitle: { color: C.text, fontSize: 15, fontWeight: '800' },
  version: { backgroundColor: C.bg, borderColor: C.inputBorder, borderWidth: 1, borderRadius: 10, padding: 10, gap: 8 },
  versionTitle: { color: C.accent, fontSize: 12, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.5 },
  versionHint: { color: C.faint, fontWeight: '600', textTransform: 'none', letterSpacing: 0 },
  exName: { color: C.text, fontSize: 14, fontWeight: '700' },
  groupLine: { color: C.muted, fontSize: 13 },
  faint: { color: C.faint, fontSize: 13 },
  actions: { flexDirection: 'row', gap: 10 },
  btnHalf: { flex: 1, alignItems: 'center' },
  btn: { backgroundColor: C.accent, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10 },
  btnText: { color: C.accentText, fontWeight: '800', fontSize: 14 },
  btnOutline: { borderColor: C.accent, borderWidth: 1.5, paddingHorizontal: 12, paddingVertical: 8.5, borderRadius: 10 },
  btnOutlineText: { color: C.accent, fontWeight: '700', fontSize: 14 },
  footer: { flexDirection: 'row', justifyContent: 'flex-end' },
  btnGhost: { paddingHorizontal: 12, paddingVertical: 10 },
  btnGhostText: { color: C.muted, fontWeight: '700', fontSize: 15 },
});
