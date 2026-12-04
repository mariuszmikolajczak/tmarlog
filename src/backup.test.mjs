// Unit tests for backup files. Run: npm test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backupDays, backupFile, backupFileName, fileSummary, importPreview, importResult, overwriteWarning } from './backup.ts';

const ex = (name) => ({ id: name, name, groups: [] });

test('backup file → days with exercises, oldest first, as current-format days', () => {
  const file = {
    version: 2,
    weeks: {
      '2026-11-30': { days: { 4: [ex('Fri')], 0: [ex('Mon')], 1: [] } },
      '2026-03-02': { days: { 2: [ex('Old')] } },
    },
  };
  assert.deepEqual(backupDays(file), [
    { date: '2026-03-04', schema: 2, data: [ex('Old')] },
    { date: '2026-11-30', schema: 2, data: [ex('Mon')] },
    { date: '2026-12-04', schema: 2, data: [ex('Fri')] },
  ]);
});

test('an old-format backup is converted', () => {
  const v1 = { weeks: { '2026-11-23': { days: { 0: [{ id: 'a', name: 'Squat', main: { weight: '100', sets: '3', reps: '5' }, drops: [] }] } } } };
  const [day] = backupDays(v1);
  assert.equal(day.date, '2026-11-23');
  assert.equal(day.schema, 2);
  assert.equal(day.data[0].groups[0].kind, 'work');
  assert.equal(day.data[0].groups[0].weight, '100');
});

test('files that are not backups are refused', () => {
  for (const bad of [null, 'x', {}, { version: 2, weeks: { 'nie-data': { days: {} } } }, { version: 2, weeks: { '2026-12-01': { days: {} } } }, // not a Monday
    { version: 2, weeks: { '2026-11-30': { days: { 7: [ex('a')] } } } }, { version: 2, weeks: { '2026-11-30': { days: { 0: 'x' } } } }]) {
    assert.throws(() => backupDays(bad), undefined, JSON.stringify(bad));
  }
});

test('backup file = server days with unsent local days on top, readable back', () => {
  const file = backupFile(
    [
      { date: '2026-03-04', version: 'v1', schema: 2, data: [ex('Server old')] },
      { date: '2026-12-01', version: 'v2', schema: 2, data: [ex('Server')] },
    ],
    [{ date: '2026-12-01', exercises: [ex('Unsent')] }, { date: '2026-12-02', exercises: [ex('New')] }],
  );
  assert.deepEqual(file, {
    version: 2,
    weeks: {
      '2026-03-02': { days: { 2: [ex('Server old')] } },
      '2026-11-30': { days: { 1: [ex('Unsent')], 2: [ex('New')] } },
    },
  });
  assert.deepEqual(backupDays(JSON.parse(JSON.stringify(file))).map((d) => d.date), ['2026-03-04', '2026-12-01', '2026-12-02']);
  assert.equal(backupFileName(new Date(2026, 11, 4, 23, 30)), 'tmarlog-2026-12-04.json');
});

test('texts', () => {
  assert.equal(fileSummary([]), 'Plik nie zawiera żadnego treningu.');
  assert.equal(
    fileSummary([{ date: '2026-03-02' }, { date: '2026-12-04' }]),
    '2 dni z treningiem, od Pn 2 mar 2026 do Pt 4 gru 2026.',
  );
  const c = { created: 1, overwritten: 3, skipped: 0, unchanged: 5, empty: 0 };
  assert.equal(importPreview(c), 'Na serwerze: nowe: 1 · identyczne: 5 · różne od serwera: 3.');
  assert.equal(importResult(c, true), 'Dodano 1 dzień, nadpisano 3 dni.');
  assert.equal(importResult({ ...c, overwritten: 0, skipped: 3 }, false), 'Dodano 1 dzień, pominięto 3 dni różniące się od serwera.');
  assert.equal(importResult({ ...c, created: 5, skipped: 1 }, false), 'Dodano 5 dni, pominięto 1 dzień różniący się od serwera.');
  assert.equal(importResult({ ...c, skipped: 0 }, false), 'Dodano 1 dzień.');
  assert.equal(overwriteWarning(1), '1 dzień na serwerze zostanie zastąpiony danymi z kopii na wszystkich urządzeniach.');
  assert.equal(overwriteWarning(3), '3 dni na serwerze zostaną zastąpione danymi z kopii na wszystkich urządzeniach.');
  assert.equal(overwriteWarning(12), '12 dni na serwerze zostanie zastąpionych danymi z kopii na wszystkich urządzeniach.');
});
