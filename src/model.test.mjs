// Unit tests for the domain model. Run: npm test (node --test; Node strips TS types natively).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  changeKind,
  copyDayTo,
  emptyDb,
  formatGroup,
  groupLabel,
  groupTotals,
  insertGroup,
  migrate,
  newGroup,
} from './model.ts';

const g = (kind, fields = {}) => ({ ...newGroup(kind), ...fields });
const kinds = (groups) => groups.map((x) => x.kind);

describe('migrate', () => {
  test('v1 main + drops become ordered work/drop groups; effort is dropped', () => {
    const v1 = {
      version: 1,
      weeks: {
        '2026-11-23': {
          days: {
            0: [
              {
                id: 'a',
                name: 'Squat',
                perSide: true,
                main: { weight: '100', sets: '3', reps: '5' },
                drops: [{ weight: '80', sets: '1', reps: '8' }],
                effort: '8',
                effortType: 'rpe',
              },
            ],
          },
        },
      },
    };
    const db = migrate(v1);
    const [ex] = db.weeks['2026-11-23'].days[0];
    assert.equal(db.version, 2);
    assert.equal(ex.name, 'Squat');
    assert.equal(ex.perSide, true);
    assert.deepEqual(kinds(ex.groups), ['work', 'drop']);
    assert.deepEqual(
      ex.groups.map(({ weight, sets, reps }) => [weight, sets, reps]),
      [['100', '3', '5'], ['80', '1', '8']],
    );
    assert.ok(!('effort' in ex) && !('effortType' in ex) && !('main' in ex));
  });

  test('v2 is returned unchanged', () => {
    const v2 = emptyDb();
    assert.equal(migrate(v2), v2);
  });

  test('garbage throws', () => {
    assert.throws(() => migrate(null));
    assert.throws(() => migrate({ version: 2 }));
  });
});

describe('formatGroup / groupTotals', () => {
  test('per hand + per side', () => {
    const grp = g('work', { weight: '20', sets: '3', reps: '5' });
    const opts = { perHand: true, perSide: true };
    assert.equal(formatGroup(grp, opts), '2×20 kg · 3×5|5');
    assert.equal(groupTotals(grp, opts), '40 kg · 10 powt./serię · 30 powt.');
  });

  test('cluster shows the mini-set breakdown', () => {
    const grp = g('work', { weight: '95', sets: '3', reps: '1', clusters: '5', restSec: '30' });
    const opts = { cluster: true };
    assert.equal(formatGroup(grp, opts), '95 kg · 3×(1+1+1+1+1) · 30s');
    assert.equal(groupTotals(grp, opts), '95 kg · 1+1+1+1+1 powt./serię · 15 powt.');
  });

  test('plain set', () => {
    const grp = g('work', { weight: '100', sets: '3', reps: '8' });
    assert.equal(formatGroup(grp, {}), '100 kg · 3×8');
    assert.equal(groupTotals(grp, {}), '100 kg · 8 powt./serię · 24 powt.');
  });
});

describe('set block ordering', () => {
  test('insertGroup puts each kind in its natural place', () => {
    let groups = [g('work'), g('drop')];
    groups = insertGroup(groups, g('ramp'));
    groups = insertGroup(groups, g('work'));
    assert.deepEqual(kinds(groups), ['ramp', 'work', 'work', 'drop']);
  });

  test('changeKind moves the block to the new kind’s place', () => {
    const groups = [g('ramp'), g('work'), g('drop')];
    const next = changeKind(groups, groups[2].id, 'ramp');
    assert.deepEqual(kinds(next), ['ramp', 'ramp', 'work']);
    assert.equal(next[1].id, groups[2].id);
  });

  test('labels', () => {
    assert.equal(groupLabel([g('work')], 0), 'Seria główna');
    const groups = [g('ramp'), g('work'), g('work'), g('drop')];
    assert.deepEqual(
      groups.map((_, i) => groupLabel(groups, i)),
      ['Rampa 1', 'Seria 1', 'Seria 2', 'Drop 1'],
    );
  });
});

describe('copyDayTo', () => {
  const ex = (id, name) => ({ id, name, groups: [g('work', { weight: '50' })] });
  const db = {
    version: 2,
    weeks: {
      '2026-11-23': { days: { 0: [ex('a', 'Squat')], 2: [ex('b', 'Bench')] } },
    },
  };

  test('replace onto another week, with fresh ids', () => {
    const next = copyDayTo(db, { week: '2026-11-23', day: 0 }, { week: '2026-11-30', day: 3 }, 'replace');
    const [copy] = next.weeks['2026-11-30'].days[3];
    assert.equal(copy.name, 'Squat');
    assert.notEqual(copy.id, 'a');
    assert.notEqual(copy.groups[0].id, db.weeks['2026-11-23'].days[0][0].groups[0].id);
    assert.equal(db.weeks['2026-11-30'], undefined, 'source db is not mutated');
  });

  test('append keeps what was there', () => {
    const next = copyDayTo(db, { week: '2026-11-23', day: 0 }, { week: '2026-11-23', day: 2 }, 'append');
    assert.deepEqual(next.weeks['2026-11-23'].days[2].map((e) => e.name), ['Bench', 'Squat']);
  });
});
