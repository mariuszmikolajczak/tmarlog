import { useState } from 'react';
import { ActivityIndicator, Modal, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { AuthUser, login, loginErrorMessage, logout } from './api';
import { SyncStatus, syncNow } from './sync';
import { clock, syncDetail, waitingChanges } from './syncText';
import { C } from './theme';

type Props = {
  user: AuthUser | null;
  sync: SyncStatus;
  onClose: () => void;
  /** Opens the conflict list (the account panel closes first). */
  onResolveConflicts: () => void;
};

/** Account panel: password login, or who is logged in + logout. Rendered only while open. */
export function AccountSheet({ user, sync, onClose, onResolveConflicts }: Props) {
  return (
    <Modal transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={s.backdrop} onPress={onClose}>
        {/* Inner Pressable swallows taps so they don't close the sheet. */}
        <Pressable style={s.sheet} onPress={() => {}}>
          {user ? <LoggedIn user={user} sync={sync} onClose={onClose} onResolveConflicts={onResolveConflicts} /> : <LoginForm onDone={onClose} onCancel={onClose} />}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

function LoginForm({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSubmit = email.trim() !== '' && password !== '' && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      await login(email, password);
      onDone();
    } catch (e) {
      setError(loginErrorMessage(e));
      setBusy(false);
    }
  };

  return (
    <>
      <Text style={s.title}>Zaloguj się</Text>
      <Text style={s.text}>Po zalogowaniu dziennik będzie synchronizowany między Twoimi urządzeniami.</Text>

      <TextInput
        value={email}
        onChangeText={setEmail}
        placeholder="E-mail"
        placeholderTextColor={C.faint}
        autoCapitalize="none"
        autoComplete="email"
        autoCorrect={false}
        keyboardType="email-address"
        textContentType="username"
        style={s.input}
        editable={!busy}
        accessibilityLabel="E-mail"
      />
      <TextInput
        value={password}
        onChangeText={setPassword}
        placeholder="Hasło"
        placeholderTextColor={C.faint}
        secureTextEntry
        autoComplete="current-password"
        textContentType="password"
        style={s.input}
        editable={!busy}
        onSubmitEditing={submit}
        accessibilityLabel="Hasło"
      />

      {error && (
        <Text style={s.error} accessibilityRole="alert">
          {error}
        </Text>
      )}

      <View style={s.actions}>
        <Pressable onPress={onCancel} style={s.btnGhost}>
          <Text style={s.btnGhostText}>Anuluj</Text>
        </Pressable>
        <Pressable onPress={submit} disabled={!canSubmit} style={[s.btn, !canSubmit && s.btnDisabled]}>
          {busy ? <ActivityIndicator color={C.accentText} /> : <Text style={s.btnText}>Zaloguj</Text>}
        </Pressable>
      </View>

      <Text style={s.hint}>Konto zakłada administrator.</Text>
    </>
  );
}

function LoggedIn({
  user,
  sync,
  onClose,
  onResolveConflicts,
}: {
  user: AuthUser;
  sync: SyncStatus;
  onClose: () => void;
  onResolveConflicts: () => void;
}) {
  const busy = sync.phase === 'syncing';
  const waiting = sync.pending - sync.conflicts;
  const detail = syncDetail(sync);
  return (
    <>
      <Text style={s.title}>Konto</Text>
      <Text style={s.text}>
        Zalogowano jako <Text style={s.strong}>{user.email}</Text>
      </Text>

      <View style={s.syncBox}>
        <Text style={s.text}>
          {sync.lastSync ? `Ostatnia synchronizacja: ${clock(sync.lastSync)}` : 'Jeszcze nie zsynchronizowano.'}
          {waiting > 0 ? `\n${waitingChanges(waiting)} na wysłanie.` : ''}
        </Text>
        {detail && (
          <Text style={[s.text, sync.phase === 'offline' ? null : s.warn]} accessibilityRole="alert">
            {detail}
          </Text>
        )}
        {sync.conflicts > 0 && (
          <Pressable onPress={onResolveConflicts} style={[s.btnOutline, s.btnWide, s.center]} accessibilityRole="button">
            <Text style={s.btnOutlineText}>Wybierz wersje ({sync.conflicts})</Text>
          </Pressable>
        )}
        <Pressable
          onPress={syncNow}
          disabled={busy}
          style={[s.btn, s.btnWide, busy && s.btnDisabled]}
          accessibilityRole="button"
          accessibilityState={{ busy }}
        >
          {busy ? <ActivityIndicator color={C.accentText} /> : <Text style={s.btnText}>Synchronizuj teraz</Text>}
        </Pressable>
      </View>

      <View style={s.actions}>
        <Pressable
          onPress={() => {
            logout();
            onClose();
          }}
          style={s.btnOutline}
        >
          <Text style={s.btnOutlineText}>Wyloguj</Text>
        </Pressable>
        <Pressable onPress={onClose} style={s.btnGhost}>
          <Text style={s.btnGhostText}>Zamknij</Text>
        </Pressable>
      </View>
    </>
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
    maxWidth: 420,
    alignSelf: 'center',
    backgroundColor: C.card,
    borderColor: C.cardBorder,
    borderWidth: 1,
    borderRadius: 16,
    padding: 16,
    gap: 14,
  },
  title: { color: C.text, fontSize: 17, fontWeight: '800' },
  text: { color: C.muted, fontSize: 14, lineHeight: 20 },
  strong: { color: C.text, fontWeight: '700' },
  input: {
    backgroundColor: C.input,
    borderColor: C.inputBorder,
    borderWidth: 1,
    borderRadius: 10,
    color: C.text,
    fontSize: 16,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  error: { color: C.danger, fontSize: 13 },
  hint: { color: C.faint, fontSize: 12, textAlign: 'center' },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10 },
  btn: {
    backgroundColor: C.accent,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 10,
    minWidth: 96,
    alignItems: 'center',
  },
  btnDisabled: { opacity: 0.4 },
  btnWide: { alignSelf: 'stretch' },
  center: { alignItems: 'center' },
  syncBox: { gap: 10, paddingTop: 12, borderTopWidth: 1, borderTopColor: C.cardBorder },
  warn: { color: C.danger },
  btnText: { color: C.accentText, fontWeight: '800', fontSize: 15 },
  btnOutline: { borderColor: C.accent, borderWidth: 1.5, paddingHorizontal: 16, paddingVertical: 8.5, borderRadius: 10 },
  btnOutlineText: { color: C.accent, fontWeight: '700', fontSize: 15 },
  btnGhost: { paddingHorizontal: 12, paddingVertical: 10 },
  btnGhostText: { color: C.muted, fontWeight: '700', fontSize: 15 },
});
