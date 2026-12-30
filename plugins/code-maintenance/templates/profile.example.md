<!--
  WORKED EXAMPLE — a profile for a TypeScript/Node API service.

  Copy the STRUCTURE, not the content:
  every invariant below is specific to this imaginary service, and a generic
  copy of it would be worth almost nothing in your repo.

  The value is entirely in the `### Invariants` blocks. Everything else is
  scaffolding you can generate with:
      node <plugin>/scripts/profile.mjs scaffold
-->
---
stack: Node.js API (TypeScript) + Fastify + Prisma + BullMQ + Redis
targets: Node 20 LTS, Postgres 15, single-region deploy, p99 < 300ms
source_roots: src, test
concurrency_model: Single-threaded event loop — synchronous code between awaits is atomic, so an in-process "race" that never yields is not a race. Real concurrency comes from multiple pods and BullMQ workers hitting the same rows, so every cross-request invariant needs a DB constraint or lock, never an in-memory guard.
verify_analyze: npm run lint && npx tsc --noEmit
verify_test: npm test
verify_format: npm run format:check
verify_codegen: npx prisma generate
generated_globs: src/generated/**, *.d.ts, prisma/migrations/**
severity_note: data loss or cross-tenant data exposure, money moved twice, or an unbounded queue that takes the service down
---

# Constraints

- **Multi-tenant.** Every query touching tenant data must be scoped by `tenantId`. A missing
  scope is a cross-tenant leak, which is the worst bug this service can have.
- **Horizontally scaled.** Any invariant enforced by an in-memory variable (a Map, a module
  flag, a local cache) is NOT enforced — another pod does not see it. Cross-request
  invariants need a unique constraint, a row lock, or a Redis lock with a TTL.
- **Money operations must be idempotent.** Every write to `payments` or `ledger_entries`
  carries an idempotency key and is safe to replay; a retried webhook must not double-charge.
- **BullMQ jobs are at-least-once.** A handler that is not idempotent will eventually run
  twice in production.
- **Node 20 LTS.** No APIs newer than 20.x without a documented polyfill.

# Never flag

- **`ledger_entries` is append-only and never updated in place.** The apparent "duplicate"
  rows for a correction are a reversal plus a re-post, which is deliberate accounting
  practice, not a bug.
- **`src/generated/**` is Prisma output.** Never propose editing it; changes go in
  `schema.prisma`.
- **The retry wrapper around Stripe calls looks redundant with BullMQ's own retry.** It is
  not: it distinguishes 4xx (do not retry) from 5xx/network (retry), which BullMQ cannot.

# Scanners

## scanner: A — http-api
paths: src/routes/**, src/middleware/**, src/schemas/**
categories: authz-bypass, tenant-isolation, input-validation, error-handling
regressions: regression_missing_tenant_scope

Subsystem: Fastify routes, auth/tenant middleware, request validation, error serialization.

### Invariants to prove or disprove
- INV-A1 (tenant scoped): EVERY handler that reads or writes tenant data derives `tenantId`
  from the authenticated principal, never from a request body/param/query. Historic bug: a
  bulk-export route took `tenantId` from the query string and trusted it. Verify no route
  reads a tenant identifier from user-controlled input.
- INV-A2 (authz before work): the authorization check happens BEFORE any DB read, external
  call, or side effect — not after, and not interleaved. An authz failure must not be
  observable through timing or a partially-applied side effect.
- INV-A3 (errors do not leak): the error serializer never returns a stack trace, SQL text,
  internal hostname, or upstream provider message to the client. `4xx` bodies are shaped by
  an allowlist, not by redacting a denylist.
- INV-A4 (validation is total): every route has a schema covering body, params AND query.
  An unvalidated field that reaches Prisma is an injection surface for filter objects.

### Journeys to trace end to end
1. Unauthenticated request → middleware → handler: can any route be reached without the auth hook? Check hook registration order and per-route overrides.
2. Authenticated as tenant A, request a resource id belonging to tenant B: which layer rejects it, and is that layer on every path?
3. A handler throws mid-request after a partial write: what does the client see, and is the write rolled back?

### Files
Primary: src/routes/, src/middleware/auth.ts, src/middleware/tenant.ts, src/lib/errors.ts
Secondary: src/schemas/, src/server.ts

## scanner: B — data-layer
paths: src/repositories/**, src/db/**, prisma/schema.prisma
categories: data-corruption, transaction-atomicity, n-plus-one, migration-safety
regressions: regression_nonatomic_transfer

Subsystem: Prisma repositories, transactions, migrations, connection pooling.

### Invariants to prove or disprove
- INV-B1 (tx atomic and complete): every multi-write operation runs inside ONE transaction,
  and no external side effect (HTTP call, queue publish, cache write, email) happens inside
  it — those cannot be rolled back. Historic bug: a balance transfer debited in a transaction
  and credited outside it, so a crash between the two lost money.
- INV-B2 (constraints, not code): uniqueness and referential rules that must hold across
  concurrent requests are enforced by a DB constraint, not by a read-then-write check in
  application code. A `findFirst` followed by `create` is a race across pods, always.
- INV-B3 (no unbounded reads): no query returns an unbounded result set. Every list path has
  a limit, and every loop over records is paginated with a keyset (not OFFSET, which skips
  rows when the underlying set shifts).
- INV-B4 (migrations reversible and safe): no migration takes a long lock on a large table
  (adding a NOT NULL column with a default, or an index without CONCURRENTLY) — that is a
  production outage.

### Journeys to trace
1. Two concurrent requests transferring from the same account: what serializes them? Name the lock or constraint, and confirm it exists in the schema.
2. A transaction that fails on its last statement: is every prior write rolled back, and did anything already leave the process (queue publish, webhook)?
3. The largest list endpoint under a tenant with 1M rows: is the query bounded and indexed?

### Files
Primary: src/repositories/, src/db/client.ts, prisma/schema.prisma
Secondary: prisma/migrations/ (most recent 5 only), src/db/pool.ts

## scanner: C — jobs-and-queues
paths: src/jobs/**, src/workers/**
categories: idempotency, queue-safety, resource-leak, error-handling
regressions: regression_double_charge

Subsystem: BullMQ producers/consumers, scheduled jobs, retry and dead-letter behaviour.

### Invariants to prove or disprove
- INV-C1 (idempotent handlers): every job handler is safe to run twice. Delivery is
  at-least-once, so "it only runs once in practice" is not a defence. Look for a natural
  idempotency key or a dedupe row — not an in-memory Set (see the horizontal-scaling constraint).
- INV-C2 (bounded queues): no producer can enqueue without bound. A fan-out job that
  enqueues one child per row of an unbounded query will take Redis down.
- INV-C3 (failures are visible): a handler that throws lands in the dead-letter queue with
  enough context to replay it. Nothing is swallowed into a bare `catch {}`.
- INV-C4 (graceful shutdown): on SIGTERM, in-flight jobs finish or are returned to the queue;
  the process does not exit mid-job leaving a half-applied write.

### Journeys to trace
1. The payment-capture job runs twice for the same order: is the customer charged twice? Trace the exact key that prevents it.
2. A downstream provider times out mid-job: what state is left, and does the retry resume cleanly or duplicate work?
3. Deploy during a queue backlog: SIGTERM → in-flight handler → shutdown. Anything lost?

### Files
Primary: src/jobs/, src/workers/index.ts, src/lib/queue.ts
Secondary: src/lib/redis.ts, src/config/queues.ts

## scanner: D — seams-boundaries
paths: src/services/**, src/lib/**
categories: lifecycle-handoff, state-corruption, cache-coherence, race-condition
regressions:

Subsystem: the BOUNDARIES between HTTP, data layer, and jobs — where ownership of a piece of
state changes hands. Stay OUT of single-file logic; hunt the handoffs. Most of the worst bugs
in a service like this live here, and no single-directory scanner is looking.

### Invariants to prove or disprove
- INV-D1 (cache coherence): every write path that changes a cached entity invalidates or
  updates the cache. Map each cached key: who writes the source of truth, who invalidates,
  and whether a path exists that writes without invalidating.
- INV-D2 (publish after commit): a queue publish or webhook that reflects a DB change happens
  AFTER the transaction commits, never inside it. Publishing inside a transaction that later
  rolls back tells the rest of the system about something that never happened.
- INV-D3 (one owner per invariant): no rule is enforced in two places with different logic
  (e.g. route-level validation and a service-level check that disagree). Two enforcers that
  drift are worse than one.

### Journeys to trace
1. Update an entity via HTTP → repository → cache → a job that reads the same entity: can the job observe stale data? Which write invalidates the cache, and is it on every path?
2. A request that writes to the DB and publishes a job: trace the ordering against the commit.
3. The same business rule enforced in a route schema and in a service method: do they agree today? What happens when only one is changed?

### Files
Primary: src/services/, src/lib/cache.ts, src/lib/events.ts
Secondary: src/config/
