import { idFromUri, type IntempusClient, type IntempusObject, type QueryValue } from './client.js';
import { addDays, today } from './format.js';
import { IntempusToolError } from '../errors.js';

/**
 * Registered hours in a period, summed: in total, per employee and per day. One answer to "how many hours did we
 * (or I) register this week", read from Intempus on every call and never kept.
 *
 * - Only registrations whose work type counts in hours are summed. Intempus gives each registration the unit of its
 *   work type (`work_type_unit`, "Timer", "Dage", "km" …); a registration without a unit counts as hours, as time is
 *   Intempus' default. Registrations in another unit (days, kilometres, pieces) are counted in
 *   `otherUnitRegistrations` and left out of the sums.
 * - A registration counts on its start date, also one that spans several days.
 * - `absenceHours`: the hours on absence work types (holiday, time off, sickness …: the work type's
 *   `vacation_or_leave`), part of `hours`. Never the reason or the work type's name.
 * - `caseHours`: the hours registered on a case, part of `hours`.
 * - Intempus has no billable mark on a registration, so `billableHours` and `nonBillableHours` are null.
 * - `complete` is false when not every registration in the period could be read (more than MAX_REGISTRATIONS); the
 *   sums then cover the ones read.
 */

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type JsonSchema = { [key: string]: JsonValue };

/*
 * The fixed form of the hours summaries (outputSchema): hours are numbers rounded to two decimals, dates YYYY-MM-DD,
 * ids strings, and a value Intempus does not give is null. Advertised by the gateway and the MCP server alike, and
 * checked against the answers in test/output-schema.test.ts.
 */
const OUTPUT_DATE = String.raw`^\d{4}-\d{2}-\d{2}$`;
const outputDate = { type: 'string', pattern: OUTPUT_DATE } satisfies JsonSchema;
const outputHours = { type: 'number', description: 'Hours, rounded to two decimals.' } satisfies JsonSchema;
const nullHours = { type: ['number', 'null'], description: 'Null: Intempus has no billable mark on a registration.' } satisfies JsonSchema;
const count = { type: 'integer', minimum: 0 } satisfies JsonSchema;

export const HOURS_SUMMARY_OUTPUT = {
  type: 'object',
  properties: {
    period: {
      type: 'object',
      properties: { fromDate: outputDate, toDate: outputDate },
      required: ['fromDate', 'toDate'],
      additionalProperties: false,
    },
    asOf: { ...outputDate, description: "Today's date in Denmark." },
    complete: { type: 'boolean', description: 'False when not every registration in the period could be read; the sums then cover the ones read.' },
    totals: {
      type: 'object',
      properties: {
        hours: { ...outputHours, description: 'All hours registered in the period, on work types counted in hours, absence included.' },
        billableHours: nullHours,
        nonBillableHours: nullHours,
        absenceHours: { ...outputHours, description: 'The part of hours on absence work types (holiday, time off, sickness …).' },
        caseHours: { ...outputHours, description: 'The part of hours registered on a case.' },
        registrations: { ...count, description: 'Registrations counted in hours.' },
        employees: { ...count, description: 'Employees with at least one of them.' },
        otherUnitRegistrations: { ...count, description: 'Registrations in another unit (days, kilometres …), left out of the sums.' },
      },
      required: ['hours', 'billableHours', 'nonBillableHours', 'absenceHours', 'caseHours', 'registrations', 'employees', 'otherUnitRegistrations'],
      additionalProperties: false,
    },
    byEmployee: {
      type: 'array',
      description: 'Most hours first, at most limit employees.',
      items: {
        type: 'object',
        properties: {
          employeeId: { type: 'string' },
          name: { type: ['string', 'null'] },
          hours: outputHours,
          billableHours: nullHours,
          absenceHours: outputHours,
          caseHours: outputHours,
          registrations: count,
        },
        required: ['employeeId', 'name', 'hours', 'billableHours', 'absenceHours', 'caseHours', 'registrations'],
        additionalProperties: false,
      },
    },
    byDay: {
      type: ['array', 'null'],
      description: 'One entry per day of the period, days without hours included; null for a period of more than 31 days.',
      items: {
        type: 'object',
        properties: { date: outputDate, hours: outputHours },
        required: ['date', 'hours'],
        additionalProperties: false,
      },
    },
  },
  required: ['period', 'asOf', 'complete', 'totals', 'byEmployee', 'byDay'],
  additionalProperties: false,
} satisfies JsonSchema;

/** The most registrations one summary reads (20 pages of 1000, well inside the rate limit of 500 requests a minute). */
export const MAX_REGISTRATIONS = 20_000;
/** The longest period a summary covers, in days. */
export const MAX_PERIOD_DAYS = 366;
/** A day-by-day list is given for a period of at most this many days. */
export const MAX_BY_DAY = 31;

export interface HoursSummaryQuery {
  fromDate?: string;
  toDate?: string;
  employeeIds?: number[];
  caseId?: number;
  limit?: number;
}

/** One employee's sums while adding up, in billionths of an hour. */
interface EmployeeSums {
  employeeId: string;
  name: string | null;
  hours: bigint;
  absenceHours: bigint;
  caseHours: bigint;
  registrations: number;
}

/** Units that mean hours, lowercased; an empty unit counts as hours too. */
const HOUR_UNITS: ReadonlySet<string> = new Set(['timer', 'time', 't', 'tim', 'tid', 'hours', 'hour', 'hrs', 'hr', 'h']);

export function isHourUnit(unit: unknown): boolean {
  if (unit === null || unit === undefined) return true;
  if (typeof unit !== 'string') return false;
  const key = unit.trim().toLowerCase().replace(/\.$/, '');
  return key === '' || HOUR_UNITS.has(key);
}

const DAY_UNITS: ReadonlySet<string> = new Set(['dage', 'dag', 'd', 'days', 'day']);

/** Whether a work type counts in days. */
export function isDayUnit(unit: unknown): boolean {
  return typeof unit === 'string' && DAY_UNITS.has(unit.trim().toLowerCase().replace(/\.$/, ''));
}

/** Hours are added up exactly, as whole billionths of an hour, and only the sums are rounded. */
const NANO = 1_000_000_000n;
const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

/**
 * An amount as whole billionths of an hour, read exactly from its decimal text ("7.333333", "1.005", "1.5e-9"); a
 * number is read as the decimal it prints as. Beyond nine decimals it is rounded half away from zero. Anything else,
 * and an amount of 10^21 hours or more, is 0.
 */
export function toNano(value: unknown): bigint {
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  const match = DECIMAL.exec(text);
  if (!match) return 0n;
  const [, sign, whole = '', fraction = '', exponent = '0'] = match;
  if (whole === '' && fraction === '') return 0n;
  // The decimal point moved by the exponent, on the digits as written.
  const digits = `${whole}${fraction}`;
  const point = whole.length + Number(exponent);
  let integer: string;
  let decimals: string;
  if (point <= 0) {
    integer = '0';
    decimals = `${'0'.repeat(Math.min(-point, 11))}${digits}`;
  } else if (point >= digits.length) {
    integer = `${digits}${'0'.repeat(Math.min(point - digits.length, 22))}`;
    decimals = '';
  } else {
    integer = digits.slice(0, point);
    decimals = digits.slice(point);
  }
  if (integer.replace(/^0+/, '').length > 21) return 0n;
  // Ten decimals read, the tenth decides the rounding of the ninth.
  const tenths = BigInt(`${integer || '0'}${decimals.padEnd(10, '0').slice(0, 10)}`);
  const nano = (tenths + 5n) / 10n;
  return sign === '-' ? -nano : nano;
}

/** Billionths of an hour as hours with two decimals, rounded half away from zero (1.005 is 1.01). */
export function nanoToHours(nano: bigint): number {
  const abs = nano < 0n ? -nano : nano;
  const cents = (abs + NANO / 200n) / (NANO / 100n);
  return (nano < 0n ? -Number(cents) : Number(cents)) / 100 + 0;
}

/** Rounded half away from zero to two decimals on the decimal value (1.005 becomes 1.01). */
export function round2(value: number): number {
  if (!Number.isFinite(value)) return value;
  return nanoToHours(toNano(value));
}

/** Monday of the week of `date` (YYYY-MM-DD). */
export function mondayOf(date: string): string {
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  return addDays(date, -((day + 6) % 7));
}

/** Days from `from` to `to`, both included. */
function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000) + 1;
}

/** The years a period may lie in, so a date counted from a given one is still a real YYYY-MM-DD date. */
const MIN_YEAR = 1900;
const MAX_YEAR = 9998;

function inRange(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isRealDate(date)) return false;
  const year = Number(date.slice(0, 4));
  return year >= MIN_YEAR && year <= MAX_YEAR;
}

function isRealDate(value: string): boolean {
  const parsed = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * The period of a summary: without dates this week (Monday to Sunday, in Denmark); with one date, the seven days
 * from it or up to it; with both, those.
 */
export function summaryPeriod(fromDate: string | undefined, toDate: string | undefined): { fromDate: string; toDate: string } {
  for (const date of [fromDate, toDate]) {
    if (date !== undefined && !isRealDate(date)) throw new IntempusToolError('Refused: a date in the period is not a real date. Nothing was sent.');
  }
  const monday = mondayOf(today());
  const from = fromDate ?? (toDate !== undefined ? addDays(toDate, -6) : monday);
  const to = toDate ?? (fromDate !== undefined ? addDays(fromDate, 6) : addDays(monday, 6));
  if (!inRange(from) || !inRange(to)) {
    throw new IntempusToolError(`Refused: the period must lie in the years ${MIN_YEAR} to ${MAX_YEAR}. Nothing was sent.`);
  }
  if (to < from) throw new IntempusToolError('Refused: toDate is before fromDate. Nothing was sent.');
  if (daysBetween(from, to) > MAX_PERIOD_DAYS) {
    throw new IntempusToolError(`Refused: the period is longer than ${MAX_PERIOD_DAYS} days. Nothing was sent.`);
  }
  return { fromDate: from, toDate: to };
}

function amountOf(row: IntempusObject): bigint {
  return toNano(row.amount);
}

function startDateOf(row: IntempusObject): string | undefined {
  const value = row.start_date;
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : undefined;
}

function employeeIdOf(row: IntempusObject): string | undefined {
  const id = idFromUri(row.employee) ?? (row.employee_id !== undefined && row.employee_id !== null ? Number(row.employee_id) : undefined);
  return id !== undefined && Number.isFinite(id) ? String(id) : undefined;
}

export async function hoursSummary(client: IntempusClient, input: HoursSummaryQuery) {
  const period = summaryPeriod(input.fromDate, input.toDate);
  const limit = input.limit ?? 20;
  const query: Record<string, QueryValue> = {
    start_date__gte: period.fromDate,
    start_date__lte: period.toDate,
    case: input.caseId,
  };
  if (input.employeeIds) query.employee__in = input.employeeIds;

  const [reports, workTypes] = await Promise.all([
    input.employeeIds && input.employeeIds.length === 0
      ? Promise.resolve({ items: [] as IntempusObject[], truncated: false })
      : client.listAll('work_report/', query, MAX_REGISTRATIONS),
    client.listAll('work_type/', {}, 10_000),
  ]);
  const absence = new Set(workTypes.items.filter(row => row.vacation_or_leave === true).map(row => Number(row.id)));

  const days = daysBetween(period.fromDate, period.toDate);
  const byDay: Map<string, bigint> | undefined =
    days <= MAX_BY_DAY ? new Map(Array.from({ length: days }, (_, index) => [addDays(period.fromDate, index), 0n])) : undefined;
  const people = new Map<string, EmployeeSums>();
  let hours = 0n;
  let absenceHours = 0n;
  let caseHours = 0n;
  let registrations = 0;
  let otherUnitRegistrations = 0;

  for (const row of reports.items) {
    if (!isHourUnit(row.work_type_unit)) {
      otherUnitRegistrations += 1;
      continue;
    }
    const amount = amountOf(row);
    const workType = idFromUri(row.worktype) ?? (row.worktype_id !== undefined ? Number(row.worktype_id) : undefined);
    const isAbsence = workType !== undefined && absence.has(workType);
    const onCase = Boolean(row.case);
    registrations += 1;
    hours += amount;
    if (isAbsence) absenceHours += amount;
    if (onCase) caseHours += amount;
    const date = startDateOf(row);
    if (byDay && date !== undefined && byDay.has(date)) byDay.set(date, byDay.get(date)! + amount);
    const employeeId = employeeIdOf(row);
    if (employeeId !== undefined) {
      const person =
        people.get(employeeId) ??
        ({
          employeeId,
          name: typeof row.employee_name === 'string' && row.employee_name.trim() !== '' ? row.employee_name.trim() : null,
          hours: 0n,
          absenceHours: 0n,
          caseHours: 0n,
          registrations: 0,
        } satisfies EmployeeSums);
      person.hours += amount;
      if (isAbsence) person.absenceHours += amount;
      if (onCase) person.caseHours += amount;
      person.registrations += 1;
      people.set(employeeId, person);
    }
  }

  const ranked = [...people.values()]
    .map(person => ({
      employeeId: person.employeeId,
      name: person.name,
      hours: nanoToHours(person.hours),
      billableHours: null,
      absenceHours: nanoToHours(person.absenceHours),
      caseHours: nanoToHours(person.caseHours),
      registrations: person.registrations,
    }))
    .sort((a, b) => b.hours - a.hours || String(a.name ?? '').localeCompare(String(b.name ?? ''), 'da') || a.employeeId.localeCompare(b.employeeId));

  return {
    period,
    asOf: today(),
    // Without every work type, absence could be counted as work.
    complete: !reports.truncated && !workTypes.truncated,
    totals: {
      hours: nanoToHours(hours),
      billableHours: null,
      nonBillableHours: null,
      absenceHours: nanoToHours(absenceHours),
      caseHours: nanoToHours(caseHours),
      registrations,
      employees: people.size,
      otherUnitRegistrations,
    },
    byEmployee: ranked.slice(0, limit),
    byDay: byDay ? [...byDay.entries()].map(([date, value]) => ({ date, hours: nanoToHours(value) })) : null,
  };
}
