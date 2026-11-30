// Nothing read from Intempus is kept between tool calls: every call reads the employees and the company again.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIntempusGateway, type GatewayToolResult } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { FakeIntempus, seed } from './fake-intempus.js';

const KEY = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU'; // gitleaks:allow (test value, not a credential)

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('INTEMPUS_AUDIT_LOG', '');
  vi.stubEnv('INTEMPUS_IDENTITY_MAP', '');
  vi.stubEnv('INTEMPUS_IDENTITY_MAP_PATH', '');
  vi.stubEnv('INTEMPUS_APPROVER_UNASSIGNED_SCOPE', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const employeeListReads = (fake: FakeIntempus) => fake.calls.filter(call => call.method === 'GET' && call.path === 'employee/').length;
const companyReads = (fake: FakeIntempus) => fake.calls.filter(call => call.method === 'GET' && call.path === 'company/').length;
const employee = (fake: FakeIntempus, id: number) => fake.db.employee!.find(row => row.id === id)!;

/** One long-lived MCP server, as over stdio: the same server answers every call. */
async function standalone(fake: FakeIntempus, onBehalfOf?: string) {
  const server = createServer({ client: fake.client(), onBehalfOf });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? '';
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      // error text
    }
    return { isError: result.isError === true, text, data: data as Record<string, any> };
  };
}

describe('MCP server: no answers kept between calls', () => {
  it('lists the employees as they are now on every call', async () => {
    vi.stubEnv('INTEMPUS_PROFILE', 'admin');
    const fake = new FakeIntempus(seed());
    const call = await standalone(fake);

    const first = await call('intempus_list_employees');
    expect(first.data.employees.map((row: { name: string }) => row.name)).toEqual(['Ann', 'Bo', 'Cy']);
    expect(employeeListReads(fake)).toBe(1);

    employee(fake, 2).name = 'Bodil';
    fake.db.employee!.push({ id: 4, number: '4', name: 'Dea', username: 'dea', email: 'dea@example.com', active_contract: true, contract: [] });

    const second = await call('intempus_list_employees');
    expect(second.data.employees.map((row: { name: string }) => row.name)).toEqual(['Ann', 'Bodil', 'Cy', 'Dea']);
    expect(employeeListReads(fake)).toBe(2);
  });

  it('finds the caller again on every call, so a changed or removed employee is noticed at once', async () => {
    vi.stubEnv('INTEMPUS_PROFILE', 'employee');
    const fake = new FakeIntempus(seed());
    const call = await standalone(fake, 'ann@example.com');

    expect((await call('intempus_whoami')).data.employee.name).toBe('Ann');
    employee(fake, 1).name = 'Ann Andersen';
    expect((await call('intempus_whoami')).data.employee.name).toBe('Ann Andersen');

    employee(fake, 1).username = 'someone-else';
    employee(fake, 1).email = 'someone-else@example.com';
    const third = await call('intempus_whoami');
    expect(third.isError).toBe(true);
    expect(third.text).toMatch(/No Intempus employee matches/);
    expect(employeeListReads(fake)).toBe(3);
  });

  it('reads the employee list once within a call, and again in the next call', async () => {
    vi.stubEnv('INTEMPUS_PROFILE', 'employee,approver');
    const fake = new FakeIntempus(seed());
    const call = await standalone(fake, 'ann@example.com');

    // Finding Ann and listing her team both need the employee list: one read for the call.
    const first = await call('intempus_list_team');
    expect(first.data.employees.map((row: { name: string }) => row.name)).toEqual(['Bo']);
    expect(employeeListReads(fake)).toBe(1);

    employee(fake, 2).name = 'Bodil';
    const second = await call('intempus_list_team');
    expect(second.data.employees.map((row: { name: string }) => row.name)).toEqual(['Bodil']);
    expect(employeeListReads(fake)).toBe(2);
  });

  it('reads the company again for every customer it creates', async () => {
    vi.stubEnv('INTEMPUS_PROFILE', 'admin');
    vi.stubEnv('INTEMPUS_ENABLE_WRITES', 'true');
    const fake = new FakeIntempus(seed());
    const call = await standalone(fake);

    expect((await call('intempus_manage_customer', { action: 'create', name: 'Første Kunde ApS' })).isError).toBe(false);
    fake.db.company = [{ id: 6, name: 'Nyt Firma', resource_uri: '/web/v1/company/6/' }];
    expect((await call('intempus_manage_customer', { action: 'create', name: 'Anden Kunde ApS' })).isError).toBe(false);

    expect(companyReads(fake)).toBe(2);
    const posts = fake.writes().filter(write => write.method === 'POST' && write.path === 'customer/');
    expect(posts.map(post => (post.body as { company: string }).company)).toEqual(['/web/v1/company/5/', '/web/v1/company/6/']);
  });
});

describe('gateway: no answers kept between calls', () => {
  const data = (result: GatewayToolResult) => result.structuredContent as Record<string, any>;

  it('lists the employees as they are now on every call of the same instance', async () => {
    const fake = new FakeIntempus(seed());
    const gw = createIntempusGateway({ apiUser: 'Api@Example.com', apiKey: KEY, fetchImpl: fake.fetchImpl, timeoutMs: 5_000 });

    const first = await gw.callTool('list_employees', {});
    expect(data(first).employees.map((row: { name: string }) => row.name)).toEqual(['Ann', 'Bo', 'Cy']);

    employee(fake, 2).name = 'Bodil';
    const second = await gw.callTool('list_employees', {});
    expect(data(second).employees.map((row: { name: string }) => row.name)).toEqual(['Ann', 'Bodil', 'Cy']);
    expect(employeeListReads(fake)).toBe(2);
  });

  it('finds the person again on every self call', async () => {
    const fake = new FakeIntempus(seed());
    const gw = createIntempusGateway({ apiUser: 'Api@Example.com', apiKey: KEY, fetchImpl: fake.fetchImpl, timeoutMs: 5_000 });
    const bo = { actAs: { email: 'bo@example.com' } };

    expect(data(await gw.callTool('get_my_profile', {}, bo)).name).toBe('Bo');
    employee(fake, 2).name = 'Bodil';
    expect(data(await gw.callTool('get_my_profile', {}, bo)).name).toBe('Bodil');

    employee(fake, 2).username = 'other';
    employee(fake, 2).email = 'other@example.com';
    expect((await gw.callTool('get_my_profile', {}, bo)).isError).toBe(true);
    expect(employeeListReads(fake)).toBe(3);
  });

  it('reads the company again for every customer it creates', async () => {
    const fake = new FakeIntempus(seed());
    const gw = createIntempusGateway({
      apiUser: 'Api@Example.com',
      apiKey: KEY,
      fetchImpl: fake.fetchImpl,
      timeoutMs: 5_000,
      policy: { enableWrites: true },
    });

    expect((await gw.callTool('manage_customer', { action: 'create', name: 'Første Kunde ApS' })).isError).toBeUndefined();
    expect((await gw.callTool('manage_customer', { action: 'create', name: 'Anden Kunde ApS' })).isError).toBeUndefined();
    expect(companyReads(fake)).toBe(2);
  });
});
