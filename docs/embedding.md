# Embedding (`./gateway`)

`mcp-server-intempus/gateway` lets a host application run the tools
in-process instead of over MCP, in the same shape as `mcp-server-template`.
One process can run several gateway instances, for example one per tenant.

```ts
import { createIntempusGateway, intempusToolCatalog } from 'mcp-server-intempus/gateway';

const gateway = createIntempusGateway({
  apiUser: tenant.intempusUser,
  apiKey: tenant.intempusKey,
  policy: { enableWrites: true, audit: record => log(record) },
});
const result = await gateway.callTool('list_work_reports', { from: '2026-09-01', to: '2026-09-30' }, { caller: 'user-1', requestId: 'r-1' });
```

The module exports:

- `createIntempusGateway({ apiUser, apiKey, baseUrl?, fetchImpl?, timeoutMs?, maxRetryAfterSeconds?, policy? })`.
  `apiUser` is the Intempus API user (its user name; case matters) and
  `apiKey` that user's key; they are sent as `Authorization: ApiKey <user>:<key>`.
  Both are required and never read from the environment. `baseUrl` defaults
  to `https://intempus.dk/web/v1/` and must be an https address on
  `intempus.dk`: the key is sent nowhere else. `timeoutMs` defaults to 30000.
  A gateway instance reads no `INTEMPUS_*` variable at all (not the
  credentials, `INTEMPUS_BASE_URL`, `INTEMPUS_TIMEOUT_MS`,
  `INTEMPUS_ENABLE_WRITES`, `INTEMPUS_AUDIT_LOG`, `INTEMPUS_PROFILE`,
  `INTEMPUS_IDENTITY_MAP`, `INTEMPUS_TRUST_FORWARDED_USER` or
  `INTEMPUS_OPERATION_SECRET`).
- `gateway.tools` (the tools enabled on the instance) and
  `gateway.callTool(name, input, { caller, requestId, actAs? })`, which returns
  `{ content, structuredContent?, isError?, failure?, actAsRefused? }`. Names are accepted as the
  gateway name (`list_cases`) or the MCP server name (`intempus_list_cases`),
  in any case. Input is validated with the tool's zod schema before anything
  is sent, and unknown fields are refused. The audit records of the call hold
  `caller` only as an HMAC pseudonym (a per-process key) and a request id of
  the server's own; the host's `requestId` is not written. An error is
  recorded as a fixed code (`http_<status>`, `timeout`, `refused` or
  `error`), never as its message.
- `intempusGatewayTools`: the definitions (`name`, `title`, `description`,
  `riskLevel`, `enabledByDefault`, `inputSchema` as JSON Schema derived from
  the zod schema the call is validated with).
- `intempusToolCatalog`: the same tools, deeply frozen, with `upstream`
  (method and path template of every Intempus request the tool may make,
  relative to the base URL), `broad` (true when the input chooses what
  kind of thing is read) and `self` (true for a self tool, see below). Hosts can build their own permission model from it
  without creating an instance.
- `GatewayConfigError` and the types (`IntempusGatewayOptions`,
  `IntempusGateway`, `InstancePolicy`, `AuditSink`, `GatewayToolDefinition`,
  `GatewayToolCatalogEntry`, `GatewayUpstreamOperation`, `GatewayToolResult`,
  `GatewayCallContext`, `GatewayActAs`, `GatewayActAsRefusal` and the JSON
  types), `ACT_AS_REFUSALS` and `ACT_AS_TEXTS`.

The company-wide tools run as the admin role and ignore `actAs`:

| Tool | Risk | Default | Broad | Intempus requests |
|---|---|---|---|---|
| `search_capabilities` | read | on | no | none |
| `list_cases` | read | on | no | `GET /case/` |
| `list_work_types` | read | on | no | `GET /work_type/`, `GET /employee/{id}/` |
| `list_employees` | read | on | no | `GET /employee/` |
| `get_employee` | read | on | no | `GET /employee/{id}/`, `GET /userprofile/` |
| `list_responsibilities` | read | on | no | `GET /responsible/`, `GET /responsible_for_{employee,department,case}/`, `GET /employee/` |
| `list_work_reports` | read | on | no | `GET /work_report/`, `GET /work_type/` |
| `hours_summary` | read | on | no | `GET /work_report/`, `GET /work_type/` |
| `list_customers` | read | on | no | `GET /customer/` |
| `list_balances` | read | on | no | `GET /balance/` |
| `get_employee_balances` | read | on | no | `GET /employee/`, `GET /balance/`, `GET /explored_employee_balance/` |
| `list_schedules` | read | on | no | `GET /schedule/`, `GET /work_type/` |
| `list_planned_work` | read | on | no | `GET /planned_work_report/`, `GET /work_type/` |
| `list_reference_data` | read | on | no | `GET /<kind>/` for the twelve reference lists |
| `get_resource` | read | on | **yes** | `GET /{resource}/`, `GET /{resource}/{id}/` |
| `manage_work_report` | write | off | no | reads of employee, work types, case and work report; `POST /work_report/`, `PATCH /work_report/{id}/` |
| `manage_case` | write | off | no | `GET /case/`, `POST /case/`, `PATCH /case/{id}/`, `GET /case/{id}/` |
| `manage_customer` | write | off | no | `GET /company/`, `POST /customer/`, `PATCH /customer/{id}/`, `GET /customer/{id}/` |
| `manage_schedule` | write | off | no | `GET /company/`, `POST /schedule/`, `PATCH /schedule/{id}/`, `GET /schedule/{id}/`, `GET /work_type/` |
| `manage_employee` | write | off | no | employee, company and userprofile reads; `POST /employee/`, `POST /contract/`, `PATCH /employee/{id}/`, `PATCH /contract/{id}/`, `PATCH /userprofile/{id}/` |
| `manage_contract` | write | off | no | `POST /contract/`, `PATCH /contract/{id}/`, `GET /contract/{id}/` |
| `manage_user_access` | write | off | no | `GET /userprofile/`, `POST /userprofile/`, `PATCH /userprofile/{id}/`, `GET /employee/{id}/` |
| `manage_responsibility` | write | off | no | `POST` and `DELETE` on `/responsible/` and `/responsible_for_{employee,department,case}/` |

**Acting as the person (self tools, 0.6.0).** The host can give the person a
call is made for as `actAs: { email, name? }` in the call context: an address
the host has verified. The self tools (`self: true` in the catalog) work only
on that person's own Intempus employee:

| Tool | Risk | Default | Intempus requests |
|---|---|---|---|
| `get_my_profile` | read | on | `GET /employee/`, `GET /employee/{id}/` |
| `list_my_work_reports` | read | on | `GET /employee/`, `GET /work_report/`, `GET /work_type/` |
| `my_hours_summary` | read | on | `GET /employee/`, `GET /work_report/`, `GET /work_type/` |
| `register_time` | write | off | `GET /employee/`, `GET /employee/{id}/`, `GET /work_type/{id}/`, `GET /work_type/`, `GET /case/{id}/`, `POST /work_report/` |
| `update_my_work_report` | write | off | `GET /employee/`, `GET /work_report/{id}/`, `GET /work_type/{id}/`, `GET /work_type/`, `GET /case/{id}/`, `PATCH /work_report/{id}/` |
| `delete_my_work_report` | write | off | `GET /employee/`, `GET /work_report/{id}/`, `GET /employee/{id}/`, `DELETE /work_report/{id}/`, `GET /work_type/` |
| `get_my_balances` | read | on | `GET /employee/`, `GET /balance/`, `GET /explored_employee_balance/` |
| `get_my_planning` | read | on | `GET /employee/`, `GET /planned_work_report/`, `GET /work_type/` |

- **Exactly one employee.** The gateway reads the employees and takes the one
  whose Intempus username or work email is the address, case-insensitive.
  None, or more than one with the address in either field, refuses the call
  with `actAsRefused: 'no_user'` and a fixed text; nothing more is read or
  sent. The private `personal_email` never counts, and the identity map
  (`INTEMPUS_IDENTITY_MAP`) and the rest of the environment are not read.
- **No fallback.** A self tool without `actAs` is refused with
  `actAsRefused: 'invalid'` before anything is read; so is any call with a
  malformed `actAs` (`null`, not an object, not an email address). A self
  tool never runs as the API user or for another employee: it takes no
  employee id, and a time registration it corrects or deletes must belong
  to the person, or it is answered as not found and nothing is changed.
- **Deleting is a write, like deleting a draft.** `delete_my_work_report`
  deletes only the person's own registration while it is neither approved
  nor locked: the registration and the owner's contract (its locked date)
  are read right before the delete.
- **The address is only used to find the employee.** It is not written to
  the audit (which has the host's `caller` as a pseudonym and `GATEWAY_ACTOR`
  as the actor), not put in any text of ours and not written to Intempus;
  the time registration's creation id is built from the actor and the
  employee id. Intempus' own history still names the API user, which is why
  the API user must be allowed to create, change and delete time
  registrations in Intempus.
- The self tools get the same personal-data layer as their company-wide
  equivalents (absence reasons and sensitive balance names left out).

The catalog holds the exact list; a test checks it against the requests each
tool makes. `get_resource` is broad: it reads any resource of an allowlist by
name. Not in the gateway: `whoami`, the team tools (`list_team*`,
`get_team_*`), and `prepare_admin_change` / `commit_prepared_operation`
(irreversible deletes and period locks, which need a two-step confirmation
the host has no tool for). They stay in the MCP server.

**Personal data.** Whatever role the host gives a caller, a fixed layer on
every gateway result (after the handler, before redaction;
`src/gateway-privacy.ts`) leaves out:

- private contact data and identity numbers: fields named like
  `personal_email` / `personalEmail`, next of kin, relatives, emergency
  contacts, CPR or social security numbers and birth dates, in views and raw
  rows;
- absence reasons: a time registration (`list_work_reports`,
  `manage_work_report`) with an absence work type (`vacation_or_leave`) whose
  name is not exactly one of the neutral names (ferie, feriefri, feriefridag,
  afspadsering, timebank, fridag, helligdag, holiday, vacation, time off in
  lieu, case-insensitive) has the work type name `Absence` and no category or
  remarks, and planned work and schedules of such a type have no free-text
  fields (remarks, notes, comments, descriptions) and no work type or
  category name; an entry without a readable work type counts as absence; a work type not marked as no absence
  (`vacation_or_leave: false`), or one the company does not have, counts as
  an absence type (fail closed). A masked entry keeps no reference to its
  work type or category (no id, URI or embedded object, at any depth), so it
  cannot be linked back through `list_work_types`; only
  `workType: { name: "Absence" }` remains;
- in `get_employee_balances`, the name of a balance that is not neutral
  (`Absence` instead; the numbers and the employee stay, but no `balanceId`,
  unit or other reference to the definition). `list_balances` and
  `list_work_types` show the company's own set-up unchanged.

`get_resource` refuses, with a fixed text and without a request, the
resources that hold people's absence or its reasons in raw form:
`work_report`, `historical_work_report`, `explored_employee_balance`,
`holiday_year_balance`, `holiday_year_balance_work_type`,
`work_type_balance`, `planned_work_report`, `incident`,
`missing_report_anomaly` and `schedule`.

**Instance policy.** With `policy: { enableWrites, disabledTools, audit }`
the host decides the instance's policy: the write tools run only with
`enableWrites: true`, the disabled tools are left out of `tools` (and out of
`search_capabilities`) and refused when called, and the audit records go to
`audit` (none without it). `disabledTools` must name gateway tools. A sink
that throws on a start record refuses the call. Without `policy` the instance
has writes off, no disabled tools and no audit. Every call runs in a call
scope of its own (AsyncLocalStorage), so a call made from inside another
instance's call never inherits its policy, sink, redactor or caller. There is
no process-wide registry of keys, and nothing read from Intempus (employees,
company) is kept between calls: each call reads what it needs again.

**Results.** A successful result has `structuredContent` and one text block:
a short summary, a blank line, and the same data as compact JSON. Passwords,
PINs and keys are never returned: the server strips them from Intempus rows,
a password it or Intempus generates for a new employee is never part of a
result, and the gateway replaces the value of every credential-named field
(`password`, `current_password`, `pin`, `api_key`, `secret`, `token` …) with
`‹redacted›`. The data is redacted twice against the instance's key (exact
value, URL- and JSON-encoded forms and any piece of 6 characters or more, in
strings, object keys and the string form of numbers and booleans) and for
credential-shaped text before it is serialised.

**Errors.** An error result carries our own English text, never Intempus'
response body (including its Danish validation messages), a redirect's
`Location` or the configured address. An HTTP failure reads
`Intempus API request failed with HTTP <status>`, followed by
` | <our hint>` and ` | retry-after=<seconds>s` where Intempus sends one, so a
host can map it by status. Such a result also has
`failure: { httpStatus, requestId? }`: the status, and the vendor's request
id from a response header (`REQUEST_ID_HEADERS` in `src/errors.ts`) only when
it is a hex id of 8 to 64 characters (one run of hex digits, or groups of
four or more joined by single hyphens, as in a UUID) and does not hold the
shape of a personal number, so a host can count failures without reading
their text. The hints are fixed (400, 401, 403, 404, 405, 409,
429, 500, 502, 503, 504, redirects). For a 400 the gateway compares the body
with a short fixed list of known Intempus validation messages
(`KNOWN_PROBLEMS` in `src/errors.ts`) and, on a match, uses our own text for
it instead of the 400 hint; nothing else of the body is kept. Other errors
are `Intempus did not answer within the time limit. Retry later.`,
`Intempus could not be reached.` (with a system error code from a fixed
list), `The Intempus call failed.`, `Invalid input for <tool>: …`,
`Unsupported Intempus gateway tool.`, the policy refusals
(`Writes are disabled: …`, `tool is disabled on this instance by the embedding host: …`)
and the server's own checks (a closed case, a locked period, a duplicate,
a missing field), which quote only ids, dates and the caller's own input.
