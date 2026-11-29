import { useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { DAYS, addWeeks, dayDate, isoWeek, weekRangeLabel } from './dates';
import { Db, dayExercises } from './model';
import { C } from './theme';

type Target = { week: string; day: number };

type Props = {
  db: Db;
  source: Target;
  onCancel: () => void;
  onCopy: (to: Target, mode: 'replace' | 'append') => void;
};

/** Pick any day of any week to copy the current day onto. Rendered only while open. */
export function CopyDaySheet({ db, source, onCancel, onCopy }: Props) {
  const [week, setWeek] = useState(source.week);
  const [day, setDay] = useState<number | null>(null);

  const isSource = (d: number) => week === source.week && d === source.day;
  const targetCount = day === null ? 0 : dayExercises(db, week, day).length;
  const sourceCount = dayExercises(db, source.week, source.day).length;
  const changeWeek = (n: number) => {
    setWeek(addWeeks(week, n));
    setDay(null);
  };

  return (
    <Modal transparent animationType="fade" onRequestClose={onCancel}>
      <Pressable style={s.backdrop} onPress={onCancel}>
        {/* Inner Pressable swallows taps so they don't close the sheet. */}
        <Pressable style={s.sheet} onPress={() => {}}>
          <Text style={s.title}>
            Kopiuj {DAYS[source.day]} {dayDate(source.week, source.day)} ({sourceCount} ćw.) na…
          </Text>

          <View style={s.weekRow}>
            <Pressable onPress={() => changeWeek(-1)} style={s.arrow} accessibilityLabel="Poprzedni tydzień">
              <Text style={s.arrowText}>‹</Text>
            </Pressable>
            <View style={{ flex: 1, alignItems: 'center' }}>
              <Text style={s.weekTitle}>Tydzień {isoWeek(week)}</Text>
              <Text style={s.weekSub}>{weekRangeLabel(week)}</Text>
            </View>
            <Pressable onPress={() => changeWeek(1)} style={s.arrow} accessibilityLabel="Następny tydzień">
              <Text style={s.arrowText}>›</Text>
            </Pressable>
          </View>

          <View style={s.days}>
            {DAYS.map((label, i) => {
              const disabled = isSource(i);
              const active = day === i;
              const has = dayExercises(db, week, i).length > 0;
              return (
                <Pressable
                  key={label}
                  disabled={disabled}
                  onPress={() => setDay(i)}
                  style={[s.dayTab, active && s.dayTabOn, disabled && s.dayTabDisabled]}
                  accessibilityState={{ selected: active, disabled }}
                >
                  <Text style={[s.dayLabel, active && s.onAccent]}>{label}</Text>
                  <Text style={[s.dayNum, active && s.onAccent]}>{dayDate(week, i)}</Text>
                  <View style={[s.dot, has && { backgroundColor: active ? C.accentText : C.accent }]} />
                </Pressable>
              );
            })}
          </View>

          <Text style={s.hint}>
            {day === null
              ? 'Wybierz dzień docelowy.'
              : targetCount > 0
                ? `${DAYS[day]} ${dayDate(week, day)} ma już ${targetCount} ćw. Zastąpić je czy dopisać?`
                : `${DAYS[day]} ${dayDate(week, day)} jest pusty.`}
          </Text>

          <View style={s.actions}>
            <Pressable onPress={onCancel} style={s.btnGhost}>
              <Text style={s.btnGhostText}>Anuluj</Text>
            </Pressable>
            {day !== null && targetCount > 0 && (
              <>
                <Pressable onPress={() => onCopy({ week, day }, 'append')} style={s.btnOutline}>
                  <Text style={s.btnOutlineText}>Dopisz</Text>
                </Pressable>
                <Pressable onPress={() => onCopy({ week, day }, 'replace')} style={s.btn}>
                  <Text style={s.btnText}>Zastąp</Text>
                </Pressable>
              </>
            )}
            {day !== null && targetCount === 0 && (
              <Pressable onPress={() => onCopy({ week, day }, 'replace')} style={s.btn}>
                <Text style={s.btnText}>Kopiuj</Text>
              </Pressable>
            )}
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const s = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    padding: 16,
  },
  sheet: {
    width: '100%',
    maxWidth: 520,
    alignSelf: 'center',
    backgroundColor: C.card,
    borderColor: C.cardBorder,
    borderWidth: 1,
    borderRadius: 16,
    padding: 16,
    gap: 14,
  },
  title: { color: C.text, fontSize: 17, fontWeight: '800' },
  weekRow: { flexDirection: 'row', alignItems: 'center' },
  arrow: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  arrowText: { color: C.text, fontSize: 28, lineHeight: 32 },
  weekTitle: { color: C.text, fontSize: 16, fontWeight: '800' },
  weekSub: { color: C.muted, fontSize: 12, marginTop: 2 },
  days: { flexDirection: 'row', gap: 4 },
  dayTab: { flex: 1, alignItems: 'center', paddingVertical: 8, borderRadius: 10, gap: 2 },
  dayTabOn: { backgroundColor: C.accent },
  dayTabDisabled: { opacity: 0.3 },
  dayLabel: { color: C.muted, fontSize: 12, fontWeight: '700' },
  dayNum: { color: C.text, fontSize: 16, fontWeight: '700' },
  onAccent: { color: C.accentText },
  dot: { width: 5, height: 5, borderRadius: 3, marginTop: 2, backgroundColor: 'transparent' },
  hint: { color: C.muted, fontSize: 13, textAlign: 'center' },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10 },
  btn: { backgroundColor: C.accent, paddingHorizontal: 18, paddingVertical: 10, borderRadius: 10 },
  btnText: { color: C.accentText, fontWeight: '800', fontSize: 15 },
  btnOutline: { borderColor: C.accent, borderWidth: 1.5, paddingHorizontal: 16, paddingVertical: 8.5, borderRadius: 10 },
  btnOutlineText: { color: C.accent, fontWeight: '700', fontSize: 15 },
  btnGhost: { paddingHorizontal: 12, paddingVertical: 10 },
  btnGhostText: { color: C.muted, fontWeight: '700', fontSize: 15 },
});
