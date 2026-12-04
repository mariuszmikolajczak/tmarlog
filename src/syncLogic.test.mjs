// Unit tests for sync bookkeeping. Run: npm test.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { dateKey, fromDateKey } from './dates.ts';
import { emptyDb, migrateExercises } from './model.ts';
import {
  MAX_DISCARDED_COPIES,
  SchemaTooNewError,
  addDiscarded,
  applyPulled,
  conflictDays,
  changedDates,
  countPending,
  RECENT_WEEKS,
  emptySyncState,
  forgetWeeks,
  inWindow,
  keepWeeks,
  lostOnLogin,
  markDirty,
  onMissing,
  onPushConflict,
  onPushed,
  openedWeek,
  pendingDates,
  pullRange,
  pullVersions,
  readSavedState,
  resolveConflict,
  retryDelay,
  sameData,
  setDays,
  weekOnDevice,
  weekRange,
  weeksToDrop,
  withoutWeeks,
} from './syncLogic.ts';

const ex = (name) => ({ id: name, name, groups: [{ id: `${name}-g`, kind: 'work', weight: '50', sets: '3', reps: '5' }] });
const dbWith = (days) => setDays(emptyDb(), Object.entries(days).map(([date, list]) => ({ date, exercises: list })));
const none = () => [];

describe('dateKey / fromDateKey', () => {
  test('week + weekday ↔ calendar date, across month and year ends', () => {
    assert.equal(dateKey('2026-11-23', 0), '2026-11-23');
    assert.equal(dateKey('2026-11-30', 2), '2026-12-02');
    assert.equal(dateKey('2026-12-28', 6), '2027-01-03');
    assert.deepEqual(fromDateKey('2027-01-03'), { week: '2026-12-28', day: 6 });
    assert.deepEqual(fromDateKey('2026-12-01'), { week: '2026-11-30', day: 1 });
  });

  test('stable over DST changes', () => {
    // Europe switches clocks on 2026-03-29 and 2026-10-25 (Sundays).
    assert.equal(dateKey('2026-03-23', 6), '2026-03-29');
    assert.deepEqual(fromDateKey('2026-03-30'), { week: '2026-03-30', day: 0 });
    assert.equal(dateKey('2026-10-19', 6), '2026-10-25');
    assert.deepEqual(fromDateKey('2026-10-25'), { week: '2026-10-19', day: 6 });
  });
});

describe('migrateExercises', () => {
  test('v1 day converts, v2 passes, unknown or non-list throws', () => {
    const [e] = migrateExercises(1, [{ id: 'a', name: 'Squat', main: { weight: '100', sets: '3', reps: '5' } }]);
    assert.deepEqual(e.groups.map((g) => g.kind), ['work']);
    const v2 = [ex('Bench')];
    assert.equal(migrateExercises(2, v2), v2);
    assert.throws(() => migrateExercises(3, []));
    assert.throws(() => migrateExercises(2, {}));
  });
});

describe('changedDates', () => {
  test('only the days whose list reference changed', () => {
    const prev = dbWith({ '2026-11-23': [ex('A')], '2026-11-25': [ex('B')] });
    const edited = setDays(prev, [{ date: '2026-11-25', exercises: [ex('C')] }]);
    assert.deepEqual(changedDates(prev, edited), ['2026-11-25']);
    assert.deepEqual(changedDates(prev, prev), []);
  });

  test('new week, cleared day; an empty day appearing is not a change', () => {
    const prev = dbWith({ '2026-11-23': [ex('A')] });
    const next = setDays(prev, [
      { date: '2026-11-23', exercises: [] },
      { date: '2026-12-01', exercises: [ex('B')] },
      { date: '2026-12-02', exercises: [] },
    ]);
    assert.deepEqual(changedDates(prev, next).sort(), ['2026-11-23', '2026-12-01']);
  });
});

describe('push bookkeeping', () => {
  test('dirty until the server accepts the version that was sent', () => {
    let s = markDirty(emptySyncState('u1'), ['2026-11-23']);
    const sent = s.days['2026-11-23'].editSeq;
    s = onPushed(s, '2026-11-23', sent, 'v1');
    assert.deepEqual(s.days['2026-11-23'], { version: 'v1', dirty: false, editSeq: sent });
  });

  test('an edit during the upload keeps the day dirty, with the new baseVersion', () => {
    let s = markDirty(emptySyncState('u1'), ['2026-11-23']);
    const sent = s.days['2026-11-23'].editSeq;
    s = markDirty(s, ['2026-11-23']);
    s = onPushed(s, '2026-11-23', sent, 'v4');
    assert.equal(s.days['2026-11-23'].dirty, true);
    assert.equal(s.days['2026-11-23'].version, 'v4');
    assert.deepEqual(pendingDates(s), ['2026-11-23']);
  });

  test('409 with the same content just adopts the server version', () => {
    let s = markDirty(emptySyncState('u1'), ['2026-11-23']);
    const sent = s.days['2026-11-23'].editSeq;
    const local = [ex('A')];
    s = onPushConflict(s, '2026-11-23', sent, { date: '2026-11-23', version: 'v7', schema: 2, data: JSON.parse(JSON.stringify(local)) }, local);
    assert.deepEqual(s.days['2026-11-23'], { version: 'v7', dirty: false, editSeq: sent });
  });

  test('409 with different content is a conflict: kept dirty, no longer pushed', () => {
    let s = markDirty(emptySyncState('u1'), ['2026-11-23']);
    const sent = s.days['2026-11-23'].editSeq;
    s = onPushConflict(s, '2026-11-23', sent, { date: '2026-11-23', version: 'v7', schema: 2, data: [ex('B')] }, [ex('A')]);
    const m = s.days['2026-11-23'];
    assert.equal(m.dirty, true);
    assert.equal(m.version, '', 'baseVersion stays until the user chooses');
    assert.deepEqual(m.conflict, { version: 'v7', data: [ex('B')] });
    assert.deepEqual(pendingDates(s), []);
    assert.equal(countPending(s), 1);
  });

  test('409 "day missing on the server" resets the version so the next push creates it', () => {
    let s = onPushed(markDirty(emptySyncState('u1'), ['2026-11-23']), '2026-11-23', 1, 'v5');
    s = markDirty(s, ['2026-11-23']);
    s = onPushConflict(s, '2026-11-23', 2, { date: '2026-11-23', version: '', schema: 0, data: [] }, [ex('A')]);
    assert.equal(s.days['2026-11-23'].version, '');
    assert.deepEqual(pendingDates(s), ['2026-11-23']);
  });
});

describe('applyPulled', () => {
  const server = (date, version, data, schema = 2) => ({ date, version, schema, data, updated: '' });

  test('clean or unknown days take the server version; versions the device has are skipped', () => {
    let s = onPushed(markDirty(emptySyncState('u1'), ['2026-11-23', '2026-11-25']), '2026-11-23', 1, 'v2');
    s = onPushed(s, '2026-11-25', 1, 'mine');
    const { state, writes } = applyPulled(
      s,
      [server('2026-11-23', 'v3', [ex('A')]), server('2026-11-24', 'v1', [ex('B')]), server('2026-11-25', 'mine', [ex('own push')])],
      none,
    );
    assert.deepEqual(writes.map((w) => [w.date, w.exercises[0].name]), [['2026-11-23', 'A'], ['2026-11-24', 'B']]);
    assert.equal(state.days['2026-11-23'].version, 'v3');
    assert.equal(state.days['2026-11-24'].version, 'v1');
  });

  test('a newer server version of a locally edited day is a conflict, nothing overwritten', () => {
    const s = markDirty(emptySyncState('u1'), ['2026-11-23']);
    const { state, writes } = applyPulled(s, [server('2026-11-23', 'v1', [ex('B')])], () => [ex('A')]);
    assert.deepEqual(writes, []);
    assert.deepEqual(state.days['2026-11-23'].conflict, { version: 'v1', data: [ex('B')] });
  });

  test('old server formats are migrated; a newer format stops sync without changes', () => {
    const { writes } = applyPulled(emptySyncState('u1'), [server('2026-11-23', 'v1', [{ id: 'a', name: 'Row', main: {} }], 1)], none);
    assert.deepEqual(writes[0].exercises[0].groups.map((g) => g.kind), ['work']);
    assert.throws(() => applyPulled(emptySyncState('u1'), [server('2026-11-23', 'v1', [], 3)], none), SchemaTooNewError);
  });
});

describe('lostOnLogin', () => {
  const db = dbWith({ '2026-11-23': [ex('A')], '2026-11-24': [], '2026-11-25': [ex('B')] });

  test('same account loses nothing', () => {
    const mine = markDirty(emptySyncState('u1'), ['2026-11-23']);
    assert.equal(lostOnLogin(mine, 'u1', db), 0);
  });

  test("another account: its unsent days (conflicts included)", () => {
    let other = onPushed(markDirty(emptySyncState('u1'), ['2026-11-23']), '2026-11-23', 1, 'v1');
    assert.equal(lostOnLogin(other, 'u2', db), 0, 'everything is on the server');
    other = markDirty(other, ['2026-11-23', '2026-11-25']);
    other = onPushConflict(other, '2026-11-25', 1, { date: '2026-11-25', version: 'v2', schema: 2, data: [ex('C')] }, [ex('B')]);
    assert.equal(lostOnLogin(other, 'u2', db), 2);
  });

  test('a journal kept without logging in: every day with exercises', () => {
    assert.equal(lostOnLogin(emptySyncState(), 'u1', db), 2);
    assert.equal(lostOnLogin(emptySyncState(), 'u1', emptyDb()), 0);
  });
});

test('sameData ignores key order and undefined fields', () => {
  assert.ok(sameData({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 }));
  assert.ok(sameData({ a: 1, x: undefined }, { a: 1 }));
  assert.ok(!sameData([1, 2], [2, 1]));
  assert.ok(!sameData({ a: '1' }, { a: 1 }));
});

test('retryDelay grows to a 5 minute cap', () => {
  assert.deepEqual([1, 2, 3, 10].map(retryDelay), [5000, 10000, 20000, 300000]);
});

describe('conflict resolution', () => {
  const inConflict = () => {
    const s = markDirty(emptySyncState('u1'), ['2026-11-23']);
    return onPushConflict(s, '2026-11-23', 1, { date: '2026-11-23', version: 'v6', schema: 2, data: [ex('Theirs')] }, [ex('Mine')]);
  };

  test('conflictDays lists both versions', () => {
    assert.deepEqual(conflictDays(inConflict(), () => [ex('Mine')]), [
      { date: '2026-11-23', version: 'v6', mine: [ex('Mine')], server: [ex('Theirs')] },
    ]);
  });

  test('"mine" uploads the local day over the server version (baseVersion = server version)', () => {
    const s = resolveConflict(inConflict(), '2026-11-23', 'mine');
    assert.deepEqual(s.days['2026-11-23'], { version: 'v6', dirty: true, editSeq: 1 });
    assert.deepEqual(pendingDates(s), ['2026-11-23']);
  });

  test('"server" makes the day clean at the server version', () => {
    const s = resolveConflict(inConflict(), '2026-11-23', 'server');
    assert.deepEqual(s.days['2026-11-23'], { version: 'v6', dirty: false, editSeq: 1 });
    assert.equal(countPending(s), 0);
  });

  test('no conflict: unchanged', () => {
    const s = emptySyncState('u1');
    assert.equal(resolveConflict(s, '2026-11-23', 'mine'), s);
  });

  test('discarded copies: newest first, capped', () => {
    let list = [];
    for (let i = 0; i < MAX_DISCARDED_COPIES + 5; i++) list = addDiscarded(list, { date: `d${i}`, at: i, kept: 'mine', discarded: [] });
    assert.equal(list.length, MAX_DISCARDED_COPIES);
    assert.equal(list[0].date, `d${MAX_DISCARDED_COPIES + 4}`);
  });
});

describe('pull', () => {
  test('range: 8 weeks back to the end of next week, whatever the weekday', () => {
    assert.deepEqual(pullRange(new Date(2026, 11, 4)), { from: '2026-10-05', to: '2026-12-13' }); // Friday
    assert.deepEqual(pullRange(new Date(2026, 10, 30)), { from: '2026-10-05', to: '2026-12-13' }); // Monday
    assert.deepEqual(pullRange(new Date(2027, 0, 3)), { from: '2026-11-02', to: '2027-01-10' }); // Sunday, new year
  });

  test('versions: days in range and in the last local training week before it, never-pushed days left out', () => {
    const db = dbWith({ '2026-08-05': [ex('Old')], '2026-08-12': [ex('Last')], '2026-08-13': [], '2026-10-06': [ex('In')] });
    let s = emptySyncState('u1');
    for (const [date, v] of [['2026-08-05', 'a'], ['2026-08-12', 'b'], ['2026-08-13', 'c'], ['2026-10-06', 'd'], ['2026-12-20', 'e']]) {
      s = onPushed(markDirty(s, [date]), date, 1, v); // first edit of each day: editSeq 1
    }
    s = markDirty(s, ['2026-10-07']); // local only
    assert.deepEqual(pullVersions(s, db, '2026-10-05', '2026-12-13'), { '2026-08-12': 'b', '2026-08-13': 'c', '2026-10-06': 'd' });
  });

  test('days missing on the server are uploaded again; conflicts wait', () => {
    let s = onPushed(markDirty(emptySyncState('u1'), ['2026-11-23']), '2026-11-23', 1, 'v1');
    s = onPushConflict(markDirty(s, ['2026-11-24']), '2026-11-24', 1, { date: '2026-11-24', version: 'v9', schema: 2, data: [ex('B')] }, [ex('A')]);
    s = onMissing(s, ['2026-11-23', '2026-11-24']);
    assert.equal(s.days['2026-11-23'].version, '');
    assert.deepEqual(pendingDates(s), ['2026-11-23']);
    assert.ok(s.days['2026-11-24'].conflict);
  });
});

describe('saved sync state', () => {
  test('current state loads as is', () => {
    const saved = {
      userId: 'u1',
      email: 'a@example.com',
      days: { '2026-11-23': { version: 'v1', dirty: false, editSeq: 0 } },
      recent: ['2026-03-02'],
    };
    assert.deepEqual(readSavedState(saved), saved);
    assert.equal(readSavedState({ userId: 'u1', days: {} }).email, null, 'saved before the e-mail was kept');
    assert.deepEqual(readSavedState({ userId: 'u1', days: {} }).recent, [], 'saved before recent weeks were kept');
  });

  test('state from before versions keeps the account and unsent edits', () => {
    const old = {
      userId: 'u1',
      cursor: '2026-12-01 22:00:45.081Z',
      days: { '2026-11-23': { rev: 3, dirty: false, editSeq: 0 }, '2026-11-24': { rev: 1, dirty: true, editSeq: 4 } },
    };
    assert.deepEqual(readSavedState(old), {
      userId: 'u1',
      email: null,
      days: { '2026-11-24': { version: '', dirty: true, editSeq: 4 } },
      recent: [],
    });
  });

  test('broken data is not used', () => {
    for (const bad of [null, 'x', 7, {}, { days: 'x' }, { days: { '2026-11-23': null } }]) assert.equal(readSavedState(bad), null);
  });
});

describe('week window', () => {
  const today = new Date(2026, 11, 4); // Friday; window 2026-10-05 … 2026-12-07 (weeks)
  const pushed = (s, date, v) => onPushed(markDirty(s, [date]), date, s.days[date] ? s.days[date].editSeq + 1 : 1, v);

  test('window: 8 weeks back to the next week', () => {
    assert.ok(inWindow('2026-10-05', today));
    assert.ok(inWindow('2026-12-07', today));
    assert.ok(!inWindow('2026-09-28', today));
    assert.ok(!inWindow('2026-12-14', today));
  });

  test('opened weeks outside the window: most recent first, no duplicates, capped', () => {
    let s = emptySyncState('u1');
    assert.equal(openedWeek(s, '2026-11-30', today), s, 'inside the window: not recorded');
    s = openedWeek(s, '2026-03-02', today);
    s = openedWeek(s, '2026-12-21', today); // a later week counts too
    s = openedWeek(s, '2026-03-02', today);
    assert.deepEqual(s.recent, ['2026-03-02', '2026-12-21']);
    for (let i = 0; i < 30; i++) s = openedWeek(s, dateKey('2025-01-06', i * 7), today);
    assert.equal(s.recent.length, RECENT_WEEKS);
    assert.equal(s.recent[0], dateKey('2025-01-06', 29 * 7));
  });

  test('a week is on the device inside the window or once downloaded (even empty)', () => {
    const db = setDays(emptyDb(), [], ['2026-03-02']);
    assert.ok(weekOnDevice(db, '2026-11-02', today), 'window, even without entries');
    assert.ok(weekOnDevice(db, '2026-03-02', today), 'downloaded, empty on the server');
    assert.ok(!weekOnDevice(db, '2026-03-09', today));
    assert.deepEqual(weekRange('2026-12-28'), { from: '2026-12-28', to: '2027-01-03' });
  });

  test('keeps the window, opened weeks, unsent days and the last training week before each', () => {
    const db = dbWith({
      '2026-01-07': [ex('Opened prev')], // last training before the opened week
      '2026-02-04': [], // emptied day, not a training
      '2026-02-11': [ex('Opened')],
      '2026-05-06': [ex('Unsent')],
      '2026-06-03': [ex('Old')],
      '2026-08-05': [ex('Last before window')],
      '2026-08-12': [],
      '2026-10-07': [ex('In window')],
    });
    let s = emptySyncState('u1');
    for (const date of ['2026-01-07', '2026-02-04', '2026-02-11', '2026-06-03', '2026-08-05', '2026-08-12', '2026-10-07']) {
      s = pushed(s, date, `v-${date}`);
    }
    s = markDirty(s, ['2026-05-06']);
    s = openedWeek(s, '2026-02-09', today);

    assert.deepEqual([...keepWeeks(s, db, today)].filter((w) => w in db.weeks).sort(), [
      '2026-01-05',
      '2026-02-09',
      '2026-05-04',
      '2026-08-03',
      '2026-10-05',
    ]);
    const drop = weeksToDrop(s, db, today);
    assert.deepEqual(drop, ['2026-02-02', '2026-06-01', '2026-08-10']);

    const after = forgetWeeks(s, drop);
    assert.deepEqual(Object.keys(after.days).sort(), ['2026-01-07', '2026-02-11', '2026-05-06', '2026-08-05', '2026-10-07']);
    assert.deepEqual(after.recent, ['2026-02-09']);
    const left = withoutWeeks(db, drop);
    assert.deepEqual(Object.keys(left.weeks).sort(), ['2026-01-05', '2026-02-09', '2026-05-04', '2026-08-03', '2026-10-05']);
    assert.ok(!weekOnDevice(left, '2026-06-01', today), 'dropped week is downloaded again when opened');
  });

  test('a day in conflict keeps its week; once sent, the week can go', () => {
    const db = dbWith({ '2026-04-01': [ex('Mine')], '2026-08-05': [ex('Later')] }); // 2026-04-01 is not the last training
    let s = onPushConflict(markDirty(emptySyncState('u1'), ['2026-04-01']), '2026-04-01', 1, { date: '2026-04-01', version: 'v2', schema: 2, data: [ex('Theirs')] }, [ex('Mine')]);
    assert.deepEqual(weeksToDrop(s, db, today), []);
    s = onPushed(resolveConflict(s, '2026-04-01', 'mine'), '2026-04-01', 1, 'v3');
    assert.deepEqual(weeksToDrop(s, db, today), ['2026-03-30']);
  });

  test('an edit after the week was dropped keeps its unsent day', () => {
    let s = pushed(emptySyncState('u1'), '2026-04-01', 'v1');
    s = markDirty(s, ['2026-04-02']);
    const after = forgetWeeks(s, ['2026-03-30']);
    assert.deepEqual(Object.keys(after.days), ['2026-04-02']);
  });
});
