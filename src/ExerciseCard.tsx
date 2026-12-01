import { ReactNode, useEffect, useRef, useState } from 'react';
import { Animated, PanResponder, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import {
  Exercise,
  GroupKind,
  KIND_CYCLE,
  SetGroup,
  changeKind,
  formatGroup,
  groupLabel,
  groupTotals,
  insertGroup,
  moveGroup,
  newGroup,
  previousGroup,
} from './model';
import { C } from './theme';

type Props = {
  exercise: Exercise;
  previous?: Exercise;
  onChange: (e: Exercise) => void;
  onDelete: () => void;
  /** Called while a set block is being dragged, so the parent can lock scrolling. */
  onDragActive?: (active: boolean) => void;
};

const KIND_COLOR: Record<GroupKind, string> = { ramp: C.ramp, work: C.accent, drop: C.drop };
const GAP = 12; // must match s.card.gap — dragged rows shift by height + gap

export function ExerciseCard({ exercise: ex, previous, onChange, onDelete, onDragActive }: Props) {
  const set = (patch: Partial<Exercise>) => onChange({ ...ex, ...patch });
  const setGroups = (groups: SetGroup[]) => set({ groups });

  // New blocks are working sets (type can be changed via the label), pre-filled from the last one.
  const addGroup = () => {
    const base = [...ex.groups].reverse().find((g) => g.kind === 'work');
    const g = newGroup(
      'work',
      base && { sets: base.sets, reps: base.reps, clusters: base.clusters, restSec: base.restSec },
    );
    setGroups(insertGroup(ex.groups, g));
  };

  // ---- drag to reorder ----
  // Rows report their position; while dragging, the dragged row follows the finger and the rows
  // it passes shift out of the way. The reorder is committed on release.
  const layouts = useRef<Record<string, { y: number; h: number }>>({});
  const [dy] = useState(() => new Animated.Value(0));
  // `h` = dragged row height + gap, captured at drag start so render never reads the layouts ref.
  type Drag = { from: number; to: number; h: number };
  const [drag, setDrag] = useState<Drag | null>(null);
  // Handlers run outside render and need the latest values, so they read them from refs.
  const dragRef = useRef<Drag | null>(null);
  const latest = useRef({ ex, onChange, onDragActive });
  useEffect(() => {
    latest.current = { ex, onChange, onDragActive };
  });

  const targetIndex = (from: number, d: number) => {
    const gs = latest.current.ex.groups;
    const me = layouts.current[gs[from].id];
    if (!me) return from;
    const center = me.y + me.h / 2 + d;
    return gs.filter((g, i) => {
      const l = layouts.current[g.id];
      return i !== from && l && l.y + l.h / 2 < center;
    }).length;
  };

  const drag$ = {
    // By id, not index: a handle keeps its first-render callbacks while rows get reordered.
    start: (id: string) => {
      const i = latest.current.ex.groups.findIndex((x) => x.id === id);
      if (i < 0) return;
      dy.setValue(0);
      const h = (layouts.current[id]?.h ?? 0) + GAP;
      dragRef.current = { from: i, to: i, h };
      setDrag(dragRef.current);
      latest.current.onDragActive?.(true);
    },
    move: (d: number) => {
      const cur = dragRef.current;
      if (!cur) return;
      dy.setValue(d);
      const to = targetIndex(cur.from, d);
      if (to !== cur.to) {
        dragRef.current = { ...cur, to };
        setDrag(dragRef.current);
      }
    },
    end: () => {
      const cur = dragRef.current;
      const { ex: e, onChange: commit, onDragActive: notify } = latest.current;
      dragRef.current = null;
      setDrag(null);
      dy.setValue(0);
      notify?.(false);
      if (cur && cur.to !== cur.from) commit({ ...e, groups: moveGroup(e.groups, cur.from, cur.to) });
    },
  };

  const shiftFor = (i: number) => {
    if (!drag || i === drag.from) return 0;
    const { h } = drag;
    if (drag.from < i && i <= drag.to) return -h;
    if (drag.to <= i && i < drag.from) return h;
    return 0;
  };

  const canEdit = ex.groups.length > 1;

  return (
    <View style={s.card}>
      <View style={s.headerRow}>
        <TextInput
          value={ex.name}
          onChangeText={(name) => set({ name })}
          placeholder="Nazwa ćwiczenia, np. Bench press"
          placeholderTextColor={C.faint}
          style={s.name}
        />
        <Pressable onPress={onDelete} hitSlop={8} accessibilityLabel="Usuń ćwiczenie">
          <Text style={s.remove}>✕</Text>
        </Pressable>
      </View>

      <View style={s.chips}>
        <Chip label="na stronę" on={!!ex.perSide} onPress={() => set({ perSide: !ex.perSide })} />
        <Chip label="na rękę" on={!!ex.perHand} onPress={() => set({ perHand: !ex.perHand })} />
        <Chip label="cluster" on={!!ex.cluster} onPress={() => set({ cluster: !ex.cluster })} />
      </View>

      {ex.groups.map((g, i) => {
        const prev = previousGroup(previous, ex.groups, i);
        const dragging = drag?.from === i;
        return (
          <Animated.View
            key={g.id}
            onLayout={(e) => {
              const { y, height } = e.nativeEvent.layout;
              layouts.current[g.id] = { y, h: height };
            }}
            style={[
              dragging
                ? { transform: [{ translateY: dy }], zIndex: 10, opacity: 0.9 }
                : { transform: [{ translateY: shiftFor(i) }] },
            ]}
          >
            <GroupRow
              label={groupLabel(ex.groups, i)}
              color={KIND_COLOR[g.kind]}
              group={g}
              exercise={ex}
              previous={prev && previous ? formatGroup(prev, previous) : undefined}
              lifted={dragging}
              onChange={(next) => setGroups(ex.groups.map((x) => (x.id === g.id ? next : x)))}
              onCycleKind={() => setGroups(changeKind(ex.groups, g.id, KIND_CYCLE[g.kind]))}
              onRemove={canEdit ? () => setGroups(ex.groups.filter((x) => x.id !== g.id)) : undefined}
              handle={
                canEdit ? (
                  <DragHandle onStart={() => drag$.start(g.id)} onMove={drag$.move} onEnd={drag$.end} />
                ) : undefined
              }
            />
          </Animated.View>
        );
      })}

      <Pressable onPress={addGroup} hitSlop={6} style={s.add}>
        <Text style={s.addText}>+ seria</Text>
      </Pressable>
    </View>
  );
}

function Chip({ label, on, onPress }: { label: string; on: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      style={[s.chip, on && s.chipOn]}
      accessibilityRole="switch"
      accessibilityState={{ checked: on }}
    >
      <Text style={[s.chipText, on && s.chipTextOn]}>{on ? `✓ ${label}` : label}</Text>
    </Pressable>
  );
}

/**
 * Grip that starts a drag. The responder is created once, so the callbacks from the first render
 * are used for the whole lifetime: they must only rely on stable things (refs, setters, ids).
 */
function DragHandle({ onStart, onMove, onEnd }: { onStart: () => void; onMove: (dy: number) => void; onEnd: () => void }) {
  const [pan] = useState(() =>
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => onStart(),
      onPanResponderMove: (_, g) => onMove(g.dy),
      onPanResponderRelease: () => onEnd(),
      onPanResponderTerminate: () => onEnd(),
    }),
  );
  return (
    <View {...pan.panHandlers} style={s.handle} accessibilityLabel="Przeciągnij, aby zmienić kolejność">
      <Text style={s.handleText}>≡</Text>
    </View>
  );
}

type RowProps = {
  label: string;
  color: string;
  group: SetGroup;
  exercise: Exercise;
  previous?: string;
  lifted?: boolean;
  handle?: ReactNode;
  onChange: (g: SetGroup) => void;
  onCycleKind: () => void;
  onRemove?: () => void;
};

type Field = 'weight' | 'sets' | 'reps' | 'clusters' | 'restSec';

function GroupRow(p: RowProps) {
  const { group, exercise: ex } = p;
  const totals = groupTotals(group, ex);
  const field = (key: Field, caption: string, decimal = false) => (
    <View style={s.field}>
      <Text style={s.caption}>{caption}</Text>
      <TextInput
        value={group[key] ?? ''}
        onChangeText={(v) => p.onChange({ ...group, [key]: v.replace(',', '.') })}
        keyboardType={decimal ? 'decimal-pad' : 'number-pad'}
        inputMode={decimal ? 'decimal' : 'numeric'}
        selectTextOnFocus
        placeholder="–"
        placeholderTextColor={C.faint}
        style={s.input}
      />
    </View>
  );

  return (
    <View style={[s.group, { borderLeftColor: p.color }, p.lifted && s.lifted]}>
      <View style={s.groupHeader}>
        {p.handle}
        <Pressable
          onPress={p.onCycleKind}
          hitSlop={8}
          accessibilityLabel={`${p.label}: zmień typ serii`}
        >
          <Text style={[s.groupLabel, { color: p.color }]}>{p.label} ▾</Text>
        </Pressable>
        {p.previous ? <Text style={s.prev}>poprz.: {p.previous}</Text> : <View style={{ flex: 1 }} />}
        {p.onRemove && (
          <Pressable onPress={p.onRemove} hitSlop={8} accessibilityLabel="Usuń serię">
            <Text style={s.removeSmall}>✕</Text>
          </Pressable>
        )}
      </View>
      <View style={s.fields}>
        {field('weight', ex.perHand ? 'kg/rękę' : 'kg', true)}
        {field('sets', 'serie')}
        {field('reps', ex.perSide ? 'powt./str.' : 'powt.')}
      </View>
      {ex.cluster && (
        <View style={s.fields}>
          {field('clusters', 'mini-sety')}
          {field('restSec', 'przerwa s')}
          <View style={s.field} />
        </View>
      )}
      {totals ? <Text style={s.totals}>łącznie: {totals}</Text> : null}
    </View>
  );
}

const s = StyleSheet.create({
  card: {
    backgroundColor: C.card,
    borderColor: C.cardBorder,
    borderWidth: 1,
    borderRadius: 14,
    padding: 14,
    gap: GAP,
  },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  name: {
    flex: 1,
    minWidth: 0,
    color: C.text,
    fontSize: 18,
    fontWeight: '700',
    paddingVertical: 4,
    outlineStyle: 'none' as any,
  },
  remove: { color: C.muted, fontSize: 16, paddingHorizontal: 4 },
  removeSmall: { color: C.faint, fontSize: 13, paddingLeft: 8 },
  group: { borderLeftWidth: 3, paddingLeft: 10, gap: 6, backgroundColor: C.card },
  lifted: {
    backgroundColor: C.cardBorder,
    borderRadius: 8,
    shadowColor: '#000',
    shadowOpacity: 0.5,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  },
  groupHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  groupLabel: { fontSize: 12, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.6 },
  handle: {
    paddingHorizontal: 4,
    paddingVertical: 2,
    marginLeft: -4,
    cursor: 'grab',
    touchAction: 'none', // web: don't let the browser scroll while dragging the grip
    userSelect: 'none',
  } as any,
  handleText: { color: C.faint, fontSize: 18, lineHeight: 18 },
  prev: { flex: 1, color: C.muted, fontSize: 12, textAlign: 'right' },
  fields: { flexDirection: 'row', gap: 8 },
  field: { flex: 1, gap: 3 },
  caption: { color: C.faint, fontSize: 11, fontWeight: '600' },
  input: {
    backgroundColor: C.input,
    borderColor: C.inputBorder,
    borderWidth: 1,
    borderRadius: 8,
    color: C.text,
    fontSize: 18,
    fontWeight: '600',
    textAlign: 'center',
    paddingVertical: 10,
    minWidth: 0,
    fontVariant: ['tabular-nums'],
  },
  totals: { color: C.muted, fontSize: 12, fontVariant: ['tabular-nums'] },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: -4 },
  chip: {
    borderColor: C.inputBorder,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  chipOn: { backgroundColor: C.cardBorder, borderColor: C.accent },
  chipText: { color: C.faint, fontSize: 12, fontWeight: '700' },
  chipTextOn: { color: C.text },
  add: { alignSelf: 'flex-start', paddingVertical: 4 },
  addText: { color: C.accent, fontSize: 14, fontWeight: '600' },
});
