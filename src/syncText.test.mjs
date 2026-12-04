// Unit tests for sync status texts. Run: npm test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clock, expiredLabel, loginLossWarning, plural, syncDetail, syncLabel, unsentWarning, waitingChanges } from './syncText.ts';

const st = (fields) => ({ phase: 'idle', pending: 0, conflicts: 0, lastSync: null, ...fields });
const at = new Date(2026, 11, 2, 9, 5).getTime();

test('Polish plural forms', () => {
  assert.deepEqual(
    [1, 2, 4, 5, 12, 14, 22, 25, 102, 112].map((n) => plural(n, 'a', 'b', 'c')),
    ['a', 'b', 'b', 'c', 'c', 'c', 'b', 'c', 'b', 'c'],
  );
  assert.equal(waitingChanges(1), '1 zmiana czeka');
  assert.equal(waitingChanges(3), '3 zmiany czekają');
  assert.equal(waitingChanges(5), '5 zmian czeka');
});

test('header label per state, most important first', () => {
  assert.equal(clock(at), '09:05');
  assert.deepEqual(syncLabel(st({ lastSync: at })), { text: '✓ zsynchronizowano 09:05', tone: 'ok' });
  assert.deepEqual(syncLabel(st({ pending: 2, lastSync: at })), { text: '● 2 zmiany czekają', tone: 'pending' });
  assert.equal(syncLabel(st({ phase: 'syncing', pending: 2 })).text, 'synchronizuję…');
  assert.equal(syncLabel(st({ phase: 'offline' })).text, 'offline');
  assert.equal(syncLabel(st({ phase: 'offline', pending: 3 })).text, 'offline · 3 zmiany czekają');
  assert.deepEqual(syncLabel(st({ phase: 'syncing', pending: 1, conflicts: 1 })), { text: '⚠ konflikt', tone: 'warn' });
  assert.equal(syncLabel(st({ conflicts: 2, pending: 2 })).text, '⚠ konflikty');
  assert.equal(syncLabel(st({ phase: 'update-app', conflicts: 1 })).text, '⚠ zaktualizuj aplikację');
  assert.equal(syncLabel(st({ phase: 'error' })).text, '⚠ błąd synchronizacji');
  assert.equal(syncLabel(st({})).text, '');
});

test('account panel detail', () => {
  assert.equal(syncDetail(st({ lastSync: at })), null);
  assert.match(syncDetail(st({ phase: 'offline' })), /Brak połączenia/);
  assert.match(syncDetail(st({ conflicts: 2, pending: 2 })), /^2 dni różnią się/);
});

test('logout warning', () => {
  assert.equal(unsentWarning(1), '1 zmieniony dzień nie został wysłany. Wylogowanie go usunie.');
  assert.equal(unsentWarning(2), '2 zmienione dni nie zostały wysłane. Wylogowanie je usunie.');
  assert.equal(unsentWarning(5), '5 zmienionych dni nie zostało wysłanych. Wylogowanie je usunie.');
});

test('warning before a login that deletes the journal', () => {
  assert.equal(
    loginLossWarning(2, { email: 'ala@example.com' }),
    'Dziennik na tym urządzeniu należy do konta ala@example.com: 2 zmienione dni nie zostały wysłane na serwer. Zalogowanie na to konto je usunie.',
  );
  assert.match(loginLossWarning(1, { email: null }), /konta innego użytkownika: 1 zmieniony dzień nie został wysłany na serwer\. Zalogowanie na to konto go usunie\.$/);
  assert.equal(
    loginLossWarning(5, null),
    'Na tym urządzeniu jest dziennik zapisany bez logowania: 5 dni z ćwiczeniami. Zalogowanie usunie go z tego urządzenia i pobierze dziennik Twojego konta z serwera.',
  );
});

test('expired session bar', () => {
  assert.equal(expiredLabel(0), 'Sesja wygasła');
  assert.equal(expiredLabel(2), 'Sesja wygasła · 2 zmiany czekają');
});

test('week not on the device: download state with its action', async () => {
  const { weekMissingText } = await import('./syncText.ts');
  assert.deepEqual(weekMissingText('loading'), { text: 'Pobieram tydzień z serwera…', action: null });
  assert.equal(weekMissingText(undefined).action, null);
  assert.equal(weekMissingText('offline').action, 'retry');
  assert.equal(weekMissingText('error').action, 'retry');
  assert.equal(weekMissingText('no-session').action, 'login');
});
