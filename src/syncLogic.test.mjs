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
  emptySyncState,
  forUser,
  markDirty,
  onMissing,
  onPushConflict,
  onPushed,
  pendingDates,
  pullRange,
  pullVersions,
  readSavedState,
  resolveConflict,
  retryDelay,
  sameData,
  setDays,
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

describe('forUser', () => {
  test('same account keeps state; another account starts over and queues every local day', () => {
    const db = dbWith({ '2026-11-23': [ex('A')], '2026-11-24': [] });
    const mine = onPushed(markDirty(emptySyncState('u1'), ['2026-11-23']), '2026-11-23', 1, 'v3');
    assert.equal(forUser(mine, 'u1', db), mine);

    const cleared = markDirty(emptySyncState(null), ['2026-11-25']); // emptied while logged out
    const s = forUser(cleared, 'u2', db);
    assert.equal(s.userId, 'u2');
    assert.deepEqual(pendingDates(s), ['2026-11-23'], 'empty days never go up: login clears nothing on the server');
    assert.ok(Object.values(s.days).every((m) => m.version === ''));
  });

  test('login merge: device-only up, server-only down, same = no-op, different = conflict', () => {
    const local = dbWith({
      '2026-11-02': [ex('Device only')],
      '2026-11-09': [ex('Same')],
      '2026-11-16': [ex('Mine')],
      '2026-11-17': [], // emptied day: not a reason to touch the server
    });
    const server = {
      '2026-11-09': { date: '2026-11-09', version: 'v2', schema: 2, data: [ex('Same')] },
      '2026-11-16': { date: '2026-11-16', version: 'v5', schema: 2, data: [ex('Theirs')] },
      '2026-11-17': { date: '2026-11-17', version: 'v1', schema: 2, data: [ex('Kept')] },
      '2026-11-23': { date: '2026-11-23', version: 'v1', schema: 2, data: [ex('Server only')] },
    };
    const dayOf = (date) => {
      const { week, day } = fromDateKey(date);
      return local.weeks[week]?.days[day] ?? [];
    };

    let s = forUser(emptySyncState(null), 'u1', local);
    const pushed = [];
    for (const date of pendingDates(s)) {
      const seq = s.days[date].editSeq;
      if (server[date]) s = onPushConflict(s, date, seq, server[date], dayOf(date));
      else {
        pushed.push(date);
        s = onPushed(s, date, seq, 'new');
      }
    }
    const { state, writes } = applyPulled(s, [...Object.values(server), { date: '2026-11-02', version: 'new', schema: 2, data: [ex('Device only')] }], dayOf);

    assert.deepEqual(pushed, ['2026-11-02']);
    assert.deepEqual(writes.map((w) => [w.date, w.exercises[0].name]), [['2026-11-17', 'Kept'], ['2026-11-23', 'Server only']]);
    assert.deepEqual(state.days['2026-11-09'], { version: 'v2', dirty: false, editSeq: 1 });
    assert.deepEqual(state.days['2026-11-16'].conflict, { version: 'v5', data: [ex('Theirs')] });
    assert.deepEqual(Object.keys(state.days).filter((d) => state.days[d].dirty), ['2026-11-16']);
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
    const saved = { userId: 'u1', days: { '2026-11-23': { version: 'v1', dirty: false, editSeq: 0 } } };
    assert.deepEqual(readSavedState(saved), saved);
  });

  test('state from before versions (rev + cursor) and broken data are not used', () => {
    const old = { userId: 'u1', cursor: '2026-12-01 22:00:45.081Z', days: { '2026-11-23': { rev: 3, dirty: false, editSeq: 0 } } };
    for (const bad of [old, null, 'x', 7, {}, { days: 'x' }]) assert.equal(readSavedState(bad), null);
  });
});
