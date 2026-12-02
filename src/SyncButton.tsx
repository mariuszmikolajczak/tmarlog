import { useEffect, useState } from 'react';
import { Animated, Easing, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { SyncStatus } from './sync';
import { SyncTone, syncLabel } from './syncText';
import { C } from './theme';

type Props = {
  status: SyncStatus;
  onSync: () => void;
  /** Long press on ↻: account panel with details. */
  onOpenAccount: () => void;
};

const TONE: Record<SyncTone, string> = { ok: C.muted, pending: C.accent, warn: C.danger, muted: C.muted };

/** Header sync control: status label + ↻ that syncs right away. Shown only when logged in. */
export function SyncButton({ status, onSync, onOpenAccount }: Props) {
  const busy = status.phase === 'syncing';
  const { text, tone } = syncLabel(status);
  return (
    <View style={s.row}>
      {/* Status only, not tappable: a missed tap near ↻ must not open the account panel (logout). */}
      <Text style={[s.label, { color: TONE[tone] }]} numberOfLines={1} accessibilityLabel={`Stan synchronizacji: ${text || 'brak'}`}>
        {text}
      </Text>
      <Pressable
        onPress={onSync}
        onLongPress={onOpenAccount}
        hitSlop={8}
        style={s.btn}
        accessibilityRole="button"
        accessibilityLabel="Synchronizuj teraz"
        accessibilityState={{ busy }}
      >
        <Spinner spinning={busy} />
      </Pressable>
    </View>
  );
}

function Spinner({ spinning }: { spinning: boolean }) {
  const [turn] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!spinning) return;
    const loop = Animated.loop(
      Animated.timing(turn, {
        toValue: 1,
        duration: 900,
        easing: Easing.linear,
        useNativeDriver: Platform.OS !== 'web',
      }),
    );
    loop.start();
    return () => {
      loop.stop();
      turn.setValue(0);
    };
  }, [spinning, turn]);
  const rotate = turn.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] });
  return <Animated.Text style={[s.icon, { transform: [{ rotate }] }]}>↻</Animated.Text>;
}

const s = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 8, minHeight: 28 },
  label: { fontSize: 12, fontWeight: '600' },
  btn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: C.inputBorder,
    alignItems: 'center',
    justifyContent: 'center',
  },
  icon: { color: C.text, fontSize: 16, lineHeight: 18 },
});
