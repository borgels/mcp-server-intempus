# Tools and roles

Which tools each role gets, what Intempus' public API does not allow, and the Intempus facts the server relies on. The tools of the embeddable gateway are in [embedding.md](embedding.md).

## Roles

One server, one endpoint. Every user holds one or more **roles**, and the tools they see are the union of those roles. With `INTEMPUS_PROFILE=roles` the roles arrive per request in `X-MCP-Roles`. The gateway derives that header from the user's groups in its identity provider, and it is honored only together with `INTEMPUS_TRUST_FORWARDED_USER=true`; a user with no role gets 403. A fixed role or list (e.g. `INTEMPUS_PROFILE=employee` or `employee,approver`) gives every request the same roles, which is useful for stdio.

- **`employee`** — self-service for full- and part-time employees, hard-scoped to the requesting user:
  - `intempus_get_my_profile`, `intempus_list_my_work_reports`, `intempus_my_hours_summary`
  - `intempus_register_time`
  - `intempus_update_my_work_report` / `intempus_delete_my_work_report`, only while the report is neither approved nor locked
  - `intempus_get_my_balances`, `intempus_get_my_planning`
- **`approver`** — a read-only team view:
  - `intempus_list_team`
  - `intempus_list_team_work_reports`, e.g. what awaits approval
  - `intempus_get_team_balances`, `intempus_get_team_planning`

  Scope is the employees, departments and cases the user is responsible for in Intempus (`responsible_for_employee` / `_department` / `_case`), or everyone with `INTEMPUS_APPROVER_UNASSIGNED_SCOPE=all` when Intempus has no assignments. **Approving happens in Intempus itself** — see [below](#not-possible-via-intempus-public-api).
- **`admin`** — company-wide:
  - employees (`intempus_manage_employee` create/update/offboard), contracts, login access
  - approvers and responsibilities, which is what scopes the approver role
  - time for anyone (also summed: `intempus_hours_summary`), cases, customers, balances, schedules, planned work, reference data
  - HR figures per department for groups of at least five: `intempus_sick_leave_by_group`, `intempus_turnover_by_group`, `intempus_tenure_by_group` ([below](#hr-figures))
  - allowlisted generic reads (`intempus_get_resource`)
  - the two-step `intempus_prepare_admin_change` → `intempus_commit_prepared_operation` for deletes and period locks (contract `locked_date`)

Every role gets `intempus_whoami` (shows your roles and linked employee), `intempus_search_capabilities`, `intempus_list_cases` and `intempus_list_work_types`.

## HR figures

Three read tools give one figure each per Intempus department, with one fixed definition. The server reads what it needs on every call, computes the figure and passes on only the groups: never a name, an employee id, a date for one person, a note or an absence reason. Nothing is kept between calls.

| Tool | Definition | Period |
|---|---|---|
| `intempus_sick_leave_by_group` | Approved hours on own-sickness work types ÷ planned norm hours (Intempus Planning) × 100 | One calendar month, quarter or year, default the last whole month |
| `intempus_turnover_by_group` | People whose employment ended (each once) ÷ ((employed on the first day + on the last day) ÷ 2) × 100, also leavers and leavers within their first year | One calendar month, quarter or year, default the last whole calendar year |
| `intempus_tenure_by_group` | Average years from the start of the current employment (its first contract; contracts in a row are one employment) to the reference day, in whole years | The last day of a month that has ended, default the last whole month |

- **Own sickness** is an absence work type (`vacation_or_leave`) whose name speaks of sickness and not of a child, a relative, pregnancy or parental leave. Intempus has no field that says sickness, so the answer names every type counted and every other absence type. Sickness registered in days is spread evenly over the person's planned working days, each day counted as that day's norm hours (a day on no planned working day is 0 hours, and never more days than working days).
- **Approved sickness.** Only approved registrations count. The hours still waiting for approval are given as `unapprovedSickHours`, and people employed without planned norm time as `peopleWithoutNormHours`, both for the whole company and only beside a figure.
- **At least five.** Every line covers at least five people. Smaller departments go into one line of `kind` `other`; when that is under five too, it goes into the smallest line shown. A company under five gets no figure, only an explanation. There is no department or employee filter, so nobody can make a group of their own choosing.
- **Incomplete reads give no figure.** When not everything could be read in one call, the answer says so and has no figure.
- **Fixed periods.** Only one whole calendar month (`fromMonth` and `toMonth` the same, or only one of them), one calendar quarter or one calendar year that has ended; any other span is refused with the choices. So two answers cannot be subtracted to show a part of a period.
- **Neutral line kinds.** Each line has `kind`: `department` (`group` is its name, null when it has none), `noDepartment` or `other`; no English names, so the host says them in the person's language.

## Not possible via Intempus' public API

Verified live on 2026-09-29 (details in [docs/api-notes.md](api-notes.md)):

- **Approving time.** `approved` is read-only, and `approved_by_initial` / `approved_by_final` can be set (to a *user profile*) without the report becoming approved. Approval stays in Intempus' web/approval app; the approver role shows what is waiting. Intempus' own MCP server (`mcp.intempus.dk`, needs an `X-Security-Key` from Intempus) advertises bulk approval — the way to get approval into Claude, if wanted.
- **Locking work reports** (`work_report/bulk/`) needs Intempus' "work report state" feature, which is not enabled on every account (401 "…only be updated if the feature is enabled"). The prepare kind `lock_work_reports` works once Intempus enables it; period locks via the contract's `locked_date` work today.
- **Deleting employees.** Intempus refuses (409) while a user profile exists, every employee gets one, and user profiles cannot be deleted. Employees are removed by **offboarding**: open contracts end on the last day and backend/approval logins are revoked.

## Intempus facts this server relies on

Verified against a production account on 2026-09-29; details in [docs/api-notes.md](api-notes.md).

- Auth `Authorization: ApiKey <username>:<key>`; the username is **case-sensitive**.
- `employee` cannot be filtered on email, and username has no case-insensitive filter, so identity is matched in memory. The employee list is read fresh for every tool call (once per call) and never kept after it.
- `explored_employee_balance` and `schedule` answer HTTP 500 to cursor pagination; the client falls back to offset paging.
- Relations are URIs in lists but embedded objects in some detail responses (e.g. `work_type.work_model`); both are handled.
- Holiday balances accrue at month end: a balance "as of today" does not include this month's accrual yet.
- Rate limit is 500 requests/minute **per Intempus user**, shared with every integration using the same key.

## Relation to other Intempus integrations

Other systems may keep their own direct Intempus integration (cases out, approved time in). This server follows the common case convention: `intempus_manage_case` with `projectNumber` names the case `"<projektnr> - <navn>"`, and refuses a create when the number or name already exists.
