# mcp-server-intempus

An MCP server for [Visma Intempus](https://intempus.dk/web-doc/v1/): time registration, balances, cases, employees and planning. It lets Claude, or any other MCP-capable assistant, register and correct time for the person asking, show a team's hours to the person who approves them, and do company-wide administration, with employee, approver and admin roles on one endpoint.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Visma or Intempus.

- **Each person sees their own.** Employee tools are tied to the signed-in user; approvers see only the employees, departments and cases they are responsible for in Intempus.
- **Checked before it is sent.** A registration is checked against the contract, the locked period, the work model and the case before Intempus sees it, and a retry never registers twice.
- **Irreversible changes take two steps.** Deletes and period locks are prepared, shown, and only then committed.

## What you can ask

The answers below are shortened. The people, cases and numbers are made up.

**"Register 7.5 hours on case 2041 Harbour Lofts today, work type normal hours."**
> Registered: today, 7.5 hours of normal hours on 2041 - Harbour Lofts. It is not approved yet.

Uses `intempus_register_time`.

**"How much holiday and time off in lieu do I have left?"**
> 14.5 days of holiday and 11.0 hours of time off in lieu, as of today. This month's holiday accrual is added at month end.

Uses `intempus_get_my_balances`.

**"What is still waiting for approval in my team this week?"**
> 9 registrations for 61.5 hours: Maria Holm 4, Jonas Berg 3 and Ali Demir 2. The oldest is from Monday.

Uses `intempus_list_team_work_reports`.

**"How many hours did we register this week, and who has the most?"**
> 412.5 hours by 14 employees, 368 of them on cases and 22.5 absence. Most: Maria Holm 41.0, Jonas Berg 39.5 and Ali Demir 38.0. Wednesday was the biggest day.

Uses `intempus_hours_summary` (`intempus_my_hours_summary` for your own hours).

**"What was the sickness absence per department last month?"**
> Warehouse 4.2 % and Office 1.8 %, 3.1 % for the whole company. Counted: the work type "Sygdom"; a child's sickness and holiday are not.

Uses `intempus_sick_leave_by_group` (also `intempus_turnover_by_group` and `intempus_tenure_by_group`). Only groups of at least five people, never a person.

**"Where am I planned next week?"**
> Monday to Wednesday on 2041 - Harbour Lofts, Thursday and Friday on 2057 - School Extension B.

Uses `intempus_get_my_planning`.

**"Create Sara Lind as a new employee from 1 February, 37 hours a week."**
> Sara Lind is created with a contract from 1 February 2027. She can sign in to the approval app once she has been given access.

Uses `intempus_manage_employee`.

## What it covers

| Role | What the assistant can do |
|---|---|
| Employee | Own profile, time registrations, balances and planning; register, correct and delete own time while it is neither approved nor locked |
| Approver | The team's registrations, balances and planning (read only; approving happens in Intempus) |
| Admin | Employees, contracts and login access, responsibilities, time for anyone, cases, customers, balances, schedules, planned work and reference data |

Every tool per role, what Intempus' public API does not allow, and the Intempus facts the server relies on are in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 22 or later and an Intempus API user with its key. Build from source:

```bash
git clone https://github.com/borgels/mcp-server-intempus.git
cd mcp-server-intempus
npm ci
npm run build
# the stdio server is then: node dist/stdio.js
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "intempus": {
      "command": "node",
      "args": ["/path/to/mcp-server-intempus/dist/stdio.js"],
      "env": {
        "INTEMPUS_API_USER": "<API user>",
        "INTEMPUS_API_KEY": "<key>",
        "INTEMPUS_PROFILE": "employee",
        "INTEMPUS_DEFAULT_USER": "<your sign-in address>"
      }
    }
  }
}
```

Add `INTEMPUS_ENABLE_WRITES=true` to allow registrations and changes. For several people, run one container behind an authenticating gateway that passes each user and their roles; see [docs/configuration.md](docs/configuration.md). Every variable is explained in [`.env.example`](.env.example).

## Security in short

- The server calls Intempus as one API user, so Intempus' own history shows that user; the audit log records who actually asked.
- Per-user scoping relies on the gateway in front of the server, which signs users in and passes their identity and roles. Give the API user no more rights in Intempus than the admin role needs.
- The key is sent only to Intempus and never appears in errors, logs or results; passwords and PINs are never returned.
- Time registrations and employee data are personal data, which reaches the language model your client uses.

The guarantees, security model and threat model are in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [docs/tools.md](docs/tools.md): roles and tools, what the API does not allow, Intempus facts, other Intempus integrations.
- [docs/configuration.md](docs/configuration.md): configuration, deployment, Docker and the HTTP transport.
- [docs/security.md](docs/security.md): guarantees, security model and threat model.
- [docs/embedding.md](docs/embedding.md): running the tools inside your own application (`./gateway`), acting as the person, personal data.
- [docs/development.md](docs/development.md): development server, tests and the live smoke test.
- [docs/api-notes.md](docs/api-notes.md): what was verified against the Intempus API.
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.
- **Earlier versions:** versions released before 0.5.0 were licensed under Apache-2.0 and remain so.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them. See also [NOTICE](NOTICE).
