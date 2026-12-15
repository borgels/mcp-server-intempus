import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MIN_GROUP,
  employmentsOf,
  isOwnSicknessType,
  mergeGroups,
  fixedPeriod,
  periodKind,
  sickLeaveByGroup,
  tenureByGroup,
  turnoverByGroup,
} from '../src/intempus/hr-figures.js';
import { FakeIntempus, uri } from './fake-intempus.js';

/** Today in these tests: 15 December 2026, so the last whole month is November 2026. */
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T10:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

const NAMES = ['Ane', 'Bent', 'Carla', 'Dorte', 'Erik', 'Frida', 'Gorm', 'Hanne', 'Ib', 'Jytte', 'Kaj', 'Lis', 'Mads', 'Nina', 'Ole', 'Pia'];

interface Person {
  id: number;
  department: number | null;
  contracts: Array<[string, string | null]>;
  seniority?: string;
}

/**
 * A company: Lager (department 1) 6 people and one who left in August, Kontor (2) 5, Salg (3) 2, Ledelse (4) 1. Salg
 * and Ledelse are 3 together, under five, so they go into the smallest line shown (Kontor).
 */
function company(): Person[] {
  const people: Person[] = [];
  let id = 1;
  for (let n = 0; n < 6; n++) people.push({ id: id++, department: 1, contracts: [['2020-01-01', null]] });
  people.push({ id: id++, department: 1, contracts: [['2026-03-01', '2026-08-31']] });
  for (let n = 0; n < 5; n++) people.push({ id: id++, department: 2, contracts: [['2022-01-01', null]] });
  for (let n = 0; n < 2; n++) people.push({ id: id++, department: 3, contracts: [['2024-01-01', null]] });
  people.push({ id: id++, department: 4, contracts: [['2016-01-01', null]] });
  return people;
}

function world(people: Person[], extra: Record<string, Array<Record<string, unknown> & { id: number }>> = {}): FakeIntempus {
  return new FakeIntempus({
    department: [
      { id: 1, name: 'Lager' },
      { id: 2, name: 'Kontor' },
      { id: 3, name: 'Salg' },
      { id: 4, name: 'Ledelse' },
    ],
    employee: people.map(person => ({
      id: person.id,
      name: NAMES[(person.id - 1) % NAMES.length],
      email: `${NAMES[(person.id - 1) % NAMES.length]!.toLowerCase()}@example.com`,
      department: person.department === null ? null : uri('department', person.department),
      seniority_date: person.seniority ?? null,
      contract: person.contracts.map(([start, end], index) => ({ id: person.id * 10 + index, start_date: start, end_date: end })),
    })),
    work_type: [
      { id: 70, name: 'Sygdom', vacation_or_leave: true },
      { id: 71, name: 'Barn syg', vacation_or_leave: true },
      { id: 72, name: 'Ferie', vacation_or_leave: true },
      { id: 73, name: 'Projekttimer', vacation_or_leave: false },
    ],
    ...extra,
  });
}

/** 10 norm hours on 2 November for everyone employed then. */
function normFor(people: Person[]) {
  return people
    .filter(person => person.contracts.some(([start, end]) => start <= '2026-11-02' && (end === null || end >= '2026-11-02')))
    .map(person => ({ id: 5000 + person.id, employee: uri('employee', person.id), start_date: '2026-11-02', amount: '10', working_hours: true, is_draft: false }));
}

const sick = (id: number, employee: number, worktype: number, start: string, amount: string, end?: string) => ({
  id,
  employee: uri('employee', employee),
  worktype: uri('work_type', worktype),
  start_date: start,
  ...(end ? { end_date: end } : {}),
  amount,
  work_type_unit: 'timer',
  note: 'Influenza',
  approved: true,
});

function noPersonIn(result: unknown): void {
  const text = JSON.stringify(result);
  for (const name of NAMES) expect(text).not.toContain(name);
  expect(text).not.toContain('example.com');
  expect(text).not.toContain('Influenza');
  expect(text).not.toMatch(/"(employee|employeeId|employee_id|id|name|note)"/);
}

describe('periods', () => {
  it('are one calendar month, quarter or year that has ended', () => {
    expect(fixedPeriod(undefined, undefined, 'month')).toEqual({ fromDate: '2026-11-01', toDate: '2026-11-30', months: 1, kind: 'month' });
    expect(fixedPeriod(undefined, undefined, 'year')).toEqual({ fromDate: '2025-01-01', toDate: '2025-12-31', months: 12, kind: 'year' });
    expect(fixedPeriod('2026-02', undefined, 'year')).toEqual({ fromDate: '2026-02-01', toDate: '2026-02-28', months: 1, kind: 'month' });
    expect(fixedPeriod(undefined, '2026-03', 'year')).toEqual({ fromDate: '2026-03-01', toDate: '2026-03-31', months: 1, kind: 'month' });
    expect(fixedPeriod('2026-07', '2026-09', 'month')).toEqual({ fromDate: '2026-07-01', toDate: '2026-09-30', months: 3, kind: 'quarter' });
    expect(fixedPeriod('2025-01', '2025-12', 'month')).toEqual({ fromDate: '2025-01-01', toDate: '2025-12-31', months: 12, kind: 'year' });
  });

  it('refuse every other span, and a period that has not ended, with the choices', () => {
    for (const [from, to] of [
      ['2026-05', '2026-04'],
      ['2026-01', '2026-02'],
      ['2026-02', '2026-04'],
      ['2026-01', '2026-06'],
      ['2025-12', '2026-11'],
      ['2024-01', '2025-12'],
      ['2025-02', '2026-01'],
    ] as const) {
      expect(() => fixedPeriod(from, to, 'month'), `${from}..${to}`).toThrow(/fixed periods only.*calendar quarter/);
    }
    expect(() => fixedPeriod(undefined, '2026-12', 'month')).toThrow(/has not ended/);
    expect(() => fixedPeriod('2026-10', '2026-12', 'month')).toThrow(/has not ended/);
    expect(() => fixedPeriod('2026-01', '2026-12', 'month')).toThrow(/has not ended/);
    expect(periodKind('2026-04', '2026-06')).toBe('quarter');
    expect(periodKind('2026-03', '2026-05')).toBeUndefined();
  });
});

describe('own sickness', () => {
  it('is an absence type named as sickness, not about a child, pregnancy or leave', () => {
    const type = (name: string, vacation_or_leave = true) => ({ id: 1, name, vacation_or_leave });
    for (const name of ['Sygdom', 'Syg', 'Sygedag', 'Delvis sygdom', 'Langtidssygdom', 'Korttidssyg', 'Sick leave', 'Illness']) expect(isOwnSicknessType(type(name))).toBe(true);
    for (const name of ['Barn syg', 'Barns 1. sygedag', 'Graviditetsbetinget sygdom', 'Barsel', 'Ferie', 'Afspadsering']) {
      expect(isOwnSicknessType(type(name))).toBe(false);
    }
    expect(isOwnSicknessType(type('Sygdom', false))).toBe(false);
  });
});

describe('employments', () => {
  it('joins contracts without a day between them and starts afresh after a gap', () => {
    const employee = (contracts: Array<[string, string | null]>) => ({
      id: 1,
      contract: contracts.map(([start_date, end_date], id) => ({ id, start_date, end_date })),
    });
    expect(employmentsOf(employee([['2020-01-01', '2021-12-31'], ['2022-01-01', null]]))).toEqual([{ start: '2020-01-01', end: null }]);
    expect(employmentsOf(employee([['2020-01-01', '2021-06-30'], ['2022-01-01', null]]))).toEqual([
      { start: '2020-01-01', end: '2021-06-30' },
      { start: '2022-01-01', end: null },
    ]);
  });
});

describe('mergeGroups', () => {
  const add = (a: number, b: number) => a + b;
  const zero = () => 0;

  it('never shows a line under five, and shows the small groups together when they are five or more', () => {
    const merged = mergeGroups(
      [
        { name: 'A', kind: 'department', people: 9, sums: 9 },
        { name: 'B', kind: 'department', people: 3, sums: 3 },
        { name: null, kind: 'noDepartment', people: 2, sums: 2 },
      ],
      add,
      zero,
    );
    expect(merged.map(line => [line.name, line.kind, line.people, line.mergedGroups])).toEqual([
      ['A', 'department', 9, 0],
      [null, 'other', 5, 2],
    ]);
  });

  it('puts small groups under five together into the smallest line shown', () => {
    const merged = mergeGroups(
      [
        { name: 'A', kind: 'department', people: 9, sums: 9 },
        { name: 'B', kind: 'department', people: 6, sums: 6 },
        { name: 'C', kind: 'department', people: 1, sums: 1 },
      ],
      add,
      zero,
    );
    expect(merged.map(line => [line.name, line.people, line.sums, line.mergedGroups])).toEqual([
      ['A', 9, 9, 0],
      ['B', 7, 7, 1],
    ]);
    for (const line of merged) expect(line.people).toBeGreaterThanOrEqual(MIN_GROUP);
  });
});

describe('sickness absence by department', () => {
  it('divides own-sickness hours by planned norm hours for the last whole month, small groups merged', async () => {
    const people = company();
    const fake = world(people, {
      planned_work_report: normFor(people),
      work_report: [
        sick(800, 1, 70, '2026-11-02', '5'),
        // A child's sickness is not counted.
        sick(801, 2, 71, '2026-11-02', '10'),
        // Outside the period.
        sick(802, 3, 70, '2026-10-15', '7'),
        // Waiting for approval: not counted.
        { ...sick(803, 4, 70, '2026-11-02', '4'), approved: false },
      ],
    });
    const result = await sickLeaveByGroup(fake.client(), {});
    expect(result.period).toEqual({ fromDate: '2026-11-01', toDate: '2026-11-30', months: 1, kind: 'month' });
    expect(result.countedAbsenceTypes).toEqual(['Sygdom']);
    expect(result.otherAbsenceTypes).toEqual(['Barn syg', 'Ferie']);
    expect(result.explanation).toBeNull();
    expect(result.groups).toEqual([
      { group: 'Kontor', kind: 'department', mergedGroups: 2, people: 8, normHours: 80, sickHours: 0, sickLeavePercent: 0 },
      { group: 'Lager', kind: 'department', mergedGroups: 0, people: 6, normHours: 60, sickHours: 5, sickLeavePercent: 8.3 },
    ]);
    expect(result.total).toEqual({ people: 14, normHours: 140, sickHours: 5, sickLeavePercent: 3.6 });
    expect(result.unapprovedSickHours).toBe(4);
    expect(result.peopleWithoutNormHours).toBe(0);
    noPersonIn(result);
  });

  it('counts only the part of a registration over several days that lies in the period', async () => {
    const people = company();
    const norm = normFor(people);
    norm.push({ id: 6001, employee: uri('employee', 1), start_date: '2026-10-30', amount: '10', working_hours: true, is_draft: false });
    const fake = world(people, { planned_work_report: norm, work_report: [sick(800, 1, 70, '2026-10-30', '20', '2026-11-02')] });
    const result = await sickLeaveByGroup(fake.client(), {});
    expect(result.groups.find(line => line.group === 'Lager')!.sickHours).toBe(10);
  });

  it('counts only the part in the period of a registration that runs past its end', async () => {
    const people = company();
    const norm = normFor(people);
    norm.push({ id: 6002, employee: uri('employee', 1), start_date: '2026-11-30', amount: '10', working_hours: true, is_draft: false });
    norm.push({ id: 6003, employee: uri('employee', 1), start_date: '2026-12-01', amount: '10', working_hours: true, is_draft: false });
    const fake = world(people, { planned_work_report: norm, work_report: [sick(800, 1, 70, '2026-11-30', '20', '2026-12-01')] });
    const result = await sickLeaveByGroup(fake.client(), {});
    expect(result.groups.find(line => line.group === 'Lager')!.sickHours).toBe(10);
  });

  it('counts people employed without norm time, beside the figure', async () => {
    const people = company();
    const fake = world(people, { planned_work_report: normFor(people).slice(1), work_report: [] });
    const result = await sickLeaveByGroup(fake.client(), {});
    expect(result.peopleWithoutNormHours).toBe(1);
  });

  it('gives no figure for part of a month, and none when the company is under five', async () => {
    const people = company().slice(0, 4);
    const fake = world(people, { planned_work_report: normFor(people), work_report: [sick(800, 1, 70, '2026-11-02', '5')] });
    await expect(sickLeaveByGroup(fake.client(), { toMonth: '2026-12' })).rejects.toThrow(/has not ended/);
    const result = await sickLeaveByGroup(fake.client(), {});
    expect(result.groups).toEqual([]);
    expect(result.total).toBeNull();
    expect(result.explanation).toMatch(/fewer than 5/);
  });

  it('gives no figure when no absence type is named as sickness', async () => {
    const people = company();
    const fake = world(people, { planned_work_report: normFor(people), work_type: [{ id: 72, name: 'Ferie', vacation_or_leave: true }] });
    const result = await sickLeaveByGroup(fake.client(), {});
    expect(result.total).toBeNull();
    expect(result.explanation).toMatch(/no absence work type named as sickness/);
  });
});

describe('staff turnover by department', () => {
  it('divides leavers by the average employed over a quarter', async () => {
    const result = await turnoverByGroup(world(company()).client(), { fromMonth: '2026-07', toMonth: '2026-09' });
    expect(result.period).toEqual({ fromDate: '2026-07-01', toDate: '2026-09-30', months: 3, kind: 'quarter' });
    expect(result.groups).toEqual([
      {
        group: 'Kontor',
        kind: 'department',
        mergedGroups: 2,
        people: 8,
        employedAtStart: 8,
        employedAtEnd: 8,
        averageEmployed: 8,
        leavers: 0,
        leaversWithinFirstYear: 0,
        turnoverPercent: 0,
      },
      {
        group: 'Lager',
        kind: 'department',
        mergedGroups: 0,
        people: 7,
        employedAtStart: 7,
        employedAtEnd: 6,
        averageEmployed: 6.5,
        leavers: 1,
        leaversWithinFirstYear: 1,
        turnoverPercent: 15.4,
      },
    ]);
    expect(result.total).toMatchObject({ people: 15, leavers: 1, averageEmployed: 14.5, turnoverPercent: 6.9 });
    noPersonIn(result);
  });

  it('does not count a new contract right after the last one as leaving', async () => {
    const people = company();
    people[0]!.contracts = [['2020-01-01', '2026-05-31'], ['2026-06-01', null]];
    const result = await turnoverByGroup(world(people).client(), { fromMonth: '2026-04', toMonth: '2026-06' });
    expect(result.total).toMatchObject({ leavers: 0 });
  });
});

describe('staff turnover, more', () => {
  it('counts a person with two ended employments in the period once', async () => {
    const people = company();
    people[6]!.contracts = [['2025-01-01', '2025-03-31'], ['2025-06-01', '2025-08-31']];
    // The default: the last whole calendar year, 2025.
    const result = await turnoverByGroup(world(people).client(), {});
    expect(result.period.kind).toBe('year');
    expect(result.total).toMatchObject({ leavers: 1, leaversWithinFirstYear: 1 });
  });

  it('gives no figure when not everything could be read', async () => {
    const fake = world(company());
    fake.failWhen = (_method, path) => (path.startsWith('department') ? new Response('', { status: 500 }) : undefined);
    await expect(turnoverByGroup(fake.client(), {})).rejects.toThrow();
  });
});

describe('sickness registered in days', () => {
  it("counts a day as that day's norm hours, spread over the planned working days", async () => {
    const people = company();
    // One day on 2 November, which has 10 norm hours.
    const days = { ...sick(810, 1, 70, '2026-11-02', '1'), work_type_unit: 'dage' };
    const result = await sickLeaveByGroup(world(people, { planned_work_report: normFor(people), work_report: [days] }).client(), {});
    expect(result.explanation).toBeNull();
    expect(result.groups.find(line => line.group === 'Lager')!.sickHours).toBe(10);
  });

  it('counts days on no planned working day as 0 hours, and never more days than working days', async () => {
    const people = company();
    const weekend = { ...sick(810, 1, 70, '2026-11-07', '1'), work_type_unit: 'dage' };
    const tooMany = { ...sick(811, 2, 70, '2026-11-02', '3'), work_type_unit: 'dage' };
    const result = await sickLeaveByGroup(world(people, { planned_work_report: normFor(people), work_report: [weekend, tooMany] }).client(), {});
    expect(result.explanation).toBeNull();
    // Person 1: 0 hours; person 2: 3 days on one working day, capped at that day's 10 norm hours.
    expect(result.groups.find(line => line.group === 'Lager')!.sickHours).toBe(10);
  });

  it('gives no figure for another unit, but says it only when there would be a figure', async () => {
    const people = company();
    const km = { ...sick(810, 1, 70, '2026-11-02', '1'), work_type_unit: 'km' };
    const before = { ...sick(811, 1, 70, '2026-10-01', '1'), work_type_unit: 'km' };
    const big = await sickLeaveByGroup(world(people, { planned_work_report: normFor(people), work_report: [km] }).client(), {});
    expect(big.total).toBeNull();
    expect(big.explanation).toMatch(/neither hours nor days/);
    // Before the period it does not block the figure.
    const earlier = await sickLeaveByGroup(world(people, { planned_work_report: normFor(people), work_report: [before] }).client(), {});
    expect(earlier.total).not.toBeNull();
    // Under five people: only that the group is too small, never that someone was sick.
    const few = people.slice(0, 4);
    const small = await sickLeaveByGroup(world(few, { planned_work_report: normFor(few), work_report: [km] }).client(), {});
    expect(small.explanation).toMatch(/fewer than 5/);
  });

  it('refuses a span that is not a month, a quarter or a year', async () => {
    const fake = world(company(), { planned_work_report: [], work_report: [] });
    await expect(sickLeaveByGroup(fake.client(), { fromMonth: '2026-09', toMonth: '2026-10' })).rejects.toThrow(/fixed periods only/);
    await expect(turnoverByGroup(fake.client(), { fromMonth: '2025-12', toMonth: '2026-11' })).rejects.toThrow(/fixed periods only/);
  });
});

describe('length of service by department', () => {
  it('averages the years from the start of the current employment to the end of the last whole month', async () => {
    const people = company().filter(person => person.contracts[0]![1] === null);
    // A seniority date set by hand in Intempus is not read: the current employment decides.
    people[0]!.seniority = '2010-01-01';
    // Contracts in a row are one employment; after a gap, the new employment counts.
    people[1]!.contracts = [['2010-01-01', '2015-12-31'], ['2016-01-01', null]];
    people[2]!.contracts = [['2010-01-01', '2015-06-30'], ['2020-01-01', null]];
    const result = await tenureByGroup(world(people).client(), {});
    expect(result.referenceDay).toBe('2026-11-30');
    expect(result).not.toHaveProperty('startDates');
    const lager = result.groups.find(line => line.group === 'Lager')!;
    expect(lager.people).toBe(6);
    // (5 × 6.91 years from 2020-01-01 + 16.91 from 2010-01-01) / 6 = 8.58, in whole years.
    expect(lager.averageYears).toBe(9);
    expect(result.groups.map(line => [line.group, line.people])).toEqual([
      ['Kontor', 8],
      ['Lager', 6],
    ]);
    noPersonIn(result);
  });

  it('counts on the last day of a month that has ended, and refuses one that has not', async () => {
    const result = await tenureByGroup(world(company()).client(), { asOfMonth: '2026-06' });
    expect(result.referenceDay).toBe('2026-06-30');
    // The leaver was employed on 30 June.
    expect(result.total?.people).toBe(15);
    await expect(tenureByGroup(world(company()).client(), { asOfMonth: '2026-12' })).rejects.toThrow(/has not ended/);
  });
});
