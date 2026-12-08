# Security

What the server guarantees, and where the responsibility of the gateway in front of it begins. Report vulnerabilities as described in [SECURITY.md](../SECURITY.md).

## Guarantees

- **Identity fails closed.** The gateway-verified UPN (`X-MCP-User`, honored when `INTEMPUS_TRUST_FORWARDED_USER=true` and `MCP_HTTP_TOKEN` is set) must resolve to exactly one Intempus employee — by `INTEMPUS_IDENTITY_MAP`, then Intempus username, then work email, case-insensitive. The private `personal_email` is never used. Employee and approver tools never accept a foreign employee id as "me"; reports of others read as "not found".
- **Approvers stay in scope.** A user without an approver level in Intempus gets nothing on the approver endpoint, and one with a level but no assignments sees nobody (unless `INTEMPUS_APPROVER_UNASSIGNED_SCOPE=all`).
- **Registrations are checked before they are sent** against the rules Intempus enforces: a contract covering the date, outside the contract's locked period, a work type from the contract's work model, start/end times for interval work types, a case for project work, an open case. Editing or deleting an existing report is also refused when its current date lies in the locked period, so time cannot be moved out of or removed from a closed period. `creation_id` (a name-based UUID, SHA-256, of user + employee + `idempotencyKey`) makes retries safe — a retry returns the same report.
- **Irreversible admin changes are two-step** (deleting work reports and schedules included — `intempus_manage_work_report` and `intempus_manage_schedule` only create and update): the prepare result is an HMAC-signed preview naming every affected record; commit accepts only an unaltered operation signed by this server, within 15 minutes, by the user who prepared it, whose steps still pass the allowlist. The gateway can gate the commit tool with a separate duty group.
- **Forwarded headers need the bearer token.** The HTTP transport refuses to start with `INTEMPUS_TRUST_FORWARDED_USER=true` and no `MCP_HTTP_TOKEN`; `X-MCP-User` and `X-MCP-Roles` are honored only under both. The token is compared in constant time.
- **Writes need `INTEMPUS_ENABLE_WRITES=true`** — checked in the policy and again in every write path.
- **Attribution.** The API key belongs to one Intempus user, so Intempus' own history shows that user for every change. The JSONL audit (`INTEMPUS_AUDIT_LOG`) records the signed-in user, roles, tool and a hash of the arguments (plus the operation hash on commits); requests without `X-MCP-User` are refused when trust is enabled.
- Passwords are set only for a new employee (`manage_employee` `create`); an update never changes a password, nor the sign-in address of someone with access to the backend or the approval app.
- No credentials in tool arguments or results: generated passwords are never echoed, password/PIN fields are stripped from raw reads, `api_key`/`outlook_credential` are not readable.

## Security model

- The server calls Intempus as one API user (`INTEMPUS_API_USER` /
  `INTEMPUS_API_KEY`); Intempus records every change as that user. The JSONL
  audit log ties each change to the signed-in user.
- Per-user scoping (employee/approver tools pinned to `X-MCP-User`, roles from
  `X-MCP-Roles`) relies on the identity-aware gateway in front of the server:
  it authenticates users, sets those headers itself and is the only caller
  holding `MCP_HTTP_TOKEN`. The headers are only honoured with
  `INTEMPUS_TRUST_FORWARDED_USER=true` and a token. Per-user authorization
  belongs in that gateway.
- `MCP_HTTP_TOKEN` decides who may call the server at all. It does not tell
  users apart.
- Tool access is not data access. Roles limit which tools a user is offered,
  but the API user decides what data the server can reach. Give the API user
  no more rights in Intempus than the admin role needs.
- The HTTP server does not terminate TLS. Run it behind a reverse proxy that
  does, or keep it on a private network.

## Threat model

What the gateway guarantees about the API key, and what it does not.

**Scope.** Guarantees (a), (b) and (c) apply to the embeddable gateway
(`./gateway`). The standalone MCP server, configured from the environment
for one key, keeps best-effort redaction: its errors and audit records are
redacted, but it is not held to these guarantees, and it shows Intempus'
validation messages so a failed write says what to fix.

**Guaranteed:**

- **(a) The key never reaches anything persisted or shared:** audit sinks,
  logs, error texts. Errors are our own texts; audit records and everything
  a gateway instance returns are redacted with the instance's own key before
  they leave it.
- **(b) No Intempus-controlled free text in errors.** An error carries our
  own fixed text, the HTTP status, numbers we parse (Retry-After), ids and
  dates of a fixed shape, and our text for a validation message from a fixed
  list we wrote down; never a response body, an Intempus message, a name
  from Intempus data, a redirect's `Location`, or the message of an error
  thrown while calling Intempus. Errors never quote a configuration value.
- **(c) Results go only to the tenant whose key it is.** One gateway
  instance per tenant; every call runs in a scope of its own; nothing about a
  tenant is kept in process-wide state. The key is only sent to `intempus.dk`,
  and redirects are never followed.

**Not guaranteed (residual risk):** Intempus deliberately echoing the
customer's own key back in data. Results are redacted on a best-effort basis
(the exact key, its encoded forms and any piece of 6 characters or more); a
key that comes back otherwise transformed (split into pieces shorter than 6
characters, reversed, hashed) is not recognised. Such data reaches only the
tenant whose key it is. The API user name is not treated as a secret.

**Key admission and the sink check.** A gateway accepts only a key of
printable ASCII (0x21-0x7E) of at least 16 characters that shares no piece
of 6 characters with a string literal in `src/`
(`src/fixed-corpus.generated.ts`, kept up to date by a test; run
`node scripts/fixed-corpus.mjs` after changing a text), with the fixed
fallbacks (`src/fallbacks.ts`) or with the tool list. A refused key throws
`GatewayConfigError` when the gateway is created, before anything is built
or sent; the refusal is a fixed text that holds no piece of the key, and
every error a gateway throws has no `cause` and a `stack` of only
`name: message`. As the very last step, every output (the tool list, each
result as a whole, each audit record) is checked in its final form, and one
that still holds a piece of the key is replaced by a fixed fallback.
