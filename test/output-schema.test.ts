// Answers in a fixed form (outputSchema): the hours summaries declare the form, and every answer they give fits it.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIntempusGateway, intempusGatewayTools, intempusToolCatalog, type GatewayJsonObject, type GatewayToolResult } from '../src/gateway.js';
import { HOURS_SUMMARY_OUTPUT, nanoToHours, round2, toNano } from '../src/intempus/hours.js';
import { createServer } from '../src/server.js';
import { FakeIntempus, jsonResponse, seed, uri } from './fake-intempus.js';

const KEY = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU'; // gitleaks:allow (test value, not a credential)
const USER = 'Api@Example.com';
const BO = { actAs: { email: 'bo@example.com' } };
const FORMED = ['hours_summary', 'sick_leave_by_group', 'turnover_by_group', 'tenure_by_group', 'my_hours_summary'];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function formOf(name: string): GatewayJsonObject {
  const schema = intempusGatewayTools.find(tool => tool.name === name)?.outputSchema;
  if (!schema) throw new Error(`${name} has no outputSchema`);
  return schema;
}

/** Fails with the validator's message when `data` is not in the tool's form. */
function expectFits(name: string, data: unknown): void {
  const result = new AjvJsonSchemaValidator().getValidator(formOf(name) as never)(data);
  expect(result.valid, result.errorMessage).toBe(true);
}

const report = (id: number, employee: number, name: string, date: string, amount: string, extra: Record<string, unknown> = {}) => ({
  id,
  employee: uri('employee', employee),
  employee_id: String(employee),
  employee_name: name,
  start_date: date,
  amount,
  worktype: uri('work_type', 50),
  approved_by: [],
  ...extra,
});

/** A week in September 2026 (Monday 21 to Sunday 27): project hours, holiday, sickness, mileage and a case. */
function world(): FakeIntempus {
  const data = seed();
  data.work_type!.push(
    { id: 53, name: 'Sygdom', active: true, vacation_or_leave: true, work_model: uri('work_model', 10) },
    { id: 54, name: 'Ferie', active: true, vacation_or_leave: true, work_model: uri('work_model', 10) },
    { id: 56, name: 'Kørsel', active: true, work_model: uri('work_model', 10) },
  );
  data.work_report = [
    report(1, 2, 'Bo', '2026-09-21', '7.5', { case: uri('case', 60), case_name: 'Skovvej', work_type_unit: 'Timer' }),
    report(2, 2, 'Bo', '2026-09-22', '7.333333', { case: uri('case', 60), case_name: 'Skovvej' }),
    report(3, 2, 'Bo', '2026-09-23', '7.5', { worktype: uri('work_type', 53), work_type_unit: 'Timer', remarks: 'Influenza' }),
    report(4, 1, 'Ann', '2026-09-21', '8', { case: uri('case', 61), case_name: 'Havnevej' }),
    report(5, 1, 'Ann', '2026-09-24', '2', { worktype: uri('work_type', 54) }),
    report(6, 1, 'Ann', '2026-09-24', '42', { worktype: uri('work_type', 56), work_type_unit: 'km' }),
    report(7, 3, 'Cy', '2026-09-25', '1', { work_type_unit: 'Dage', worktype: uri('work_type', 54) }),
    report(8, 3, 'Cy', '2026-09-25', '4.25'),
    // Outside the week.
    report(9, 3, 'Cy', '2026-09-28', '6'),
  ];
  return new FakeIntempus(data);
}

function gateway(fake: FakeIntempus) {
  return createIntempusGateway({ apiUser: USER, apiKey: KEY, fetchImpl: fake.fetchImpl, timeoutMs: 5_000, policy: {} });
}

const text = (result: GatewayToolResult) => result.content.map(entry => entry.text).join('\n');
const data = (result: GatewayToolResult) => result.structuredContent as Record<string, any>;

describe('the declared forms', () => {
  it('are on the hours summaries and the HR figures only, object-rooted, in the definitions and the catalog alike', () => {
    expect(intempusGatewayTools.filter(tool => tool.outputSchema).map(tool => tool.name)).toEqual(FORMED);
    for (const name of FORMED) {
      expect(formOf(name).type).toBe('object');
      expect(intempusToolCatalog.find(entry => entry.name === name)?.outputSchema).toEqual(formOf(name));
    }
  });
});

describe('hours_summary', () => {
  it('sums the week in hours: in total, per employee most first, per day with the empty days, in the form', async () => {
    const result = await gateway(world()).callTool('hours_summary', { fromDate: '2026-09-21', toDate: '2026-09-27' });
    expect(result.isError, text(result)).toBeUndefined();
    const answer = data(result);
    expectFits('hours_summary', answer);
    expect(answer.period).toEqual({ fromDate: '2026-09-21', toDate: '2026-09-27' });
    expect(answer.complete).toBe(true);
    expect(answer.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(answer.totals).toEqual({
      hours: 36.58,
      billableHours: null,
      nonBillableHours: null,
      absenceHours: 9.5,
      caseHours: 22.83,
      registrations: 6,
      employees: 3,
      otherUnitRegistrations: 2,
    });
    expect(answer.byEmployee).toEqual([
      { employeeId: '2', name: 'Bo', hours: 22.33, billableHours: null, absenceHours: 7.5, caseHours: 14.83, registrations: 3 },
      { employeeId: '1', name: 'Ann', hours: 10, billableHours: null, absenceHours: 2, caseHours: 8, registrations: 2 },
      { employeeId: '3', name: 'Cy', hours: 4.25, billableHours: null, absenceHours: 0, caseHours: 0, registrations: 1 },
    ]);
    expect(answer.byDay).toEqual([
      { date: '2026-09-21', hours: 15.5 },
      { date: '2026-09-22', hours: 7.33 },
      { date: '2026-09-23', hours: 7.5 },
      { date: '2026-09-24', hours: 2 },
      { date: '2026-09-25', hours: 4.25 },
      { date: '2026-09-26', hours: 0 },
      { date: '2026-09-27', hours: 0 },
    ]);
    // Never an absence reason or a work type's name.
    expect(text(result)).not.toMatch(/Influenza|Sygdom|Ferie/);
  });

  it('cuts byEmployee at limit while the totals cover everyone, and filters by employee and case', async () => {
    const limited = data(await gateway(world()).callTool('hours_summary', { fromDate: '2026-09-21', toDate: '2026-09-27', limit: 1 }));
    expectFits('hours_summary', limited);
    expect(limited.byEmployee.map((row: { name: string }) => row.name)).toEqual(['Bo']);
    expect(limited.totals.employees).toBe(3);

    const fake = world();
    const onCase = data(await gateway(fake).callTool('hours_summary', { fromDate: '2026-09-21', toDate: '2026-09-27', caseId: 60, employeeIds: [2] }));
    expectFits('hours_summary', onCase);
    expect(onCase.totals.hours).toBe(14.83);
    const sent = fake.calls.find(call => call.path === 'work_report/')!;
    expect(new URL(sent.url).searchParams.get('case')).toBe('60');
    expect(new URL(sent.url).searchParams.get('employee__in')).toBe('2');
  });

  it('defaults to this week, Monday to Sunday in Denmark', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-24T10:00:00Z'));
    const answer = data(await gateway(world()).callTool('hours_summary', {}));
    expectFits('hours_summary', answer);
    expect(answer.period).toEqual({ fromDate: '2026-09-21', toDate: '2026-09-27' });
    expect(answer.asOf).toBe('2026-09-24');
    expect(answer.byDay).toHaveLength(7);
  });

  it('gives no day list for a period of more than 31 days, and is still in the form', async () => {
    const answer = data(await gateway(world()).callTool('hours_summary', { fromDate: '2026-09-01', toDate: '2026-10-31' }));
    expectFits('hours_summary', answer);
    expect(answer.byDay).toBeNull();
    expect(answer.totals.hours).toBe(42.58);
  });

  it('says complete: false when not every registration could be read', async () => {
    const fake = world();
    const rows = Array.from({ length: 1000 }, (_, index) => report(10_000 + index, 2, 'Bo', '2026-09-22', '1'));
    fake.failWhen = (method, path) =>
      method === 'GET' && path === 'work_report/'
        ? jsonResponse(200, { meta: { limit: 1000, next: 'https://intempus.dk/web/v1/work_report/?after=x', total_count: 50_000 }, objects: rows })
        : undefined;
    const answer = data(await gateway(fake).callTool('hours_summary', { fromDate: '2026-09-21', toDate: '2026-09-27' }));
    expectFits('hours_summary', answer);
    expect(answer.complete).toBe(false);
    expect(answer.totals.registrations).toBe(20_000);
  });

  it('says complete: false when not every work type could be read, since absence could then count as work', async () => {
    const fake = world();
    const types = Array.from({ length: 1000 }, (_, index) => ({ id: 1000 + index, name: 'Type', active: true, work_model: uri('work_model', 10) }));
    fake.failWhen = (method, path) =>
      method === 'GET' && path === 'work_type/'
        ? jsonResponse(200, { meta: { limit: 1000, next: 'https://intempus.dk/web/v1/work_type/?after=x', total_count: 50_000 }, objects: types })
        : undefined;
    const answer = data(await gateway(fake).callTool('hours_summary', { fromDate: '2026-09-21', toDate: '2026-09-27' }));
    expectFits('hours_summary', answer);
    expect(answer.complete).toBe(false);
  });

  it('refuses a period that ends before it starts or is longer than a year, sending nothing', async () => {
    for (const input of <GatewayJsonObject[]>[
      { fromDate: '2026-09-27', toDate: '2026-09-21' },
      { fromDate: '2025-01-01', toDate: '2026-09-21' },
      { fromDate: '2026-02-30' },
      // A date counted from the given one would not be a real date.
      { toDate: '0000-01-01' },
      { fromDate: '9999-12-31' },
      { fromDate: '1899-12-31', toDate: '1900-01-06' },
    ]) {
      const fake = world();
      const result = await gateway(fake).callTool('hours_summary', input);
      expect(result.isError, JSON.stringify(input)).toBe(true);
      expect(text(result)).toMatch(/^Refused: .*Nothing was sent\.$/);
      expect(fake.calls.filter(call => call.path === 'work_report/')).toHaveLength(0);
    }
  });
});

describe('the final answer', () => {
  it('is an error, not a success out of its form, when redaction turned an hours figure into the marker', async () => {
    // A synthetic key that shares a piece ("123.46") with an hours figure.
    const key = 'Zq7pX2vK9mWb4TnR8yLc3HdJ123.46Qe'; // gitleaks:allow (test value, not a credential)
    const fake = world();
    fake.db.work_report = [report(1, 2, 'Bo', '2026-09-21', '123.46')];
    const gw = createIntempusGateway({ apiUser: USER, apiKey: key, fetchImpl: fake.fetchImpl, timeoutMs: 5_000, policy: {} });
    const result = await gw.callTool('hours_summary', { fromDate: '2026-09-21', toDate: '2026-09-27' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(text(result)).not.toContain('123.46');
  });
});

describe('my_hours_summary', () => {
  it('sums only the person’s own hours, in the form', async () => {
    const fake = world();
    const result = await gateway(fake).callTool('my_hours_summary', { fromDate: '2026-09-21', toDate: '2026-09-27' }, BO);
    expect(result.isError, text(result)).toBeUndefined();
    const answer = data(result);
    expectFits('my_hours_summary', answer);
    expect(answer.totals).toMatchObject({ hours: 22.33, registrations: 3, employees: 1 });
    expect(answer.byEmployee.map((row: { employeeId: string }) => row.employeeId)).toEqual(['2']);
    const sent = fake.calls.find(call => call.path === 'work_report/')!;
    expect(new URL(sent.url).searchParams.get('employee__in')).toBe('2');
  });

  it('takes no employee and is refused without the person', async () => {
    const extra = await gateway(world()).callTool('my_hours_summary', { employeeIds: [1] }, BO);
    expect(extra.isError).toBe(true);
    const nobody = await gateway(world()).callTool('my_hours_summary', {});
    expect(nobody.actAsRefused).toBe('invalid');
  });
});

/** The MCP server as over stdio or HTTP, reached by a real MCP client in memory. */
async function mcpServer(fake: FakeIntempus, profile: string, onBehalfOf?: string) {
  for (const name of ['INTEMPUS_AUDIT_LOG', 'INTEMPUS_IDENTITY_MAP', 'INTEMPUS_IDENTITY_MAP_PATH', 'INTEMPUS_APPROVER_UNASSIGNED_SCOPE']) vi.stubEnv(name, '');
  vi.stubEnv('INTEMPUS_PROFILE', profile);
  const server = createServer({ client: fake.client(), onBehalfOf });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
  return mcp;
}

describe('the MCP server', () => {
  it('lists the form on the hours summaries and the HR figures only and answers with structuredContent in it', async () => {
    const mcp = await mcpServer(world(), 'admin');
    const { tools } = await mcp.listTools();
    expect(tools.filter(tool => tool.outputSchema).map(tool => tool.name)).toEqual(['intempus_hours_summary', 'intempus_sick_leave_by_group', 'intempus_turnover_by_group', 'intempus_tenure_by_group']);
    const listed = tools.find(tool => tool.name === 'intempus_hours_summary')!.outputSchema!;
    expect(listed.required).toEqual(HOURS_SUMMARY_OUTPUT.required);
    expect(Object.keys(listed.properties ?? {})).toEqual(Object.keys(HOURS_SUMMARY_OUTPUT.properties));
    const result = await mcp.callTool({ name: 'intempus_hours_summary', arguments: { fromDate: '2026-09-21', toDate: '2026-09-27' } });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    expectFits('hours_summary', result.structuredContent);
    expect((result.structuredContent as { totals: { hours: number } }).totals.hours).toBe(36.58);
    // The text holds the same data for clients that read text.
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toEqual(result.structuredContent);
  });

  it('gives the person’s own summary in the form, and a refusal as an error without structuredContent', async () => {
    const mcp = await mcpServer(world(), 'employee', 'bo@example.com');
    const { tools } = await mcp.listTools();
    expect(tools.find(tool => tool.name === 'intempus_my_hours_summary')?.outputSchema?.type).toBe('object');
    const result = await mcp.callTool({ name: 'intempus_my_hours_summary', arguments: { fromDate: '2026-09-21', toDate: '2026-09-27' } });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    expectFits('my_hours_summary', result.structuredContent);
    expect((result.structuredContent as { totals: { hours: number } }).totals.hours).toBe(22.33);
    const refused = await mcp.callTool({ name: 'intempus_my_hours_summary', arguments: { fromDate: '2026-09-27', toDate: '2026-09-21' } });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toBeUndefined();
  });
});

describe('rounding', () => {
  it('rounds half away from zero on the decimal value, also after adding up', () => {
    expect(round2(1.005)).toBe(1.01);
    expect(round2(10.075)).toBe(10.08);
    expect(round2(-1.005)).toBe(-1.01);
    expect(round2(0.1 + 0.2)).toBe(0.3);
    expect(round2(7.333333 + 7.5)).toBe(14.83);
    expect(round2(0)).toBe(0);
    expect(Object.is(round2(-0.001), 0)).toBe(true);
  });

  it('adds up the decimal amounts exactly before rounding', () => {
    // 3,000 × 23.999995 is exactly 71,999.985, which rounds to 71,999.99 (adding up in binary gives 71,999.98499…).
    let sum = 0n;
    for (let i = 0; i < 3000; i += 1) sum += toNano('23.999995');
    expect(nanoToHours(sum)).toBe(71_999.99);
    expect(nanoToHours(toNano('7.333333') + toNano('7.5'))).toBe(14.83);
    expect(nanoToHours(toNano(' 1.005 '))).toBe(1.01);
    expect(nanoToHours(toNano('-1.005'))).toBe(-1.01);
    expect(nanoToHours(toNano('2.5E1'))).toBe(25);
    expect(nanoToHours(toNano(8))).toBe(8);
    // Exponent form is read on its decimal digits, not through a binary number.
    expect(toNano('1.5e-9')).toBe(2n);
    expect(toNano('-1.5e-9')).toBe(-2n);
    expect(toNano('0.0000000015')).toBe(2n);
    expect(toNano(1.5e-9)).toBe(2n);
    expect(toNano('2.5E+1')).toBe(25_000_000_000n);
    expect(toNano('1e21')).toBe(0n);
    // The exponent by its value, also with leading zeros or many digits.
    expect(toNano('1e00001')).toBe(10_000_000_000n);
    expect(toNano('1.5e-00009')).toBe(2n);
    expect(toNano('-1.5e-00009')).toBe(-2n);
    expect(toNano(`1e-${'9'.repeat(400)}`)).toBe(0n);
    expect(toNano(`1e${'9'.repeat(400)}`)).toBe(0n);
    expect(toNano(`0e${'9'.repeat(400)}`)).toBe(0n);
    expect(nanoToHours(toNano('0.005000001') + toNano('-1.5e-9'))).toBe(0);
    for (const bad of ['', 'abc', '.', '-', 'e5', '1e', null, undefined, Number.NaN, {}]) expect(toNano(bad)).toBe(0n);
  });

  it('sums 3,000 registrations of 23.999995 hours to 71,999.99 in the answer', async () => {
    const fake = world();
    fake.db.work_report = Array.from({ length: 3000 }, (_, index) => report(index + 1, 2, 'Bo', '2026-09-22', '23.999995'));
    const answer = data(await gateway(fake).callTool('hours_summary', { fromDate: '2026-09-21', toDate: '2026-09-27' }));
    expectFits('hours_summary', answer);
    expect(answer.totals.hours).toBe(71_999.99);
    expect(answer.byEmployee[0].hours).toBe(71_999.99);
    expect(answer.byDay[1].hours).toBe(71_999.99);
  });
});
