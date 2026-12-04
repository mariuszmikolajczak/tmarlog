import { useState } from 'react';
import { ActivityIndicator, Modal, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { AuthUser, login, loginErrorMessage, logout, requestPasswordReset, resetErrorMessage } from './api';
import { SyncStatus, confirmLogin, syncBeforeLogout, syncNow } from './sync';
import { clock, loginLossWarning, syncDetail, unsentWarning, waitingChanges } from './syncText';
import { C } from './theme';

type Props = {
  /** null: the session expired (the journal stays usable): log in again. */
  user: AuthUser | null;
  sync: SyncStatus;
  onClose: () => void;
  /** Opens the conflict list (the account panel closes first). */
  onResolveConflicts: () => void;
  /** Logs out and deletes this app's data from the device. */
  onLogout: () => Promise<void>;
};

/** Account panel: who is logged in + logout, or logging in again. Rendered only while open. */
export function AccountSheet({ user, sync, onClose, onResolveConflicts, onLogout }: Props) {
  return (
    <Modal transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={s.backdrop} onPress={onClose}>
        {/* Inner Pressable swallows taps so they don't close the sheet. */}
        <Pressable style={s.sheet} onPress={() => {}}>
          {user ? (
            <LoggedIn user={user} sync={sync} onClose={onClose} onResolveConflicts={onResolveConflicts} onLogout={onLogout} />
          ) : (
            <LoginForm
              intro="Sesja wygasła. Zaloguj się ponownie, żeby wysłać zmiany i dalej synchronizować. Do tego czasu dziennik działa na tym urządzeniu."
              initialEmail={sync.account?.email ?? ''}
              onDone={onClose}
              onCancel={onClose}
            />
          )}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

/** Without an account on the device: the app shows only this. */
export function LoginScreen() {
  return (
    <View style={s.screen}>
      <Text style={s.brand}>tmarlog</Text>
      <View style={s.sheet}>
        <LoginForm intro="Zaloguj się, żeby korzystać z dziennika. Jest zapisany na serwerze i działa na wszystkich Twoich urządzeniach, także bez sieci." />
      </View>
    </View>
  );
}

/**
 * The account just logged in would delete a journal that exists only on this device (sync phase
 * 'confirm-login'). Cancel logs out again, leaving the device as it was.
 */
export function LoginConfirm({ user, sync }: { user: AuthUser; sync: SyncStatus }) {
  return (
    <View style={s.screen}>
      <View style={s.sheet}>
        <Text style={s.title}>Zalogować na {user.email}?</Text>
        <Text style={[s.text, s.warn]} accessibilityRole="alert">
          {loginLossWarning(sync.loginLoss, sync.account)}
        </Text>
        <View style={s.actions}>
          <Pressable onPress={logout} style={s.btnGhost}>
            <Text style={s.btnGhostText}>Anuluj</Text>
          </Pressable>
          <Pressable onPress={confirmLogin} style={s.btnDanger}>
            <Text style={s.btnDangerText}>Usuń i zaloguj</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

function LoginForm({
  intro,
  initialEmail = '',
  onDone,
  onCancel,
}: {
  intro: string;
  initialEmail?: string;
  onDone?: () => void;
  /** Omitted on the login screen: there is nothing to go back to. */
  onCancel?: () => void;
}) {
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const canSubmit = email.trim() !== '' && password !== '' && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      await login(email, password);
      onDone?.();
    } catch (e) {
      setError(loginErrorMessage(e));
      setBusy(false);
    }
  };

  // Emails a link to public/reset-password.html; the server does not say whether the account exists.
  const forgot = async () => {
    if (busy) return;
    setError(null);
    setInfo(null);
    if (email.trim() === '') {
      setError('Wpisz swój e-mail, a potem dotknij „Nie pamiętasz hasła?”.');
      return;
    }
    setBusy(true);
    try {
      await requestPasswordReset(email);
      setInfo(`Jeśli konto ${email.trim()} istnieje, wysłaliśmy na ten adres link do ustawienia nowego hasła. Link działa 30 minut.`);
    } catch (e) {
      setError(resetErrorMessage(e));
    }
    setBusy(false);
  };

  return (
    <>
      <Text style={s.title}>Zaloguj się</Text>
      <Text style={s.text}>{intro}</Text>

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
      {info && <Text style={s.text}>{info}</Text>}

      <View style={s.actions}>
        {onCancel && (
          <Pressable onPress={onCancel} style={s.btnGhost}>
            <Text style={s.btnGhostText}>Anuluj</Text>
          </Pressable>
        )}
        <Pressable onPress={submit} disabled={!canSubmit} style={[s.btn, !canSubmit && s.btnDisabled]}>
          {busy ? <ActivityIndicator color={C.accentText} /> : <Text style={s.btnText}>Zaloguj</Text>}
        </Pressable>
      </View>

      <View style={s.footer}>
        <Pressable onPress={forgot} disabled={busy} hitSlop={8} accessibilityRole="button">
          <Text style={s.link}>Nie pamiętasz hasła?</Text>
        </Pressable>
        <Text style={s.hint}>Konto zakłada administrator.</Text>
      </View>
    </>
  );
}

function LoggedIn({
  user,
  sync,
  onClose,
  onResolveConflicts,
  onLogout,
}: {
  user: AuthUser;
  sync: SyncStatus;
  onClose: () => void;
  onResolveConflicts: () => void;
  onLogout: () => Promise<void>;
}) {
  // Logout: send what is left, warn if something could not be sent, then delete local data.
  const [out, setOut] = useState<null | 'sending' | 'clearing' | { unsent: number }>(null);

  const finish = async () => {
    setOut('clearing');
    await onLogout();
    onClose();
  };
  const startLogout = async () => {
    setOut('sending');
    const unsent = await syncBeforeLogout();
    if (unsent > 0) setOut({ unsent });
    else await finish();
  };

  if (out && typeof out === 'object') {
    return (
      <>
        <Text style={s.title}>Wylogować?</Text>
        <Text style={[s.text, s.warn]} accessibilityRole="alert">
          {unsentWarning(out.unsent)}
        </Text>
        <Text style={s.text}>
          Wylogowanie zawsze usuwa dziennik z tego urządzenia. Zmiany wyślesz, gdy wróci połączenie z serwerem
          {sync.conflicts > 0 ? ' i gdy wybierzesz wersje dni w konflikcie' : ''}.
          {Platform.OS === 'web' ? ' Możesz też najpierw zapisać kopię: Eksportuj JSON.' : ''}
        </Text>
        <View style={s.actions}>
          <Pressable onPress={() => setOut(null)} style={s.btnGhost}>
            <Text style={s.btnGhostText}>Anuluj</Text>
          </Pressable>
          <Pressable onPress={finish} style={s.btnDanger}>
            <Text style={s.btnDangerText}>Wyloguj i usuń</Text>
          </Pressable>
        </View>
      </>
    );
  }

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
        <Pressable onPress={startLogout} disabled={out !== null} style={[s.btnOutline, out !== null && s.btnDisabled]}>
          {out ? (
            <Text style={s.btnOutlineText}>{out === 'sending' ? 'Wysyłam zmiany…' : 'Wylogowuję…'}</Text>
          ) : (
            <Text style={s.btnOutlineText}>Wyloguj</Text>
          )}
        </Pressable>
        <Pressable onPress={onClose} style={s.btnGhost}>
          <Text style={s.btnGhostText}>Zamknij</Text>
        </Pressable>
      </View>
    </>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: C.bg, justifyContent: 'center', padding: 16, gap: 20 },
  brand: { color: C.text, fontSize: 28, fontWeight: '800', textAlign: 'center' },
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
  btnDanger: { backgroundColor: C.danger, paddingHorizontal: 16, paddingVertical: 10, borderRadius: 10 },
  btnDangerText: { color: C.accentText, fontWeight: '800', fontSize: 15 },
  btnText: { color: C.accentText, fontWeight: '800', fontSize: 15 },
  btnOutline: { borderColor: C.accent, borderWidth: 1.5, paddingHorizontal: 16, paddingVertical: 8.5, borderRadius: 10 },
  btnOutlineText: { color: C.accent, fontWeight: '700', fontSize: 15 },
  btnGhost: { paddingHorizontal: 12, paddingVertical: 10 },
  btnGhostText: { color: C.muted, fontWeight: '700', fontSize: 15 },
  footer: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 10 },
  link: { color: C.muted, fontSize: 13, fontWeight: '700', textDecorationLine: 'underline' },
});
