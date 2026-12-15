import { idFromUri, type IntempusClient, type IntempusObject } from './client.js';
import { addDays, today } from './format.js';
import { contractsOf, readEmployees } from './identity.js';
import { isDayUnit, isHourUnit, toNano } from './hours.js';
import { IntempusToolError } from '../errors.js';

/**
 * HR figures for groups of at least five people: sickness absence, staff turnover and length of service per
 * department. Read from Intempus on every call and never kept.
 *
 * The answer never holds a name, an employee id, a date of one person, a note or an absence reason: only group names
 * (Intempus departments), counts, the figures and the names of the work types counted as own sickness. Every line
 * covers at least MIN_GROUP people; smaller groups are merged (mergeGroups), and a company under MIN_GROUP gets no
 * figure. There is no group or person filter.
 */

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type JsonSchema = { [key: string]: JsonValue };

/** The fewest people a line of an HR figure covers. */
export const MIN_GROUP = 5;
/**
 * What a line is: one department (`group` is its name, null when it has none), the employees without a department
 * (noDepartment), or the smaller groups merged (other). A neutral value, so the host says it in the person's language.
 */
export type LineKind = 'department' | 'noDepartment' | 'other';
export const LINE_KINDS: readonly LineKind[] = ['department', 'noDepartment', 'other'];
/** The most rows one figure reads of a kind (100 pages of 1000, well inside the rate limit). */
export const MAX_ROWS = 100_000;

// ---------------------------------------------------------------- periods

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** The last day of a month (YYYY-MM). */
export function lastDayOf(month: string): string {
  const [year, number] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
}

/** The month `count` months after `month` (negative for before). */
export function addMonths(month: string, count: number): string {
  const [year, number] = month.split('-').map(Number) as [number, number];
  const index = year * 12 + (number - 1) + count;
  return `${String(Math.floor(index / 12)).padStart(4, '0')}-${String((index % 12) + 1).padStart(2, '0')}`;
}

/** The last month that has ended (in Denmark). */
function lastWholeMonth(): string {
  return addMonths(today().slice(0, 7), -1);
}

function checkMonth(month: string | undefined): void {
  if (month !== undefined && (!MONTH.test(month) || Number(month.slice(0, 4)) < 1900)) {
    throw new IntempusToolError('Refused: a month must be written YYYY-MM. Nothing was sent.');
  }
}

/** The periods a figure is given for: fixed ones only, so no two answers can be subtracted to show a smaller span. */
export type PeriodKind = 'month' | 'quarter' | 'year';
export const PERIOD_KINDS: readonly PeriodKind[] = ['month', 'quarter', 'year'];

export const PERIOD_CHOICES =
  'Choose one whole calendar month (fromMonth and toMonth the same, or only one of them), one calendar quarter ' +
  '(fromMonth 2025-01, -04, -07 or -10 and toMonth two months later) or one calendar year (2025-01 to 2025-12), that has ended.';

/** The kind of a span of months, or undefined when it is not one whole month, quarter or year. */
export function periodKind(from: string, to: string): PeriodKind | undefined {
  if (from === to) return 'month';
  const month = Number(from.slice(5, 7));
  if ([1, 4, 7, 10].includes(month) && addMonths(from, 2) === to) return 'quarter';
  if (month === 1 && to === `${from.slice(0, 4)}-12`) return 'year';
  return undefined;
}

/** The last calendar year that has ended. */
function lastWholeYear(): string {
  const last = lastWholeMonth();
  const year = Number(last.slice(0, 4)) - (last.endsWith('-12') ? 0 : 1);
  return String(year).padStart(4, '0');
}

/**
 * The period of a figure: one whole calendar month, one calendar quarter or one calendar year, that has ended. Without
 * months the default (the last whole month, or the last whole calendar year); with only one of them, that month. Any
 * other span is refused with the choices, so two answers can never be subtracted to give a part of a period.
 */
export function fixedPeriod(
  fromMonth: string | undefined,
  toMonth: string | undefined,
  fallback: 'month' | 'year',
): { fromDate: string; toDate: string; months: number; kind: PeriodKind } {
  checkMonth(fromMonth);
  checkMonth(toMonth);
  let from = fromMonth ?? toMonth;
  let to = toMonth ?? fromMonth;
  if (from === undefined || to === undefined) {
    if (fallback === 'month') from = to = lastWholeMonth();
    else [from, to] = [`${lastWholeYear()}-01`, `${lastWholeYear()}-12`];
  }
  const kind = periodKind(from, to);
  if (kind === undefined) throw new IntempusToolError(`Refused: the figure is given for fixed periods only. ${PERIOD_CHOICES} Nothing was sent.`);
  if (to > lastWholeMonth()) {
    throw new IntempusToolError(
      `Refused: ${to} has not ended yet, and the figure is given for whole periods only. The last whole month is ${lastWholeMonth()}. Nothing was sent.`,
    );
  }
  return { fromDate: `${from}-01`, toDate: lastDayOf(to), months: kind === 'month' ? 1 : kind === 'quarter' ? 3 : 12, kind };
}

/** The reference day of the length of service: the last day of a month that has ended (default the last whole month). */
export function referenceDay(asOfMonth: string | undefined): string {
  checkMonth(asOfMonth);
  const month = asOfMonth ?? lastWholeMonth();
  if (month > lastWholeMonth()) {
    throw new IntempusToolError(
      `Refused: the reference day is the last day of a month that has ended, and ${month} has not ended yet. The last whole month is ${lastWholeMonth()}. Nothing was sent.`,
    );
  }
  return lastDayOf(month);
}

// ---------------------------------------------------------------- groups

/** The group of an employee: the department of the employee in Intempus (one per employee). */
interface GroupKey {
  key: string;
  name: string | null;
  kind: LineKind;
}

function groupOf(employee: IntempusObject, departments: ReadonlyMap<number, string>): GroupKey {
  const id = idFromUri(employee.department) ?? (isObject(employee.department) ? Number(employee.department.id) : undefined);
  if (id === undefined || !Number.isFinite(id)) return { key: 'none', name: null, kind: 'noDepartment' };
  const embedded = isObject(employee.department) && typeof employee.department.name === 'string' ? employee.department.name : undefined;
  const flat = typeof employee.department__name === 'string' ? employee.department__name : undefined;
  const name = (departments.get(id) ?? embedded ?? flat ?? '').trim();
  return { key: `d${id}`, name: name || null, kind: 'department' };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The most employees read (identity.ts, readEmployees); a list that long may be cut short. */
const MAX_EMPLOYEES = 10_000;
const employeesComplete = (employees: IntempusObject[]): boolean => employees.length < MAX_EMPLOYEES;

async function readDepartments(client: IntempusClient): Promise<{ names: Map<number, string>; complete: boolean }> {
  const result = await client.listAll<IntempusObject>('department/', {}, 10_000);
  return {
    names: new Map(result.items.map(row => [Number(row.id), typeof row.name === 'string' ? row.name : ''] as const)),
    complete: !result.truncated,
  };
}

/** A group while adding up: the people counted, and the sums the figure is made of. */
export interface GroupSums<S> {
  name: string | null;
  kind: LineKind;
  people: number;
  sums: S;
}

/** One line of the answer, after merging. */
export interface MergedGroup<S> extends GroupSums<S> {
  /** The groups of fewer than MIN_GROUP that went into this line (0 for a line of one group). */
  mergedGroups: number;
}

/**
 * The lines of an answer: every group of at least MIN_GROUP people as it is; the smaller ones merged into one line of
 * kind other. When that is under MIN_GROUP too, it goes into the smallest line shown. So every line covers at least
 * MIN_GROUP people, and no small group is the difference between the total and the other lines. Departments by name,
 * then noDepartment, then other.
 */
export function mergeGroups<S>(groups: ReadonlyArray<GroupSums<S>>, add: (a: S, b: S) => S, zero: () => S): MergedGroup<S>[] {
  const big: MergedGroup<S>[] = groups.filter(group => group.people >= MIN_GROUP).map(group => ({ ...group, mergedGroups: 0 }));
  const small = groups.filter(group => group.people > 0 && group.people < MIN_GROUP);
  if (small.length > 0) {
    const others: MergedGroup<S> = {
      name: null,
      kind: 'other',
      people: small.reduce((sum, group) => sum + group.people, 0),
      sums: small.reduce((sum, group) => add(sum, group.sums), zero()),
      mergedGroups: small.length,
    };
    if (others.people >= MIN_GROUP || big.length === 0) {
      big.push(others);
    } else {
      const smallest = big.reduce((a, b) => (b.people < a.people || (b.people === a.people && byLine(b, a) > 0) ? b : a));
      smallest.people += others.people;
      smallest.sums = add(smallest.sums, others.sums);
      smallest.mergedGroups += others.mergedGroups;
    }
  }
  // A line under MIN_GROUP is left only when the whole company is under it; the caller gives no figure then.
  return big.filter(group => group.people >= MIN_GROUP).sort(byLine);
}

/** Departments by name (unnamed last among them), then noDepartment, then other. */
function byLine(a: { name: string | null; kind: LineKind }, b: { name: string | null; kind: LineKind }): number {
  const order = LINE_KINDS.indexOf(a.kind) - LINE_KINDS.indexOf(b.kind);
  if (order !== 0) return order;
  if (a.name === b.name) return 0;
  if (a.name === null) return 1;
  if (b.name === null) return -1;
  return a.name.localeCompare(b.name, 'da');
}

// ---------------------------------------------------------------- employments

/** An employment: one or more contracts in a row (a new contract from the day after the last ended continues it). */
export interface Employment {
  start: string;
  end: string | null;
}

const DATE = /^\d{4}-\d{2}-\d{2}/;
const dateOf = (value: unknown): string | null => (typeof value === 'string' && DATE.test(value) ? value.slice(0, 10) : null);

/**
 * The employments of an employee from the contracts Intempus holds for them (`start_date`, `end_date`), oldest first.
 * A contract without a start date is not read. Contracts that overlap or follow each other without a day between
 * them (a change of work model) are one employment; a gap of a day or more starts a new one.
 */
export function employmentsOf(employee: IntempusObject): Employment[] {
  const contracts = contractsOf(employee)
    .map(contract => ({ start: dateOf(contract.startDate), end: dateOf(contract.endDate) }))
    .filter((contract): contract is Employment => contract.start !== null)
    .sort((a, b) => a.start.localeCompare(b.start));
  const out: Employment[] = [];
  for (const contract of contracts) {
    const last = out.at(-1);
    if (last && (last.end === null || contract.start <= addDays(last.end, 1))) {
      if (last.end !== null && (contract.end === null || contract.end > last.end)) last.end = contract.end;
      continue;
    }
    out.push({ ...contract });
  }
  return out;
}

const covers = (employment: Employment, day: string): boolean => employment.start <= day && (employment.end === null || employment.end >= day);

/** The same date one year later (29 February goes to 1 March). */
function oneYearAfter(date: string): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year + 1, month - 1, day)).toISOString().slice(0, 10);
}

function daysFrom(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

// ---------------------------------------------------------------- output forms

const OUTPUT_DATE = String.raw`^\d{4}-\d{2}-\d{2}$`;
const outputDate = { type: 'string', pattern: OUTPUT_DATE } satisfies JsonSchema;
const people = { type: 'integer', minimum: 0 } satisfies JsonSchema;
const percent = { type: ['number', 'null'], description: 'Percent with one decimal; null when it cannot be computed.' } satisfies JsonSchema;
const periodForm = {
  type: 'object',
  properties: {
    fromDate: outputDate,
    toDate: outputDate,
    months: { type: 'integer', enum: [1, 3, 12] },
    kind: { type: 'string', enum: [...PERIOD_KINDS], description: 'One calendar month, quarter or year.' },
  },
  required: ['fromDate', 'toDate', 'months', 'kind'],
  additionalProperties: false,
} satisfies JsonSchema;
const groupingForm = { type: 'string', enum: ['department'], description: 'The grouping: the Intempus department of each employee.' } satisfies JsonSchema;
const explanationForm = {
  type: ['string', 'null'],
  description: 'Why there is no figure (too few people, nothing to count from); null when there is one.',
} satisfies JsonSchema;
const lineName = {
  type: ['string', 'null'],
  description: 'The name of the department in Intempus; null for the lines noDepartment and other, and for a department without a name.',
} satisfies JsonSchema;
const lineKind = {
  type: 'string',
  enum: [...LINE_KINDS],
  description: 'department: one department; noDepartment: the employees without a department; other: the smaller groups merged.',
} satisfies JsonSchema;
const mergedForm = { type: 'integer', minimum: 0, description: `Groups of fewer than ${MIN_GROUP} people merged into this line.` } satisfies JsonSchema;

function figureForm(line: JsonSchema, required: string[]): { group: JsonSchema; total: JsonSchema } {
  return {
    group: {
      type: 'object',
      properties: { group: lineName, kind: lineKind, mergedGroups: mergedForm, ...line },
      required: ['group', 'kind', 'mergedGroups', ...required],
      additionalProperties: false,
    },
    total: { type: ['object', 'null'], properties: line, required, additionalProperties: false },
  };
}

const sickLine = figureForm(
  {
    people: { ...people, description: 'People with planned norm hours in the period.' },
    normHours: { type: 'number', description: 'Planned norm hours in the period, one decimal.' },
    sickHours: { type: 'number', description: 'Approved hours on own-sickness work types in the period, one decimal.' },
    sickLeavePercent: percent,
  },
  ['people', 'normHours', 'sickHours', 'sickLeavePercent'],
);

export const SICK_LEAVE_OUTPUT = {
  type: 'object',
  properties: {
    period: periodForm,
    asOf: { ...outputDate, description: "Today's date in Denmark." },
    grouping: groupingForm,
    unit: { type: 'string', enum: ['hours'] },
    denominator: { type: 'string', description: 'What the figure is divided by.' },
    countedAbsenceTypes: { type: 'array', items: { type: 'string' }, description: 'The work types counted as own sickness, by their name in Intempus.' },
    otherAbsenceTypes: { type: 'array', items: { type: 'string' }, description: 'The other absence work types, not counted.' },
    peopleWithoutNormHours: { ...people, description: 'People employed in the period without planned norm time: not in the figure. 0 when there is no figure.' },
    unapprovedSickHours: {
      type: 'number',
      description: 'Own-sickness hours in the period of the people counted that are not yet approved: not in the figure. 0 when there is no figure.',
    },
    complete: { type: 'boolean', description: 'False when not everything could be read; there is then no figure.' },
    explanation: explanationForm,
    groups: { type: 'array', items: sickLine.group, description: `Every line covers at least ${MIN_GROUP} people. Departments by name, then noDepartment, then other.` },
    total: { ...sickLine.total, description: `The whole company; null under ${MIN_GROUP} people.` },
  },
  required: ['period', 'asOf', 'grouping', 'unit', 'denominator', 'countedAbsenceTypes', 'otherAbsenceTypes', 'peopleWithoutNormHours', 'unapprovedSickHours', 'complete', 'explanation', 'groups', 'total'],
  additionalProperties: false,
} satisfies JsonSchema;

const turnoverLine = figureForm(
  {
    people: { ...people, description: 'People employed at some time in the period.' },
    employedAtStart: { ...people, description: 'Employed on the first day of the period.' },
    employedAtEnd: { ...people, description: 'Employed on the last day of the period.' },
    averageEmployed: { type: 'number', description: '(employedAtStart + employedAtEnd) / 2.' },
    leavers: { ...people, description: 'People whose employment ended in the period (each counted once).' },
    leaversWithinFirstYear: { ...people, description: 'Of the leavers, those whose employment lasted less than a year.' },
    turnoverPercent: percent,
  },
  ['people', 'employedAtStart', 'employedAtEnd', 'averageEmployed', 'leavers', 'leaversWithinFirstYear', 'turnoverPercent'],
);

export const TURNOVER_OUTPUT = {
  type: 'object',
  properties: {
    period: periodForm,
    asOf: { ...outputDate, description: "Today's date in Denmark." },
    grouping: groupingForm,
    complete: { type: 'boolean', description: 'False when not everything could be read; there is then no figure.' },
    explanation: explanationForm,
    groups: { type: 'array', items: turnoverLine.group, description: `Every line covers at least ${MIN_GROUP} people. Departments by name, then noDepartment, then other.` },
    total: { ...turnoverLine.total, description: `The whole company; null under ${MIN_GROUP} people.` },
  },
  required: ['period', 'asOf', 'grouping', 'complete', 'explanation', 'groups', 'total'],
  additionalProperties: false,
} satisfies JsonSchema;

const tenureLine = figureForm(
  {
    people: { ...people, description: 'People employed on the reference day.' },
    averageYears: { type: ['integer', 'null'], description: 'Average length of service in whole years.' },
  },
  ['people', 'averageYears'],
);

export const TENURE_OUTPUT = {
  type: 'object',
  properties: {
    referenceDay: outputDate,
    asOf: { ...outputDate, description: "Today's date in Denmark." },
    grouping: groupingForm,
    complete: { type: 'boolean', description: 'False when not everything could be read; there is then no figure.' },
    explanation: explanationForm,
    groups: { type: 'array', items: tenureLine.group, description: `Every line covers at least ${MIN_GROUP} people. Departments by name, then noDepartment, then other.` },
    total: { ...tenureLine.total, description: `The whole company; null under ${MIN_GROUP} people.` },
  },
  required: ['referenceDay', 'asOf', 'grouping', 'complete', 'explanation', 'groups', 'total'],
  additionalProperties: false,
} satisfies JsonSchema;

const TOO_FEW = `There is no figure: fewer than ${MIN_GROUP} people are counted, and the figure is only given for groups of at least ${MIN_GROUP}.`;
const INCOMPLETE = 'There is no figure: not everything needed could be read from Intempus in one call. Choose a shorter period.';

/** Groups by key, people counted once each. */
function collect<S>(entries: Iterable<{ group: GroupKey; sums: S }>, add: (a: S, b: S) => S, zero: () => S): GroupSums<S>[] {
  const out = new Map<string, GroupSums<S>>();
  for (const { group, sums } of entries) {
    const current = out.get(group.key) ?? { name: group.name, kind: group.kind, people: 0, sums: zero() };
    current.people += 1;
    current.sums = add(current.sums, sums);
    out.set(group.key, current);
  }
  return [...out.values()];
}

/** The lines and the total of a figure, or the explanation why there is none. */
function lines<S, L>(
  groups: GroupSums<S>[],
  add: (a: S, b: S) => S,
  zero: () => S,
  line: (people: number, sums: S) => L,
  complete: boolean,
): { explanation: string | null; groups: Array<{ group: string | null; kind: LineKind; mergedGroups: number } & L>; total: L | null } {
  if (!complete) return { explanation: INCOMPLETE, groups: [], total: null };
  const people = groups.reduce((sum, group) => sum + group.people, 0);
  if (people < MIN_GROUP) return { explanation: TOO_FEW, groups: [], total: null };
  const total = groups.reduce((sum, group) => add(sum, group.sums), zero());
  return {
    explanation: null,
    groups: mergeGroups(groups, add, zero).map(group => ({
      group: group.name,
      kind: group.kind,
      mergedGroups: group.mergedGroups,
      ...line(group.people, group.sums),
    })),
    total: line(people, total),
  };
}

// ---------------------------------------------------------------- sickness absence

/** Words that make an absence work type one about someone else or about pregnancy, never own sickness. */
const NOT_OWN = /barn|børn|boern|child|kid|omsorg|pårørende|paaroerende|relative|graviditet|gravid|pregnan|parental|barsel|fødsel|foedsel|maternity|paternity|adoption/;
/** Words that name sickness. */
const SICK = /syg|sick|(^|[^a-z])ill(ness)?\b/;

/**
 * Whether a work type is one for the employee's own sickness: Intempus marks it as absence (`vacation_or_leave`), and
 * its name speaks of sickness ("Sygdom", "Syg", "Sygedag", "Delvis sygdom", "Langtidssygdom", "Sick leave" …) and not of a child, a
 * relative, pregnancy or parental leave ("Barn syg", "Barns 1. sygedag", "Graviditetsbetinget sygdom" are not).
 * Intempus has no field that says sickness, so the name decides; the answer names every type counted.
 */
export function isOwnSicknessType(workType: IntempusObject): boolean {
  if (workType.vacation_or_leave !== true || typeof workType.name !== 'string') return false;
  const name = workType.name.toLowerCase().replace(/\s+/g, ' ').trim();
  return SICK.test(name) && !NOT_OWN.test(name);
}

interface SickSums {
  norm: bigint;
  sick: bigint;
}

const addSick = (a: SickSums, b: SickSums): SickSums => ({ norm: a.norm + b.norm, sick: a.sick + b.sick });
const zeroSick = (): SickSums => ({ norm: 0n, sick: 0n });
const NANO = 1_000_000_000;
const hoursOf = (nano: bigint): number => round1(Number(nano) / NANO);

function sickLineOf(count: number, sums: SickSums) {
  return {
    people: count,
    normHours: hoursOf(sums.norm),
    sickHours: hoursOf(sums.sick),
    sickLeavePercent: sums.norm > 0n ? round1((Number(sums.sick) / Number(sums.norm)) * 100) : null,
  };
}

const sortedNames = (rows: IntempusObject[]): string[] =>
  [...new Set(rows.map(row => String(row.name ?? '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'da'));

/** The days from `from` to `to`, both included. */
function daysOf(from: string, to: string): string[] {
  const out: string[] = [];
  for (let day = from; day <= to && out.length < 400; day = addDays(day, 1)) out.push(day);
  return out;
}

export async function sickLeaveByGroup(client: IntempusClient, input: { fromMonth?: string; toMonth?: string }) {
  const period = fixedPeriod(input.fromMonth, input.toMonth, 'month');
  const [workTypes, employees, departments, planned] = await Promise.all([
    client.listAll<IntempusObject>('work_type/', {}, 10_000),
    readEmployees(client),
    readDepartments(client),
    // From 62 days before to 62 days after the period too: a sickness registration over several days is spread by these
    // norm hours, also over days outside the period.
    client.listAll<IntempusObject>(
      'planned_work_report/',
      { working_hours: true, start_date__gte: addDays(period.fromDate, -62), start_date__lte: addDays(period.toDate, 62) },
      MAX_ROWS,
    ),
  ]);
  const sickTypes = workTypes.items.filter(isOwnSicknessType);
  const otherAbsence = workTypes.items.filter(row => row.vacation_or_leave === true && !isOwnSicknessType(row));
  const sickIds = new Set(sickTypes.map(row => Number(row.id)));
  const base = {
    period,
    asOf: today(),
    grouping: 'department' as const,
    unit: 'hours' as const,
    denominator: 'Planned norm hours: the norm time (normtid) planned for each employee in Intempus Planning, for the days of the period.',
    countedAbsenceTypes: sortedNames(sickTypes),
    otherAbsenceTypes: sortedNames(otherAbsence),
  };
  if (sickIds.size === 0) {
    return {
      ...base,
      complete: !workTypes.truncated,
      peopleWithoutNormHours: 0,
      unapprovedSickHours: 0,
      explanation: 'There is no figure: Intempus has no absence work type named as sickness (such as "Sygdom"), so own sickness cannot be told from other absence.',
      groups: [],
      total: null,
    };
  }

  // A registration may span several days (start_date to end_date), so it is read from up to 62 days before the period.
  const sick = await client.listAll<IntempusObject>(
    'work_report/',
    { worktype__in: [...sickIds], start_date__gte: addDays(period.fromDate, -62), start_date__lte: period.toDate },
    MAX_ROWS,
  );

  // Norm hours per employee and day, from the planned norm time (not drafts), also for the days before the period.
  const norm = new Map<number, Map<string, bigint>>();
  for (const row of planned.items) {
    if (row.is_draft === true || row.working_hours === false) continue;
    const employee = idFromUri(row.employee);
    const day = dateOf(row.start_date);
    if (employee === undefined || day === null) continue;
    const days = norm.get(employee) ?? new Map<string, bigint>();
    days.set(day, (days.get(day) ?? 0n) + toNano(row.amount));
    norm.set(employee, days);
  }

  // Sick hours per employee inside the period. A registration over several days is spread over its days with norm
  // hours (evenly over its calendar days when it has none), and only the part inside the period counts.
  const sickHours = new Map<number, bigint>();
  let otherUnit = 0;
  /** Own-sickness hours in the period still waiting for approval: not in the figure, but said in the answer. */
  let unapproved = 0n;
  /** Whether a person is counted: planned norm hours in the period. */
  const counted = (employee: number): boolean =>
    [...(norm.get(employee)?.entries() ?? [])].some(([day, hours]) => day >= period.fromDate && day <= period.toDate && hours > 0n);
  for (const row of sick.items) {
    const type = idFromUri(row.worktype) ?? (row.worktype_id !== undefined ? Number(row.worktype_id) : undefined);
    if (type === undefined || !sickIds.has(type)) continue;
    const employee = idFromUri(row.employee) ?? (row.employee_id !== undefined ? Number(row.employee_id) : undefined);
    const start = dateOf(row.start_date);
    if (employee === undefined || !Number.isFinite(employee) || start === null) continue;
    const end = dateOf(row.end_date);
    // A registration that ends before the period says nothing about it.
    if ((end !== null && end > start ? end : start) < period.fromDate) continue;
    // Only the approved sickness of the people counted can block or make the figure.
    if (!counted(employee)) continue;
    const inHours = isHourUnit(row.work_type_unit);
    const inDays = !inHours && isDayUnit(row.work_type_unit);
    const amount = toNano(row.amount);
    const span = end !== null && end > start ? daysOf(start, end) : [start];
    const personNorm = norm.get(employee);
    const weights = span.map(day => personNorm?.get(day) ?? 0n);
    const totalWeight = weights.reduce((a, b) => a + b, 0n);
    const normDays = weights.filter(weight => weight > 0n).length;
    // Neither hours nor days: it cannot be turned into hours. Days on no planned working day are 0 hours.
    if (!inHours && !inDays) {
      if (row.approved === true) otherUnit += 1;
      continue;
    }
    if (inDays && normDays === 0) continue;
    // Never more days than planned working days: one registration is at most the person's norm time on its days.
    const dayAmount = inDays && amount > BigInt(normDays) * BigInt(NANO) ? BigInt(normDays) * BigInt(NANO) : amount;
    let inside = 0n;
    span.forEach((day, index) => {
      if (day < period.fromDate || day > period.toDate) return;
      if (inDays) {
        // Days spread evenly over the planned working days, each day as that day's norm hours.
        inside += (dayAmount * weights[index]!) / (BigInt(NANO) * BigInt(normDays));
      } else {
        inside += totalWeight > 0n ? (amount * weights[index]!) / totalWeight : amount / BigInt(span.length);
      }
    });
    if (inside === 0n) continue;
    // Only approved sickness counts, as in the other servers' HR figures; the rest is summed for the company.
    if (row.approved !== true) {
      unapproved += inside;
      continue;
    }
    sickHours.set(employee, (sickHours.get(employee) ?? 0n) + inside);
  }

  // The people counted: those with planned norm hours in the period.
  const entries = employees.flatMap(employee => {
    const id = Number(employee.id);
    const days = norm.get(id);
    const normHours = days
      ? [...days.entries()].reduce((sum, [day, hours]) => (day >= period.fromDate && day <= period.toDate ? sum + hours : sum), 0n)
      : 0n;
    if (normHours <= 0n) return [];
    return [{ group: groupOf(employee, departments.names), sums: { norm: normHours, sick: sickHours.get(id) ?? 0n } }];
  });
  // Employed in the period, but without planned norm time: not in the figure, and counted.
  const withoutNorm = employees.filter(employee => {
    const normHours = [...(norm.get(Number(employee.id))?.entries() ?? [])].some(([day, hours]) => day >= period.fromDate && day <= period.toDate && hours > 0n);
    return !normHours && employmentsOf(employee).some(employment => employment.start <= period.toDate && (employment.end === null || employment.end >= period.fromDate));
  }).length;
  const complete = !workTypes.truncated && !planned.truncated && !sick.truncated && departments.complete && employeesComplete(employees);
  const groups = collect(entries, addSick, zeroSick);
  const noNorm = groups.length === 0 && complete;
  const result = lines(groups, addSick, zeroSick, sickLineOf, complete);
  // Said only when there would otherwise be a figure: under five people it would tell that someone was sick.
  if (result.explanation === null && otherUnit > 0) {
    return {
      ...base,
      complete,
      peopleWithoutNormHours: 0,
      unapprovedSickHours: 0,
      explanation:
        'There is no figure: some sickness in the period is registered in a unit that is neither hours nor days, so it cannot be turned into hours.',
      groups: [],
      total: null,
    };
  }
  // Company-wide counts, only beside a figure (under five people they would say something about someone).
  const extra = result.total ? { peopleWithoutNormHours: withoutNorm, unapprovedSickHours: hoursOf(unapproved) } : { peopleWithoutNormHours: 0, unapprovedSickHours: 0 };
  return {
    ...base,
    complete,
    ...result,
    ...extra,
    explanation: noNorm
      ? 'There is no figure: no employee has planned norm time (normtid) in Intempus Planning for the period, so there is nothing to divide by.'
      : result.explanation,
  };
}

// ---------------------------------------------------------------- staff turnover

interface TurnoverSums {
  atStart: number;
  atEnd: number;
  leavers: number;
  firstYear: number;
}

const addTurnover = (a: TurnoverSums, b: TurnoverSums): TurnoverSums => ({
  atStart: a.atStart + b.atStart,
  atEnd: a.atEnd + b.atEnd,
  leavers: a.leavers + b.leavers,
  firstYear: a.firstYear + b.firstYear,
});
const zeroTurnover = (): TurnoverSums => ({ atStart: 0, atEnd: 0, leavers: 0, firstYear: 0 });

function turnoverLineOf(count: number, sums: TurnoverSums) {
  const average = (sums.atStart + sums.atEnd) / 2;
  return {
    people: count,
    employedAtStart: sums.atStart,
    employedAtEnd: sums.atEnd,
    averageEmployed: average,
    leavers: sums.leavers,
    leaversWithinFirstYear: sums.firstYear,
    turnoverPercent: average > 0 ? round1((sums.leavers / average) * 100) : null,
  };
}

export async function turnoverByGroup(client: IntempusClient, input: { fromMonth?: string; toMonth?: string }) {
  const period = fixedPeriod(input.fromMonth, input.toMonth, 'year');
  const [employees, departments] = await Promise.all([readEmployees(client), readDepartments(client)]);
  const entries = employees.flatMap(employee => {
    const employments = employmentsOf(employee);
    const inPeriod = employments.filter(employment => employment.start <= period.toDate && (employment.end === null || employment.end >= period.fromDate));
    if (inPeriod.length === 0) return [];
    // A person who left counts once, however many employments ended; the last one decides the first year.
    const ended = inPeriod.filter(employment => employment.end !== null && employment.end <= period.toDate);
    const lastEnded = ended.at(-1);
    return [
      {
        group: groupOf(employee, departments.names),
        sums: {
          atStart: employments.some(employment => covers(employment, period.fromDate)) ? 1 : 0,
          atEnd: employments.some(employment => covers(employment, period.toDate)) ? 1 : 0,
          leavers: lastEnded ? 1 : 0,
          firstYear: lastEnded && lastEnded.end! < oneYearAfter(lastEnded.start) ? 1 : 0,
        },
      },
    ];
  });
  const complete = departments.complete && employeesComplete(employees);
  return {
    period,
    asOf: today(),
    grouping: 'department' as const,
    complete,
    ...lines(collect(entries, addTurnover, zeroTurnover), addTurnover, zeroTurnover, turnoverLineOf, complete),
  };
}

// ---------------------------------------------------------------- length of service

interface TenureSums {
  days: number;
}

const addTenure = (a: TenureSums, b: TenureSums): TenureSums => ({ days: a.days + b.days });
const zeroTenure = (): TenureSums => ({ days: 0 });
const DAYS_PER_YEAR = 365.25;

function tenureLineOf(count: number, sums: TenureSums) {
  // Whole years, so the answers at two month-ends cannot be subtracted to give the length of service of one person who
  // came or left (with one decimal they could, to about half a year).
  return { people: count, averageYears: count > 0 ? Math.round(sums.days / count / DAYS_PER_YEAR) : null };
}


export async function tenureByGroup(client: IntempusClient, input: { asOfMonth?: string }) {
  const day = referenceDay(input.asOfMonth);
  const [employees, departments] = await Promise.all([readEmployees(client), readDepartments(client)]);
  const entries = employees.flatMap(employee => {
    const employments = employmentsOf(employee);
    const current = employments.find(employment => covers(employment, day));
    if (!current) return [];
    return [{ group: groupOf(employee, departments.names), sums: { days: Math.max(0, daysFrom(current.start, day)) } }];
  });
  const complete = departments.complete && employeesComplete(employees);
  const result = lines(collect(entries, addTenure, zeroTenure), addTenure, zeroTenure, tenureLineOf, complete);
  return {
    referenceDay: day,
    asOf: today(),
    grouping: 'department' as const,
    complete,
    ...result,
  };
}

// ---------------------------------------------------------------- descriptions

const GROUPS_NOTE =
  `Groups are Intempus departments (each employee has one; none is the line of kind noDepartment). Every line covers at least ${MIN_GROUP} people: ` +
  `groups under ${MIN_GROUP} are merged into one line of kind other, and that line under ${MIN_GROUP} into the smallest line shown; ` +
  `a company under ${MIN_GROUP} gets no figure, only an explanation. Always every group and the company total; no group or person filter. ` +
  'Never a name, an employee id, a date of one person, a note or an absence reason.';

export const SICK_LEAVE_DESCRIPTION =
  'Sickness absence in percent per department, for one calendar month, quarter or year that has ended (default the last whole ' +
  'month). Definition: approved hours on own-sickness work types in the period divided by the planned norm hours ' +
  'in the period, times 100. Own sickness: absence work types whose name speaks of sickness ("Sygdom", "Syg", "Sygedag" …), not a ' +
  "child's sickness, pregnancy, parental leave, holiday, time off or other absence; the answer names the types counted and the others. " +
  'The norm hours are the norm time (normtid) planned for each employee in Intempus Planning; the people counted are those with norm ' +
  'hours in the period (the others are counted in peopleWithoutNormHours). Only approved registrations count; the hours still ' +
  'waiting for approval are given as unapprovedSickHours. ' +
  'A registration over several days is spread over its days. Sickness registered in days is spread evenly over the planned ' +
  "working days and each day counted as that day's norm hours. In hours, one decimal. " +
  `${PERIOD_CHOICES} ` +
  GROUPS_NOTE;

export const TURNOVER_DESCRIPTION =
  'Staff turnover in percent per department, for one calendar month, quarter or year that has ended (default the last whole ' +
  'calendar year). Definition: people whose employment ended in the period (each once) divided by ((employed on the first day + employed on the ' +
  'last day) / 2), times 100. An employment is the contracts of an employee in Intempus in a row; it ends on the end date of its last ' +
  'contract, whatever the reason (the reason is not read). A change of contract or department is not leaving. Also the number of ' +
  'leavers and how many of them left within their first year. The people counted are those employed at some time in the period, in ' +
  'their department today. The percent is for the period asked for, not per year. ' +
  `${PERIOD_CHOICES} ` +
  GROUPS_NOTE;

export const TENURE_DESCRIPTION =
  'Average length of service per department on a reference day: the last day of a month that has ended (default the last ' +
  'whole month), never another day. ' +
  'Definition: the average time from the start of the current employment to the reference day, of those employed on it, in whole ' +
  'years (so two answers cannot be subtracted to give one person\'s length of service). The start is the start of the current employment (its first contract; contracts in a row are one ' +
  'employment); a re-employment starts afresh. The first contract may be the day the company started using Intempus. ' +
  GROUPS_NOTE;
