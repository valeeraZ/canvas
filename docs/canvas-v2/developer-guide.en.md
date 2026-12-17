# Canvas v2 developer guide

[简体中文](developer-guide.zh-CN.md) · Internal engineering reference · 2026-12-17

You maintain a Python service for a bank’s payments team. An analyst sends you a screenshot. Branch A accepted three interbank transfers. Two have reached the recipients’ accounts. The dashboard shows an average time to credit of 20 minutes.

The analyst has one question. “The third transfer is still pending. Did we divide by two or by three?”

You could check the SQL. Then the analyst wants a breakdown by mobile banking and teller transactions. Each branch wants the chart in its own portal, limited to its transfers. Canvas lets authors choose fields while the backend keeps the calculation consistent and enforces each viewer’s access.

We’ll use Python and SQL to explore the proposed Canvas v2 design. The target services use Node.js and TypeScript. Chapter 1 needs only Python 3. To trace the request through working code, jump to the [PostgreSQL lab in chapter 12](#lab).

[Dashboard](#api) · [Semantic model](#model) · [Planning](#planner) · [Calculation errors](#math) · [Access](#policy) · [Files](#files) · [Jobs](#jobs) · [Kubernetes](#ops) · [Projects](#repo) · [Jenkins](#ci) · [Release and acceptance](#delivery)

<a id="api"></a>

## 1. An interbank transfer dashboard

Start with four fictional transfers. Each row represents one transfer accepted by the originating branch. We measure whole minutes from acceptance until the funds reach the recipient’s account. The example has just two states, pending and credited.

| Transfer ID | Originating branch | Current status | Time to credit |
| --- | --- | --- | --- |
| 1 | A | Credited | 10 minutes |
| 2 | A | Credited | 30 minutes |
| 3 | A | Pending | Unknown |
| 4 | B | Credited | 90 minutes |

Work out the numbers for branch A by hand, then run this in a Python session. Keep `db` open for the next experiments.

```python
import sqlite3

db = sqlite3.connect(":memory:")
db.executescript("""
CREATE TABLE transfer_rows (
    txn_id INTEGER PRIMARY KEY,
    origin_branch TEXT NOT NULL,
    status TEXT NOT NULL,
    credit_min INTEGER,
    CHECK ((status = 'PENDING' AND credit_min IS NULL) OR
           (status = 'CREDITED' AND credit_min IS NOT NULL AND credit_min >= 0))
);
INSERT INTO transfer_rows VALUES
    (1, 'A', 'CREDITED', 10),
    (2, 'A', 'CREDITED', 30),
    (3, 'A', 'PENDING', NULL),
    (4, 'B', 'CREDITED', 90);
""")

def summary():
    return db.execute("""
        SELECT origin_branch, COUNT(*), AVG(credit_min)
        FROM transfer_rows
        GROUP BY origin_branch
        ORDER BY origin_branch
    """).fetchall()

print(summary())
```

```text
[('A', 3, 20.0), ('B', 1, 90.0)]
```

We divided by two. `COUNT(*)` counts all three transfers accepted by branch A. `AVG(credit_min)` uses only the two known times, giving (10 + 30) ÷ 2 = 20 minutes. The `NULL` for transfer 3 means its final time is still unknown.

Replace `AVG(credit_min)` in the query with `AVG(COALESCE(credit_min, 0))` and run it again. The average drops to 13.33 minutes, as if the money had arrived immediately. That’s why the table’s `CHECK` constraint prevents storing a duration for pending transfers. Restore the original query before continuing.

To track how long a customer has already waited, define a separate metric. You’ll need one more field from the source, the acceptance timestamp. Subtract it from the time of the query.

### Saving and opening

Start with the save endpoint. An author moves a bar chart to the top left of the page. The API needs to remember where it goes, how to group the rows, and which metrics to calculate.

```mermaid
flowchart LR
    Editor -->|Save| API
```

A **widget** is one component, such as a chart. A **dashboard** holds the widgets and their layout. In this simplified definition, `querySpec` describes what to compute. `view` tells the renderer how to draw the result.

```json
{
  "id": "transfer_overview",
  "widgets": [{
    "id": "credit_time_by_branch",
    "layout": {"x": 0, "y": 0, "w": 6, "h": 4},
    "view": {"type": "bar", "x": "branch", "y": "avg_credit_min", "tooltip": ["transfer_count"]},
    "querySpec": {
      "model": "outbound_transfers",
      "version": 3,
      "dimensions": ["branch"],
      "metrics": ["transfer_count", "avg_credit_min"]
    }
  }]
}
```

```mermaid
flowchart LR
    Editor -->|Save| API -->|Definition| PG[(PostgreSQL)]
```

The confirmation for transfer 3 arrives. The recipient’s account was credited 50 minutes after acceptance. Update the row in the same Python session and rerun the query.

```python
db.execute("SAVEPOINT before_credit")
db.execute("UPDATE transfer_rows SET status = 'CREDITED', credit_min = 50 WHERE txn_id = 3")
print(summary())  # [('A', 3, 30.0), ('B', 1, 90.0)]
db.execute("ROLLBACK TO before_credit")
db.execute("RELEASE before_credit")
```

The count stays at three. The average moves to (10 + 30 + 50) ÷ 3 = 30 minutes with the same chart definition. The last two lines undo the update so we can reuse the original four transfers.

When someone reopens the dashboard, the API reads its definition and resolves data for that viewer and data version. The saved configuration is **metadata**. The transfer rows are business data. In production they stay in the approved source or file.

```mermaid
flowchart LR
    Viewer -->|Open| API
    API -->|Read definition| PG[(PostgreSQL)]
    API -->|Authorized query| Source[Data source]
    Source -->|Grouped rows| API
    API -->|Chart data| Viewer
```

Our SQL uses `origin_branch` and `credit_min`. The saved JSON only mentions `branch` and `avg_credit_min`. Where does the backend find the connection between them?

<a id="model"></a>

## 2. Store business definitions in PostgreSQL

Imagine building the field picker. Both `txn_id` and `credit_min` are integers. You want to offer an average time to credit. You probably wouldn’t offer an average transfer ID. The database type alone can’t tell the editor which calculation makes sense.

A **semantic model** records those business decisions. It tells the application what a row represents, which fields can group rows, and how to calculate each metric.

The **grain** is one row per accepted transfer. The **dimension** is the originating branch. Our **metrics** are the number of accepted transfers and the average time to credit for completed transfers. The word “originating” matters. Grouping by the receiving branch could assign the same transfer to a different branch.

### Configure a model

Sit down with the payments operations lead and record the decisions you made when you calculated the average by hand.

1. Choose the approved `transfers` dataset. Verify that `txn_id` is unique and a new status message updates the existing transfer. Check that `PENDING` rows have a null duration and `CREDITED` rows have a measured duration.
2. In the model editor, map `origin_branch` to the dimension `branch` and label it “Originating branch”. Map `credit_min` to the metric input `duration` and set its unit to minutes.
3. In the metric editor, set `transfer_count` to count rows. Create `avg_credit_min` as the average of `duration`, ignoring nulls. Initially allow grouping only by originating branch. Preview the four rows. The owner checks for three transfers and 20 minutes at branch A before approving this version.

If you’ve used Django Admin, think of these screens as related forms. On save, the backend turns the metric form into a formula it can validate.

```json
{"op":"avg","field":"duration","nulls":"ignore"}
```

This small object is an abstract syntax tree (AST) with one operation. `op` gives the calculation. `field` tells the backend which input needs type and permission checks. Notice that `status` never appears in the formula. A simple average works because the dataset guarantees that only credited transfers have a duration. If a source sends zero for pending transfers, correct the mapping or reject that batch before publication.

### Trace a metric to a column

In the chapter 12 lab, open `semantic_model.sql` and start at `INSERT INTO model_metric`. Find the metric first, then the physical column. Here `@3` means version 3.

```text
outbound_transfers@3
  model_input     → transfers@4
  model_metric    → avg_credit_min@2
    metric_version  → avg(duration)
    model_field     → duration → transfers@4.f03
    dataset_field   → f03 → credit_min
```

Why go through both `duration` and `f03` if the database ultimately reads `credit_min`?

Suppose the source system renames the column to `credit_seconds`. A label change alone would be easy to rebind in a new schema version. Here the unit also changed. A direct rebind would display 120 seconds as 120 minutes. Check the unit before publication. An approved conversion should produce 2 minutes. The small M1 compiler in the lab cannot convert units. Normalize them during an approved preparation step or block publication.

That’s why `dataset_field` describes what the source supplies in a particular schema version. The `model_field` binding gives it a role in the model. Pinning those versions lets you trace which change affected a dashboard.

### Configuration ownership

The proposed roles can overlap. Check each capability independently.

| Role | Work in the UI |
| --- | --- |
| Platform administrator | Register applications and connections. Configure tenant, environment, secret references, quotas, and support contacts |
| Data owner | Select approved tables, services, or files. Confirm classification, recipients, scope, expiry, and sharing mode |
| Model author | Bind fields in the Model Editor. Select dimensions, keys, grain, relationships, and calculation rules |
| Metric owner | Define time rules, units, null handling, aggregation, and valid dimensions. Verify reference results and certify versions |
| Dashboard author | Place approved fields, configure charts and interactions, preview, and publish |
| Viewer | Filter, drill, save private views, or request exports within current grants |

Connectors discover field types. Owners confirm business meaning. Register and classify new columns before exposure. Show the sample scope and permitted statistics for nulls, duplicate keys, unmatched keys, and row growth after joins. Give temporary data an expiry policy.

A model moves through draft, validation, preview, and review. Before publication, validate references, types, expression cycles, access, grain, allowed dimension combinations, and reference results. Pin definitions and store approval state separately from the active publication pointer. Check lineage before changing a formula. Publish a new version, review dependent dashboard migrations, and retain compatible older versions through the support window.

### Table relationships

Follow two paths in the diagram. Resolving `branch` takes a model field and a dataset field. For `avg_credit_min`, first read the metric definition to discover the input field `duration`.

```mermaid
erDiagram
    DATA_SOURCE ||--o{ DATASET : supplies
    DATASET ||--|{ DATASET_VERSION : versions
    DATASET_VERSION ||--|{ DATASET_FIELD : defines
    SEMANTIC_MODEL ||--|{ MODEL_INPUT : uses
    DATASET_VERSION ||--o{ MODEL_INPUT : binds
    MODEL_INPUT ||--o{ MODEL_FIELD : exposes
    DATASET_FIELD ||--o{ MODEL_FIELD : maps
    SEMANTIC_MODEL ||--o{ MODEL_METRIC : includes
    METRIC_VERSION ||--o{ MODEL_METRIC : references
```

### Persistence rules

Include `tenant_id` and `project_id` in project-scoped keys, references, and lookups. Index foreign keys used for reverse lookups. Store ownership, relationships, and versions in relational tables. JSONB fits expressions, formats, layouts, and QuerySpec. Validate references inside JSON at publication.

| Table or record | Key information |
| --- | --- |
| `data_source`, `dataset` | Connector, approved route, secret reference, owner, classification, and logical dataset ID |
| `dataset_version`, `dataset_field` | Dataset ID, schema version, binding, stable field ID, physical column, type, classification, and valid aggregates |
| `dataset_file_version` | External object version, checksum, manifest, data time, and retention. A refresh can change only the snapshot |
| `semantic_model`, `model_input` | Model ID and version, grain key, calendar, approval state, input role, and exact schema version. Start M1 with one primary input |
| `model_field` | Logical ID, aliases, label, role, and physical field reference. Composite keys prevent binding to a field in the wrong version |
| `metric_version`, `model_metric` | Metric version, owner, expression, base grain, time rule, unit, applicable dimensions, and certification. The link pins the exact version |
| `preparation_flow`, `flow_input` | Versioned steps, input dependencies, checkpoints, and output lineage. Execute in dependency order and reject cycles |
| Content, access, and runtime records | Memberships, applications, grants with expiry, dashboard revisions, personal overlays, report items, job inputs, attempts, audit events, and expiring result references |

**Version axes change independently.** A dashboard revision determines what to display. Model and metric versions determine the calculation. The schema version binds columns. The snapshot identifies the input data. Reproducing historical values also requires filters, time zone, calendar, and scope evidence. Recheck current access whenever someone reads a result.

<a id="planner"></a>

## 3. From dragging a field to executing SQL

Drag Originating branch to the horizontal axis and Average time to credit to the vertical axis. Put Accepted transfers in the tooltip. The model endpoint has already given Web the labels and stable IDs. It can submit this query description, called QuerySpec.

```json
{
  "model": "outbound_transfers",
  "version": 3,
  "dimensions": ["branch"],
  "metrics": ["transfer_count", "avg_credit_min"]
}
```

### Step through the Python

Imagine a breakpoint just after the API reads the metadata. The variable `model` holds a dictionary. You can try these lines after the assignment to `model` in the chapter 12 script.

```python
metric = model["metrics"]["avg_credit_min"]
expr = metric["expr"]
field = model["fields"][expr["field"]]

print(expr["op"])     # avg
print(field["type"])  # integer
print(field["column"])  # credit_min
```

Those lookups explain the resolver. We still need to check whether the viewer can use the column and whether grouping by originating branch could count a transfer twice.

In the lab, `plan()` checks the scope and declared grain of a single input. A viewer with access to branch A alone gets the following logical plan. It uses logical names, so we can still choose the execution engine.

```text
Scan transfers@4
  → Restrict branch to ['A']
  → Group by branch
  → Compute count_rows(), avg(duration)
  → Return branch, transfer_count, avg_credit_min
```

Now `postgres_sql()` substitutes the trusted column names and translates `avg` to `AVG`. It binds the allowed branches separately to `$1`. Letting a client supply arbitrary table names or SQL would bypass the field checks we just made.

```sql
SELECT origin_branch AS branch, COUNT(*) AS transfer_count, AVG(credit_min) AS avg_credit_min
FROM transfer_rows
WHERE origin_branch = ANY($1::text[])
GROUP BY origin_branch
ORDER BY origin_branch;
```

The database returns `A | 3 | 20`. Notice `AS avg_credit_min`. It gives the calculated column the ID the editor already knows. The chart can read `row["avg_credit_min"]` to set the bar height without knowing the source name `credit_min`.

### Production request flow

The lab uses PostgreSQL to simulate both the catalog and the data source. In production a query may run on an enterprise service, Trino, or a file worker. Separating the calculation from the execution route lets us test each route against the same reference answer.

```mermaid
flowchart LR
    Q[QuerySpec] --> R[Resolver]
    M[Model registry] --> R
    R --> G[Scope and grain checks]
    P[OPA decision] --> G
    G --> L[Logical plan]
    L --> B[Route and budget]
    B --> A[Adapter]
    A --> O[QueryResult]
```

This Python pseudocode follows a synchronous request in Fastify. The resolver reads permitted metadata. The policy service returns mandatory constraints, the planner applies them to the calculation, and the coordinator chooses an execution route.

```python
async def preview(identity, spec):
    model = await catalog.resolve(identity, spec.model, spec.version)
    scope = await policy.require_query(identity, model, spec)
    logical = planner.build(model, spec, scope)
    route = engine.choose_route(logical, model.source)
    return await coordinator.run(identity, logical, route)
```

You can test `planner.build` by passing in complete inputs and comparing plans. Test `coordinator.run` with real dependencies because it handles the cache, connectors, timeouts, and retries. If a source cannot enforce required restrictions, choose another approved route within budget or reject the request.

When debugging, put three breakpoints on a query.

| Breakpoint | Inspect | Typical symptom |
| --- | --- | --- |
| Resolver output | Exact versions, field IDs, operators, input types, and bindings | A field disappears after a rename, or seconds display as minutes |
| Planner output | Group keys, allowed dimensions, grain, scope predicates, order, and limits | Duplicate counts or authorization applied after aggregation |
| Adapter output | Trusted identifiers, parameters, dialect, data time, precision, and budget | A new source changes results, times out, or loses precision |

The initial M1 set can cover row count, non-null count, sum, average, minimum, and maximum. The lab implements row count and average with nulls ignored. Return specific errors for unknown fields, duplicate metrics, invalid operators, or insufficient budget.

### API reference

FRAME and approved external clients can use HTTP directly. Canvas Web, the SDK, and iframe reuse the service contracts. People can sign in directly. Host integration requires registration. These proposed v1 paths illustrate the flow. Define paths, scopes, pagination, errors, throttling, idempotency, and compatibility in OpenAPI before freezing the contract.

| Action | Example endpoint | Server behavior |
| --- | --- | --- |
| Identify caller | `GET /v1/me` | Return the verified application, effective user or service identity, and scopes |
| Discover | `GET /v1/datasets?cursor=…`, `GET /v1/datasets/{id}/schema` | Filter visible records before counting, paging, or returning fields |
| Read model | `GET /v1/semantic-models/{id}/versions/{version}/schema` | Return permitted dimensions, metrics, units, and combinations |
| Preview | `POST /v1/queries` | Validate QuerySpec, resolve the model, and check access and budget |
| Create and reopen | `POST /v1/dashboards`, `GET /v1/dashboards/{id}` | Save the definition and return an ID and ETag. Check content access on reopen |
| Change | `PATCH /v1/dashboards/{id}`, `DELETE /v1/dashboards/{id}` | Check ownership, dependencies, and version. Use `If-Match` for edits to detect concurrent changes |
| Render | `POST /v1/dashboards/{id}/render` | Load the permitted revision, apply filters, and return bounded results or 202 with a job ID |
| Track | `GET /v1/jobs/{id}`, `GET /v1/jobs/{id}/results`, `POST /v1/jobs/{id}/cancel` | Reauthorize each action. Return status, a valid result, or cancellation progress |

The editor saves dimensions, metrics, filters, and ordering in QuerySpec. The presentation definition stores axes, colors, legends, layout, and widget IDs. Several charts can use the same result. Stable series keys preserve colors after sorting. Large tables use server pagination and render visible rows.

Clients also need column types, units, counts, truncation, data time, versions, warnings, and a trace ID. Send precise amounts as fixed-scale strings and read them with Python’s `Decimal`. Distinguish an empty result, a zero, a timeout, and a stale snapshot in the UI.

<a id="math"></a>

## 4. A successful query with the wrong average

### Three status messages for one transfer

Payments operations wants to include only transfers with at least one status message from the payment channel. Transfer 1 has three messages, received, processing and credited. Each other transfer has one. Join the message history to the transfer table in the Python session from chapter 1.

```python
db.executescript("""
CREATE TABLE status_messages (txn_id INTEGER, message_type TEXT);
INSERT INTO status_messages VALUES
    (1, 'RECEIVED'), (1, 'PROCESSING'), (1, 'CREDITED'),
    (2, 'CREDITED'), (3, 'RECEIVED'), (4, 'CREDITED');
""")

print(db.execute("""
    SELECT COUNT(*), COUNT(DISTINCT t.txn_id), AVG(t.credit_min)
    FROM transfer_rows t
    JOIN status_messages m ON m.txn_id = t.txn_id
    WHERE t.origin_branch = ?
""", ("A",)).fetchone())
```

```text
(5, 3, 15.0)
```

Branch A accepted only three transfers. Where did the five rows come from? Take out `COUNT` and `AVG` and look at what the join feeds them.

```text
txn_id   credit_min   message_type
1        10           RECEIVED
1        10           PROCESSING
1        10           CREDITED
2        30           CREDITED
3        NULL         RECEIVED
```

Look at the first column. The bank sent transfer 1 once, yet its 10 minutes enter the average three times. That gives (10 + 10 + 10 + 30) ÷ 4 = 15. `COUNT(DISTINCT t.txn_id)` restores the count to three. The average is still wrong.

Read the request again. We only need to know whether a matching message exists. `EXISTS` checks that condition while keeping one row per transfer in the outer query.

```python
print(db.execute("""
    SELECT COUNT(*), AVG(t.credit_min)
    FROM transfer_rows t
    WHERE t.origin_branch = ?
      AND EXISTS (
          SELECT 1 FROM status_messages m WHERE m.txn_id = t.txn_id
      )
""", ("A",)).fetchone())
```

```text
(3, 20.0)
```

If the analyst also wants the number of messages per transfer, group the messages by `txn_id` first. Join one summary row per transfer back to the transfer table. To keep transfers without messages, use a `LEFT JOIN` and fill a missing message count with zero. Here zero really means no messages. A pending transfer’s final duration is still unknown.

That’s why the model records a one-to-many relationship. It warns the planner that following the relationship changes what a row means. Start M1 with single-input queries. Use this fixture to test future joins and reject ambiguous relationships with a useful error.

### Combining results from two workers

Suppose each worker handles one branch. Branch A averages 20 minutes and branch B averages 90. Averaging those two values gives 55 minutes. That gives B’s one credited transfer half the weight even though A has two credited transfers.

To merge the results correctly, each worker needs to send a little more information.

```python
parts = db.execute("""
    SELECT SUM(credit_min), COUNT(credit_min)
    FROM transfer_rows GROUP BY origin_branch
""").fetchall()
total = sum(minutes or 0 for minutes, _ in parts)
count = sum(n for _, n in parts)
print(round(total / count, 2) if count else None)  # 43.33
```

A returns 40 minutes across two credited transfers. B returns 90 minutes for one. The combined average is 130 ÷ 3 ≈ 43.33 minutes. Notice `COUNT(credit_min)`. Using `COUNT(*)` would put the pending transfer back into the denominator. Pivot grand totals follow the same rule. Ordinarily Trino or DuckDB performs the aggregation. Canvas supplies the expression and verifies the result.

For the share credited, combine the credited and accepted counts separately. For unique senders, deduplicate customer IDs across authorized branches. For amounts, keep HKD 100 and USD 100 separate or convert them with an approved rate and valuation time. For balances, specify the observation time. Adding Monday’s balance to Tuesday’s won’t give you Tuesday’s closing balance.

### The denominator for a branch’s share

A manager with access to both branches selects A. They want A’s share of all accepted transfers they may see, which is 3 ÷ 4 = 75%. Filter B out before computing the total and the result becomes 3 ÷ 3 = 100%.

The difference is when you compute the denominator. A **level-of-detail calculation (LOD)** lets a metric define its own grouping. A chart can show one bar per branch while computing a denominator once across the branches the viewer may see.

```mermaid
flowchart LR
    S["Access to branches A and B"] --> F["Select branch A"]
    F --> N["Numerator: 3 transfers at A"]
    S --> D["Denominator: 4 transfers across A and B"]
    N --> R["3 ÷ 4 = 75%"]
    D --> R
```

Under the proposed `FIXED` rule, apply mandatory access and context filters first, compute at the fixed grain, then apply ordinary filters. `INCLUDE` adds a finer key before rolling up. `EXCLUDE` drops a grouping key after ordinary filters. For someone with access only to A, the input has three rows and the denominator is 3.

Order also matters for ranking. Page first and you rank only the 20 rows on that page. For a global rank, define the authorized population, partitions, ordering, and ties before pagination.

### Editing and interactions

Bind cross-page filters to stable field IDs and store widget opt-outs. A typed parameter may only move a reference line. Attach a selection revision to requests and discard late responses. Within each permitted domain, distinguish selected, related, and excluded values. Load hierarchy branches on demand and reauthorize detail access. Maintain independent comparison contexts. Version fiscal years, week boundaries, time zones, and late-data rules.

M1 probes these semantics with fixtures. M2 expands expressions, pivots, and associative interactions. Push supported computations to the engine. Introduce a dedicated computation process only for measured gaps with a defined resource budget.

<a id="policy"></a>

## 5. Two viewers, one dashboard

Bob, a regional manager, can see branches A and B. Alice works in payments at branch A and has access only to A. Bob opens the transfer dashboard and the API caches the result in Redis. Five seconds later Alice opens the same link. Imagine using this cache key.

```python
cache_key = f"dashboard:{dashboard_id}"
```

Both requests get the same key. Alice would receive B’s data. Even hiding B’s row in the browser would leave the 75% figure, which reveals information about a total she cannot access.

Break the flow into three steps. First, DSP is the enterprise identity system. It helps the API verify who is using which application. A scheduled service using its own credentials gets only the rights explicitly granted to that service.

```mermaid
flowchart LR
    Client --> API -->|Verify identity| DSP
```

Next, the API sends the verified identity, resource, and action to Open Policy Agent (OPA). Think of it as a service that evaluates rules. It decides whether Alice can query and which branches and fields she can use. The API or worker enforces that decision.

```mermaid
flowchart LR
    Client --> API -->|Verify identity| DSP
    API -->|Check dataset access| OPA
    OPA -->|Branch A only| API
```

Only now can the service look up a cached result. Alice’s query covers A alone. The UI should distinguish these outcomes.

| Scenario | Server action | What the viewer sees |
| --- | --- | --- |
| Alice selects no branch | Restrict rows to branch A | 3 accepted transfers, 20 minutes on average |
| She supplies B as a filter | Intersect A and B on an otherwise permitted query | Empty result, previous values cleared |
| She loses the dataset grant | Stop and return 403 | The title may remain visible but data access is restricted |
| OPA times out | Withhold data and return 503 | Authorization service unavailable, retry later |

### Access checks in the implementation

1. Register the owner, tenant, environment, trusted origins, sources, operations, quotas, retention, and support route. Istio handles ingress, request size, and throttling. The API verifies the DSP session and user delegation. Service calls use explicit service grants. Ignore unverified caller identity headers.
2. Check workspace membership, content, dataset, row, column, detail, export, and administrative rights separately. Delegated calls must satisfy both application scope and user rights. Owners can restrict data access to a specific dashboard. Bind short host sessions to the app, viewer, origin, and content. Recheck renewal, logout, and role changes.
3. Review Rego rules in Git and load grants from PostgreSQL. API and Worker call the internal OPA service through Core. Return 403 for explicit denial. Withhold data and return 503 on timeout or an unusable decision. Enforce constraints on hidden fields, filter values, tooltips, downloads, and model inputs.
4. Intersect optional filters with mandatory constraints. An A-only viewer selecting B gets an empty result for an otherwise permitted query. Revoking the dataset grant denies access. Check job ownership, application, and current rights separately for status, cancellation, and downloads.

### Caching and audit

Reauthorize before using Redis or merging in-flight requests. Cover tenant, project, app, principal or proven equivalent scope, policy and grant versions, model and metric versions, binding, snapshot, normalized plan, parameters, selection revision, calendar, and time zone in the key. Isolate principals until equivalence is proven. Set an expiry. Invalidate stale scopes or advance the cache generation on revocation, source changes, and refresh. Consider cancelling a shared source query only after its last consumer leaves.

Audit records identify who acted, when, through which application, and on which resource. Record the decision, policy version, request and job IDs, versions, duration, and outcome. Minimize sensitive details and restrict log access. Lineage records dependencies from source columns to metrics, dashboards, reports, and external clients. Follow these links before changing definitions.

<a id="files"></a>

## 6. A large file in an 8 GiB pod

A user uploads a 100 GB CSV. Your pod has an 8 GiB memory limit. Can it finish the job?

Start with how much the operation has to remember. Suppose we only need transfer counts for two branches. This Python function takes an iterator that yields one authorized row at a time.

```python
from collections import Counter

def count_transfers(rows):
    totals = Counter()
    for row in rows:
        totals[row["branch"]] += 1
    return totals
```

After a hundred million rows, the counter still has two keys. Replace `branch` with a unique `txn_id` and the same loop may have a hundred million keys. The file size stayed the same. Memory use changed dramatically.

Look at both input size and the state the calculation retains. Sorts, joins, distinct counts, and windows may require large intermediates. DuckDB can spill some of that state to temporary disk, which also needs a budget. The 100 GB case needs a trial.

### Choose where to run the query

When enterprise data already lives in Hive, push filtering and grouping to an approved enterprise service or Trino. Three hundred million rows at 500 bytes each are about 150 GB of input. With just 20 branches, the API may receive only 20 grouped rows. Inspect the plan to see how many bytes the source actually read.

For files in S3, the worker can run DuckDB in its own process. Think of using `import duckdb` inside a Python task. The worker claims an object reference, reads the file, runs the query, and returns a bounded result.

| Source | Execution route and boundaries |
| --- | --- |
| FRAME applications | Use approved FRAME data services. Register producer, predicates, paging, timeouts, authentication, and data time. Validate allow and deny behavior for each named GRADE and CIBDP Hive path or record approved exclusions |
| Approved direct access | Trino reads enterprise-managed catalogs and tables. The enterprise owns the catalog, metastore, and storage. The coordinator enforces source quotas. Confirm individual PostgreSQL and S3 table routes |
| Files | Upload to approved object storage. Register immutable version, format, checksum, owner, and retention. A separate Node.js Worker runs DuckDB through `@duckdb/node-api`. Parse Excel with approved sheet, header, and type settings first |

Live queries read the source. Caches reuse results briefly. Extracts retain data. Approve the purpose, location, owner, lineage, and retention of persistent copies. PostgreSQL stores metadata and references. The browser transfers parts through an authorized upload route. The API records progress and completion. Jobs carry file references.

### From CSV to Parquet

Imagine 150 GB spread evenly across five years. Directories by year and month can narrow a one-month query to 150 ÷ 60 = 2.5 GB of candidate data. That’s **partition pruning**. Inside each Parquet file the reader can skip chunks for the 98 columns it doesn’t need. That’s **column pruning**. Actual reads depend on compression, layout, and whether the engine recognizes the predicate.

If the reader produces 500 MB per second and the writer drains 100 MB per second, unchecked buffering could add about 8 GB in 20 seconds. Think of Python’s `Queue(maxsize=4)`. Once four slots fill, the producer waits for a free slot. That’s backpressure. Bound the bytes in each batch as well. This in-process buffer serves a different purpose from the durable job queue in the next chapter.

### File processing order

1. Reauthorize before opening the pinned object. Validate encoding, quoting, nulls, types, and rejected records. Initially assign one complete CSV to one pod. Quoted records can span arbitrary byte boundaries. If the producer supplies complete shards, claim and stage each independently and verify a combined manifest.
2. Read files in place when possible. For recurring scans with extraction approval, partition Parquet by a frequently filtered date key. Partition pruning skips folders. Projection reads the needed column chunks. Avoid one directory per high-cardinality ID. Push filters, projections, and aggregation down where supported. Inspect the plan and actual scans.
3. Apply backpressure across reading, parsing, and writing. Bound in-flight batches and wait when buffers fill. Sorts, high-cardinality groups, joins, distinct counts, and windows can retain large state. Limit threads, memory, scratch disk, runtime, result rows, and bytes. Reserve memory for other process allocations.
4. Give each attempt a private staging path. Verify checksums, counts, rejects, control totals, and schema. Pin incremental windows, deduplicate by business key and version, and reconcile late changes. Verify the active attempt and switch manifest and watermark in one transaction. On failure, preserve the last complete state, label stale data per policy, and clean up orphaned files.

<a id="jobs"></a>

## 7. The job that outlives its worker

At 09:00 a user submits a file conversion. The API process restarts just after returning 202. If that job lived only in process memory, Kubernetes could start a perfectly healthy replacement pod with no knowledge of the request.

Before returning 202, the API has to put the job somewhere durable.

```mermaid
flowchart LR
    API -->|Commit job| PG[(PostgreSQL)]
    PG -->|Committed| API
```

Suppose saving the job succeeds but enqueueing fails. The user sees a job nobody will ever claim. Ideally both writes share a transaction. Otherwise save a pending message alongside the job in that transaction. This table is the outbox. A relay sends the pending message. A stable job key lets consumers recognize the same job if the relay sends it twice.

```mermaid
flowchart LR
    API -->|Commit job| PG[(PostgreSQL)]
    PG -->|Committed| API
    Worker -->|Claim job| PG
    PG -->|Job ID and lease| Worker
```

### One job, two attempts

At 09:01 pod A claims job 42. The database records attempt 1. Pod A renews its lease periodically to show that it still owns the job.

At 09:05 pod A loses its database connection. It may have exited, or it may still be writing files. Once the lease expires, pod B takes job 42 as attempt 2. It checks current permissions and starts again from the pinned input.

At 09:08 pod A reconnects and finishes first. Can it publish? Look at the example update below. Each attempt writes to a private directory. One database record controls which output manifest readers see.

```sql
UPDATE jobs
SET status = 'SUCCEEDED', result_ref = $1
WHERE tenant_id = $2 AND project_id = $3 AND job_id = $4
  AND active_attempt_id = $5 AND status = 'RUNNING'
  AND lease_expires_at > clock_timestamp()
RETURNING job_id;
```

A submits 1. The database holds 2. The update returns zero rows and A’s files await cleanup. B must still pass data checks, authorization, and the conditional update. The user keeps polling job 42.

Two different retries are involved. If the client missed the 202, the idempotency key finds job 42 again. If a worker disconnects, the attempt ID controls publication. Email delivery needs a further check because a process can die after sending and before recording the receipt.

### Job API and queues

Persist jobs and active attempts in PostgreSQL. The proposed queue library is pg-boss. Workers claim work when they have capacity. Kubernetes schedules pods. The queue coordinates job ownership. Separate imports from queries so interactive reads can proceed during import bursts. Later queues can include `data-refresh`, `report-render`, and `ai-task`.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant P as PostgreSQL
    participant W as Worker
    participant S as Object storage
    C->>A: Submit with idempotency key
    A->>P: Commit job and queue entry or outbox
    P-->>A: Committed
    A-->>C: 202 + job ID
    W->>P: Claim job and lease
    W->>W: Reauthorize and check budget
    W->>S: Read pinned input and stage output
    W->>P: Publish only if attempt still owns lease
    C->>A: Request result
    A->>A: Recheck access and expiry
    A-->>C: Result or status
```

| Scenario | Implementation rule |
| --- | --- |
| Submission | Store tenant, app, principal reference, type, input versions, request digest, and trace ID. Verify whether Prisma and pg-boss can share a transaction. Otherwise write job and outbox together. A relay enqueues with a stable deduplication key. Return 202 only after commit |
| Duplicate request | Scope the unique key by tenant, app, effective principal, and idempotency key. Match the request digest. Return the existing job on a match or a conflict on a mismatch |
| Concurrent claims | Claim and update state in a short transaction. `FOR UPDATE SKIP LOCKED` illustrates the semantics. Release row locks after commit and renew the execution lease while working |
| Lost pod | Requeue after lease expiry within retry limits. Keep the job ID and assign a fresh attempt ID. Only the current attempt with a valid lease can publish. Discard late output if the update affects zero rows |
| Cancellation and expiry | Distinguish requested, confirmed, unsupported, and already completed. Propagate cancellation to the engine and resolve completion races. Authorized callers can receive 410 for expired output. Record exhausted attempts and operator recovery steps |
| External side effects | Deduplicate by occurrence, recipient, and channel. Reconcile receipts. Check delivery state and current access before retrying. Job retries alone cannot guarantee a single email delivery |

<a id="ops"></a>

## 8. Choosing which Deployment to scale

Your dashboard shows 100 waiting file jobs and 15% CPU utilization. Check the age of the oldest job and what the workers are waiting for. They may all be waiting on S3. If the source allows three concurrent reads, you’ll still have three active reads after scaling to 20 pods.

Now suppose ten independent files arrive, the source has capacity, and you have only two execution slots. Scaling can help. One slot is enough capacity to process one heavy task at a time. The concurrency setting determines how many slots a pod provides.

### Three images, four application Deployments

The API checks permissions, loads definitions, and submits jobs. File conversion also consumes CPU, memory, and scratch disk. Separate Deployments let people keep saving drafts when a conversion exhausts its own memory.

Imports and interactive queries use the same worker image. Set `WORKER_QUEUES=file-import,file-profile` on one Deployment and `WORKER_QUEUES=file-query` on the other. You can then reserve capacity for each workload.

```mermaid
flowchart TD
    Host[Host or API client] --> I[Istio]
    Browser --> I
    I --> Web[Web]
    I --> API
    API --> DSP
    API --> OPA
    API --> Redis
    API --> PG[(PostgreSQL and queue)]
    API --> Source[FRAME service or approved Trino]
    Import[File import pods] --> PG
    Query[File query pods] --> PG
    Import --> OPA
    Query --> OPA
    Import --> S3[Object storage]
    Query --> S3
```

| Deployment | Trial replicas | Primary signals |
| --- | ---: | --- |
| `canvas-web` | 2 | Request volume, errors, initial load time |
| `canvas-api` | 2 | In-flight requests, P95, CPU, database pool saturation |
| `canvas-file-import` | 1 | Oldest wait for `file-import,file-profile`, disk use, write rate |
| `canvas-file-query` | 2 | Interactive wait for `file-query`, active jobs, memory, read throughput |
| OPA service | 2 | Decision latency, policy version, readiness, and denials. Manage its image or policy bundle separately |

### Scaling

Start with three file pods and one heavy task per pod. Trial limits could use 4 cores, 8 GiB memory, and 30 GiB temporary storage. Give DuckDB up to 4 threads, about 5 GB memory, and about 20 GB in `/scratch/duckdb`. Check actual units and reserve headroom against peak process usage.

Evaluate KEDA with HPA for production. Set separate bounds per pool. A range of 2 to 20 replicas illustrates one possible pool. Consider queue age, ready and active work, free slots, tenant budgets, and upstream capacity. When the source throttles reads, queue work or reject it with retry guidance. Stop claiming work during drain. On SIGTERM finish within the grace period or safely release the lease.

```text
admit_now = min(ready_independent_jobs, free_local_slots, free_tenant_slots, free_source_slots)
target_slots = ceil(arrivals_per_hour * hours_per_job / target_utilization)
ceil(10 * 0.5 / 0.70) = 8
```

Ten arrivals per hour at half an hour each require five continuously busy slots. At 70% utilization, estimate eight slots. If the source allows three reads, extra pods still wait. Measure separate file classes and repeat under shared I/O. Trino has its own resource groups and cluster capacity policy.

### Troubleshooting and recovery

Break down ingress, authorization, queue wait, execution, reads, rendering, and delivery by application, workload, and source. P95 is the duration at or below which 95% of observations fall. Track 202 latency, queue age, completion time, bytes scanned, cold and warm cache behavior, outbox lag, pool usage, retries, and expiry cleanup. Correlate redacted logs by trace ID.

For backlog growth, check independent ready work, oldest wait, memory, temporary storage, and source quotas. For slow control calls, check shared pools and ingress limits. Rehearse API, OPA, and worker loss, database restore, cache rebuild, outstanding job reconciliation, and credential rotation. Service owners define recovery time (RTO), acceptable data loss window (RPO), and revocation deadlines.

<a id="repo"></a>

## 9. Follow a change through the monorepo

Suppose the payments lead wants the chart to say “Average minutes from acceptance to credit”. With the model from chapter 2, the author edits the label and publishes the reviewed configuration. The chart still reads `avg_credit_min`.

Now the analyst wants the 95th percentile of time to credit across credited transfers. Our little compiler only knows averages and counts. This change needs code. Follow a request to see where that code belongs.

| Change | Where to look | What to check |
| --- | --- | --- |
| Pick a new metric from the catalog | `apps/web` | The existing field picker can display another catalog entry. A new formula control may need UI work |
| Submit a new formula operation | `packages/contracts` | Update types and validation if the public formula schema gains an operation. Queries that select a metric by ID can keep the same shape |
| Define the percentile | `packages/core` | Specify continuous interpolation or a discrete value, null handling, and grouping. Check that each route can compute the same definition |
| Accept the request | `apps/api` | Reuse field checks and model resolution. Explain unsupported combinations |
| Execute against a file | `apps/worker` | Compare DuckDB with a reference answer and check resource limits. Change worker code only if execution changes |

That’s how five npm projects produce three application images. Web, API, and Worker each start a process. Applications install Contracts and Core as dependencies. A type definition needs no pod of its own.

### Layout and dependencies

Each of the five projects installs, tests, and builds independently. The root Jenkins configuration coordinates them. The root needs no shared npm install, workspace links, or task runner. Commit a lockfile per project. Use the corporate Node.js, npm, and registry configuration.

```text
canvas/
├── .cicd/jenkins_config.yml
├── apps/
│   ├── web/                  Next.js + React
│   ├── api/                  Fastify
│   └── worker/               Node.js + DuckDB
├── packages/
│   ├── contracts/            TypeScript + Zod
│   └── core/                 TypeScript + Prisma
├── infra/
│   ├── k8s/
│   ├── istio/
│   ├── opa/
│   ├── monitoring/
│   └── local/
├── examples/{frame-host,external-host,python-client,agent-client}/
├── tests/{contract,integration,e2e,analytics,performance,security}/
├── tools/{fixtures,generators,benchmarks}/
└── docs/
```

Each project owns `.cicd/jenkins_config.yml`, `package.json`, `package-lock.json`, `tsconfig.json`, and `src/`. Each application owns its Dockerfile. Add examples, tests, and tools as needed. The tree shows the planned layout. Braces group sibling directories.

| Project | Directories and responsibilities | Output |
| --- | --- | --- |
| `web` | `app/` handles login, workspaces, projects, and administration. `features/` covers modeling, field selection, charts, editing, and viewing. `lib/api-client/` wraps HTTP | `canvas-web` image |
| `api` | `auth/` verifies DSP and sessions. `modules/` routes identity, applications, members, sources, models, metrics, queries, uploads, dashboards, and jobs. Owns OpenAPI, validation, and responses | `canvas-api` image |
| `worker` | `consumers/` handles imports, queries, profiling, and refreshes. `duckdb/` owns the local engine and native dependencies. `runtime/` manages resources, health, shutdown, and cleanup | `canvas-worker` image |
| `contracts` | Browser-safe public types and runtime schemas for identity, datasets, models, metrics, QuerySpec, QueryResult, widgets, dashboards, jobs, and errors | Nexus package `@hsbc/canvas-contracts` |
| `core` | Shared server-side metadata access, authorization, planning, execution coordination, and infrastructure. Exposes explicit subpaths | Nexus package `@hsbc/canvas-core` |

Arrows point to imported npm packages. Web calls the API over HTTP. API and Worker communicate through job contracts.

```mermaid
flowchart TD
    Web[apps/web] --> Contracts[packages/contracts]
    API[apps/api] --> Contracts
    Worker[apps/worker] --> Contracts
    API --> Core[packages/core]
    Worker --> Core
    Core --> Contracts
```

### Inside Core

| Directory | Responsibility |
| --- | --- |
| `prisma/`, `src/database/`, `src/config/` | Schemas, migrations, connections, and environment validation. Run migrations once in a separate release step |
| `src/catalog/`, `src/dashboard/` | Sources, fields, lineage, widgets, drafts, publication, and personal views |
| `src/semantic/` | Model resolution, metric versions, expression trees, function signatures, and validation |
| `src/query/planner/` | Pure computation. Accept a resolved model, request, and access constraints. Return a typed logical plan. Callers handle external I/O |
| `src/query/engine/` | Choose a route, control concurrency, handle caching and cancellation, normalize results, and submit jobs |
| `src/query/compiler/`, `src/connectors/` | Compile trusted operations and adapt Trino and FRAME. Send file plans through the queue to DuckDB inside Worker |
| `src/authorization/`, `audit/`, `observability/` | Shared OPA decision format, audit, logging, metrics, and tracing |
| `src/cache/`, `queue/`, `storage/` | Redis, durable queue, and object storage adapters |

Import public paths such as `@hsbc/canvas-core/semantic` and `@hsbc/canvas-core/query`. Ship JS, declarations, and required Prisma assets. Check `exports`, `files`, client generation, and image platform compatibility. A relative path across projects or a compiler alias cannot install a published dependency.

<a id="ci"></a>

## 10. Follow a commit through Jenkins

You change Contracts and Core in the same commit. The Jenkins log shows that Core still uses the previous contract. Check which version it actually installed.

The company uses plain npm. Each project installs its own dependencies without pnpm or npm workspaces linking local directories. Even though both directories belong to one repository, `npm ci` in Core resolves Contracts from Nexus using Core’s own manifest and lockfile.

This explains why the arrows reverse between chapters 9 and 10. In code, Core imports Contracts. In a build, Contracts publishes first so Core can install it. Web depends only on Contracts and can start alongside Core.

### All-in-One Chain

Define the build graph in the root `.cicd/jenkins_config.yml`. The internal example uses `BasicNpmPipelineBehavior` for two libraries and `ScriptOnlyNpmPipelineBehavior` for three images. `@hsbc` is an example scope. Confirm the scope, template version, output keys, protected branches, and PR publication rules with the CI owners. Arrows point from each build output to its consumers.

```mermaid
flowchart LR
    C["Publish contracts to Nexus"] -->|contractsVersion| L["Publish core to Nexus"]
    C -->|contractsVersion| W["Build web image"]
    C -->|contractsVersion| A["Build API image"]
    C -->|contractsVersion| F["Build worker image"]
    L -->|coreVersion| A
    L -->|coreVersion| F
    W --> V["Integration checks"]
    A --> V
    F --> V
```

1. Build `contracts` from the selected Git commit. Check schemas, declarations, and package contents. Publish an immutable version. Confirm Nexus can serve it before emitting `contractsVersion`.
2. Build `core` and `web` in parallel. Inject the same exact `contractsVersion` into both. Publish Core after tests pass and emit `coreVersion`.
3. Build `api` and `worker` in parallel. Inject both versions into each. Check that Core and the applications resolve the same Contracts version.
4. Give each application its own Docker build context. Supply temporary Nexus credentials at install time. Keep authentication files out of runtime images. Run integration checks against the resulting images.
5. Record the Git SHA, both package versions, effective lockfiles, image digests, migration version, and policy version. Promote the same artifacts. Check schema and queued job compatibility before rolling back.

This API and Worker dependency fragment uses different example versions to show that each value comes from its own upstream output.

```json
{
  "dependencies": {
    "@hsbc/canvas-contracts": "1.0.125",
    "@hsbc/canvas-core": "1.0.87"
  }
}
```

### Lockfiles and tests

If the manifest pins 1.0.1 and the lockfile still pins 1.0.0, `npm ci` rejects the install. A local tarball test reproduced this with npm 11.6.1. Confirm how the corporate Jenkins transformer handles lockfiles.

- If the chain updates both files, run `npm ci` directly.
- If it only replaces `package.json`, run `npm install --package-lock-only --ignore-scripts` in an isolated build directory first. Review the lock diff, Nexus URLs, integrity, and expected dependency tree before `npm ci`. Fail on unrelated upgrades. If the template installs automatically, move synchronization into an approved preinstall stage.
- If `test.enabled: false` skips the built-in Jest step, add an explicit Vitest or Node test step. Fail the release on errors. Verify that the template propagates failures from scripts and Docker stages.

### Local development

Run these commands in each project once its scripts exist. Use the CI npm configuration and published dependencies. Build Contracts first, then Core, then start the applications.

```sh
npm ci
npm test
npm run build
```

Use `npm run dev` for application development. For quick iteration, run `npm link` in the built library and `npm link @hsbc/canvas-core` in its consumer. Check links after reinstalling. Inspect package contents with `npm pack --dry-run` and create the tarball with `npm pack`. Install it in a disposable consumer with access to its internal dependencies. Remove local paths before committing. Independent clients use only public contracts.

<a id="delivery"></a>

## 11. From one chart to a release

### Which revision a viewer sees

The payments portal displays revision 2. An author changes a bar chart to a table and autosaves draft 3. A viewer who refreshes the portal still sees the revision 2 bar chart. Publishing moves the active pointer to revision 3. The table now appears.

A second author still has an older draft. Their save carries the ETag from the last read. The API checks `If-Match` and rejects the stale write. This protects the author’s edit. The attempt ID in chapter 7 protects a worker’s result. In both cases the service checks the right to update at write time.

Roll back to revision 2 and the bars return. If transfer 3 has since been credited, the average may still be 30 minutes. Reproducing the original 20 minutes also requires access to the earlier data snapshot.

### Two recipients of the same report

Bob subscribes to a weekly report and adds Alice as a recipient. Sending Bob’s PDF to Alice would disclose branch B’s data. Hiding a row in the browser after generating the file would be too late.

The scheduler records the template, page order, filters, data versions, and recipients. Resolve each recipient’s access before generating the file. Check again before sending it. If Alice’s scope shrinks, regenerate or withhold the file. A download link can expire. Revoking it cannot retrieve an existing copy.

### A request from an agent

Alice asks the assistant which branch has the longest average time to credit across the bank. The agent can query only branch A. It can explain A’s 20 minutes and tell Alice it lacks the other branches’ data for a bank-wide ranking. In M1 a script can play the agent. Query the same metric under Alice’s and Bob’s delegated identities and compare each result with the ordinary API. This test needs no live model provider.

### Implementation and acceptance reference

- **Dashboards.** Save widget IDs, QuerySpec, layout, and visual bindings. Drafts support autosave, undo, and conflict handling. Move the published pointer only to a validated revision. Store personal filters in private overlays. Flag missing fields for repair. Check model compatibility and current rights on rollback.
- **Hosts and collaboration.** Direct API clients can render their own charts. For embedded UI, evaluate a thin JS or React SDK and iframe. Check origins, versions, logout, and renewal. Let approved hosts switch dashboards through configuration. Share rendering across Web, SDK, and reports. CLI diff, apply, and publish use the same write checks and version preconditions. Anchor comments to revisions and widgets. Compare Yjs with server-ordered edits under conflicts, concurrent deletion, and reconnection.
- **Reports and subscriptions.** Pin template, page order, content versions, filters, and data time. Render per recipient scope. Recheck at delivery and regenerate or withhold after a scope change. Links expire. Downloaded copies cannot be recalled. Verify layout and pagination for PDF, images, and PowerPoint. Distinguish raw CSV or XLSX from formatted XLSX with types, hierarchy, subtotals, and status meaning. Track alert windows and threshold transitions. Verify webhook signatures, deduplicate, retry, and restrict destinations.
- **AI.** Administrators control features, providers, outbound transfer, redaction, retention, and disablement. Agents use approved catalogs and tools. Minimize data per call and revalidate delegation on resume. The model proposes QuerySpec. Canvas computes the result. Users inspect evidence and accept drafts before saving. Check publication and export separately. Record model version, tool, decision, result reference, and reviewer action. Numerical changes require data. Causal claims require further evidence.
- **When to split.** Extract chart and dashboard runtimes for cross-client reuse in M2. M3 may add separate rendering, scheduling, SDK, and CLI projects. Evaluate an AI Worker for provider quotas and credential isolation in M4. Streaming, write-back, native mobile, external execution extensions, and story views require separate approval. Apply the same npm and chain rules to new projects.

| Phase | Evidence |
| --- | --- |
| M1 platform | A FRAME application and an independent non-FRAME client authenticate, discover, create, reopen, and render using published contracts. Test denial, revocation, recovery, and isolation. Probe join fan-out, associative selection, embedding, and agent authorization with fixtures |
| M2 self-service | Real authors reconcile shared metrics, formulas, pivots, cross-page filters, responsive layouts, and drill paths |
| M3 reporting and integration | Install the SDK in an independent host. Verify combined reports, formatted exports, recipient controls, upgrades, and collaboration |
| M4 pilot | Follow one real business project from data approval through embedding. Review approved AI, functional gaps, and reuse across businesses |
| M5 production | Obtain sign-off for security, capacity, accessibility, recovery, reproducible deployment, operational handover, and rollback drills |

### M1 implementation order

1. Define public schemas, OpenAPI, errors, and version rules. Replay exact decimals, nulls, and incompatible versions in separate processes and a Python client.
2. Add projects, consumer identity, DSP delegation, OPA, and audit. Exercise service identity, forged headers, cross-tenant IDs, role changes, and suspension.
3. Bind one approved dataset and basic metrics. Render one bar chart. Verify two scopes, consistent results for equal rights, warm-cache revocation, expired downloads, and ETag conflicts.
4. Add approved execution routes and durable jobs. Test resubmission, worker loss, late results, cancellation races, malformed files, and failed refresh. Save drafts and open dashboards during heavy work.
5. Test independent clients with published packages in isolation. Keep redacted requests, expected and actual results, versions, and trace IDs.

### Requirements and open decisions

- The M1 architecture checklist identifies 13 primary BRs. Identity and onboarding cover BR-068, 085, 116. Sources cover BR-001, 002, 003, 099. Fields and content cover BR-009, 010, 091. Administration and sharing cover BR-069, 093. Jobs cover BR-097. Also check BR-115, 117, 056, 096 for direct API access, documentation, and embedding.
- Relationships, metrics, and grain draw on BR-005, 006, 011, 032 through 037, 098, 120. Reporting covers BR-057 through 060 and 086 through 089. AI covers BR-063 through 067. Consult the source for all conditions and approval gates.
- NFR-001 through 008 cover correctness, latency, capacity, isolation, freshness, and recovery. NFR-009 through 018 cover access, security, accessibility, devices, AI, and extensions. NFR-019 through 032 cover observability, data handling, delivery, compatibility, workloads, and ingress.
- Evaluate the proposed 5 to 10 second query benchmark. Define formats, row widths, skew, selectivity, concurrency, cache state, hardware, and thresholds for files of at least 10 GB and datasets with hundreds of millions of rows. The 50 GB and 100 GB cases are further trials. Measure initial load, queries, interaction, queueing, completion, and report availability separately. Test reuse with two materially different models.
- Confirm the pilot host, business owner, reference SQL, two grants, traffic, enterprise routes, DSP delegation, queue transaction, CI template behavior, and production targets. Run `node tools/canvas-board.mjs next` and `node tools/canvas-board.mjs show CAN-001` at the repository root for current status.

### Project references

[Requirements and acceptance](../requirements/frame-canvas-technical-and-business-requirements.md) · [Product scope](product-definition.md) · [Decisions](decisions.md) · [Platform architecture](presentation/canvas-m1-platform-article.html) · [Frontend architecture](presentation/canvas-m1-frontend-article.html) · [Components](m1-open-source-guide.md) · [Project entry](README.md)

<a id="lab"></a>

## 12. PostgreSQL and Python lab

Save the next two blocks as `semantic_model.sql` and `semantic_planner.py` in one directory. Use Python 3, `psql`, and a test database with temporary table privileges. Set `PGHOST`, `PGPORT`, `PGUSER`, and `PGDATABASE`, then run `python3 semantic_planner.py`. Two sessions simulate the metadata catalog and external data source. Temporary tables disappear on disconnect. Run `psql -X -v ON_ERROR_STOP=1 -f semantic_model.sql` separately to inspect the resolved model.

Start at `if __name__ == "__main__"` near the bottom. Follow four variables back up the file. PostgreSQL resolves the `model` dictionary. The editor supplies IDs in `request`. The simulated authorization service supplies `decision`. The `logical` plan describes the operations before SQL translation. Compare the printed SQL with chapter 3 and trace where `duration` becomes `credit_min`.

Change one input at a time and reset it after each run. That lets you tell whether the model, the grant, or the data changed the outcome.

| Change | Expected result | Reason |
| --- | --- | --- |
| Run unchanged | Branch A, 3 transfers, 20 minutes | Transfer 3 is pending and has no final duration |
| Set `decision["branches"]` to `["A", "B"]` | An extra row for branch B with 1 transfer and 90 minutes | The query now binds a wider grant |
| Remove `duration` from `decision["fields"]` | `Metric input denied` | The input to a metric needs a usage grant |
| Change `request["version"]` to 4 | `Model version mismatch` | The dataset schema is version 4. The loaded model is still version 3 |
| Change `(3,'A','PENDING',NULL)` to `(3,'A','CREDITED',50)` | 3 transfers and 30 minutes for A | Only the transfer status and time to credit change |
| Change `(3,'A','PENDING',NULL)` to `(3,'A','PENDING',0)` | The insert violates the `CHECK` constraint | A pending transfer has no final time to credit |

The lab folds the source and dataset identity into `dataset_version`, uses readable IDs, fixes one input and one grouping dimension, and simulates OPA. It illustrates resolution, access checks, and SQL parameter binding. The production implementation also needs approval history, migrations, classification policies, and connectors. The business table exists only in the lab.

### semantic_model.sql

```sql
CREATE TEMP TABLE dataset_version (
    tenant_id text, project_id text, dataset_id text, schema_version int CHECK (schema_version > 0),
    source_ref text NOT NULL, relation_name text NOT NULL, owner_id text NOT NULL,
    PRIMARY KEY (tenant_id, project_id, dataset_id, schema_version)
);

CREATE TEMP TABLE dataset_field (
    tenant_id text, project_id text, dataset_id text, schema_version int,
    field_id text, column_name text NOT NULL, data_type text NOT NULL,
    classification text NOT NULL,
    PRIMARY KEY (tenant_id, project_id, dataset_id, schema_version, field_id),
    FOREIGN KEY (tenant_id, project_id, dataset_id, schema_version) REFERENCES dataset_version
);

CREATE TEMP TABLE semantic_model (
    tenant_id text, project_id text, model_id text, model_version int CHECK (model_version > 0),
    owner_id text NOT NULL, grain_key text NOT NULL,
    state text NOT NULL CHECK (state IN ('draft', 'approved', 'retired')),
    PRIMARY KEY (tenant_id, project_id, model_id, model_version)
);

CREATE TEMP TABLE model_input (
    tenant_id text, project_id text, model_id text, model_version int,
    dataset_id text NOT NULL, schema_version int NOT NULL,
    PRIMARY KEY (tenant_id, project_id, model_id, model_version),
    UNIQUE (tenant_id, project_id, model_id, model_version, dataset_id, schema_version),
    FOREIGN KEY (tenant_id, project_id, model_id, model_version) REFERENCES semantic_model,
    FOREIGN KEY (tenant_id, project_id, dataset_id, schema_version) REFERENCES dataset_version
);
CREATE INDEX ON model_input (tenant_id, project_id, dataset_id, schema_version);

CREATE TEMP TABLE model_field (
    tenant_id text, project_id text, model_id text, model_version int,
    logical_id text, label text NOT NULL, role text NOT NULL CHECK (role IN ('key','dimension','input')),
    dataset_id text NOT NULL, schema_version int NOT NULL, field_id text NOT NULL,
    PRIMARY KEY (tenant_id, project_id, model_id, model_version, logical_id),
    FOREIGN KEY (tenant_id, project_id, model_id, model_version, dataset_id, schema_version)
        REFERENCES model_input (tenant_id, project_id, model_id, model_version, dataset_id, schema_version),
    FOREIGN KEY (tenant_id, project_id, dataset_id, schema_version, field_id) REFERENCES dataset_field
);
CREATE INDEX ON model_field (tenant_id, project_id, dataset_id, schema_version, field_id);

CREATE TEMP TABLE metric_version (
    tenant_id text, project_id text, metric_id text, metric_version int CHECK (metric_version > 0),
    label text NOT NULL, unit text NOT NULL, base_grain text NOT NULL,
    expression_ast jsonb NOT NULL CHECK (jsonb_typeof(expression_ast) = 'object'),
    owner_id text NOT NULL, state text NOT NULL CHECK (state IN ('draft','approved','retired')),
    PRIMARY KEY (tenant_id, project_id, metric_id, metric_version)
);
CREATE TEMP TABLE model_metric (
    tenant_id text, project_id text, model_id text, model_version int,
    metric_id text, metric_version int NOT NULL, allowed_dimensions text[] NOT NULL,
    PRIMARY KEY (tenant_id, project_id, model_id, model_version, metric_id),
    FOREIGN KEY (tenant_id, project_id, model_id, model_version) REFERENCES semantic_model,
    FOREIGN KEY (tenant_id, project_id, metric_id, metric_version) REFERENCES metric_version
);
CREATE INDEX ON model_metric (tenant_id, project_id, metric_id, metric_version);

INSERT INTO dataset_version VALUES ('t1','payments','transfers',4,'demo','transfer_rows','data_owner');
INSERT INTO dataset_field VALUES
 ('t1','payments','transfers',4,'f01','txn_id','integer','internal'),
 ('t1','payments','transfers',4,'f02','origin_branch','text','internal'),
 ('t1','payments','transfers',4,'f03','credit_min','integer','internal'),
 ('t1','payments','transfers',4,'f04','status','text','internal');
INSERT INTO semantic_model VALUES ('t1','payments','outbound_transfers',3,'payments_owner','transfer_id','approved');
INSERT INTO model_input VALUES ('t1','payments','outbound_transfers',3,'transfers',4);
INSERT INTO model_field VALUES
 ('t1','payments','outbound_transfers',3,'transfer_id','Transfer ID','key','transfers',4,'f01'),
 ('t1','payments','outbound_transfers',3,'branch','Originating branch','dimension','transfers',4,'f02'),
 ('t1','payments','outbound_transfers',3,'duration','Time to credit','input','transfers',4,'f03');
INSERT INTO metric_version VALUES
 ('t1','payments','transfer_count',1,'Accepted transfers','count','transfer_id',
  '{"op":"count_rows"}','payments_owner','approved'),
 ('t1','payments','avg_credit_min',2,'Average time to credit','min','transfer_id',
  '{"op":"avg","field":"duration","nulls":"ignore"}','payments_owner','approved');
INSERT INTO model_metric VALUES
 ('t1','payments','outbound_transfers',3,'transfer_count',1,ARRAY['branch']),
 ('t1','payments','outbound_transfers',3,'avg_credit_min',2,ARRAY['branch']);

WITH chosen AS (
    SELECT * FROM semantic_model
    WHERE tenant_id='t1' AND project_id='payments' AND model_id='outbound_transfers'
      AND model_version=3 AND state='approved'
)
SELECT jsonb_build_object(
    'model', m.model_id, 'version', m.model_version, 'grain', m.grain_key,
    'source', d.source_ref, 'relation', d.relation_name,
    'fields', (
        SELECT jsonb_object_agg(f.logical_id, jsonb_build_object(
            'column', c.column_name, 'type', c.data_type, 'label', f.label, 'role', f.role))
        FROM chosen JOIN model_field f USING (tenant_id, project_id, model_id, model_version)
        JOIN dataset_field c USING (tenant_id, project_id, dataset_id, schema_version, field_id)
    ),
    'metrics', (
        SELECT jsonb_object_agg(b.metric_id, jsonb_build_object(
            'version', b.metric_version, 'label', v.label, 'unit', v.unit, 'grain', v.base_grain,
            'expr', v.expression_ast, 'allowed', b.allowed_dimensions))
        FROM chosen JOIN model_metric b USING (tenant_id, project_id, model_id, model_version)
        JOIN metric_version v USING (tenant_id, project_id, metric_id, metric_version)
        WHERE v.state='approved'
    )
)
FROM chosen m JOIN model_input i USING (tenant_id, project_id, model_id, model_version)
JOIN dataset_version d USING (tenant_id, project_id, dataset_id, schema_version);
```

### semantic_planner.py

```python
import json
import os
from pathlib import Path
import re
import subprocess


def psql(sql, *variables):
    command = ["psql", "-XqAt", "-d", os.getenv("PGDATABASE", "postgres"),
               "-v", "ON_ERROR_STOP=1", *variables]
    return subprocess.run(command, input=sql, text=True, capture_output=False,
                          stdout=subprocess.PIPE, check=True).stdout.strip()


def identifier(name):
    if not re.fullmatch(r"[a-z_][a-z0-9_]{0,62}", name):
        raise ValueError("Invalid identifier")
    return '"' + name + '"'


def plan(model, request, decision):
    if set(request) != {"model", "version", "dimensions", "metrics"}:
        raise ValueError("Unexpected or missing request fields")
    if (request["model"], request["version"]) != (model["model"], model["version"]):
        raise ValueError("Model version mismatch")
    if not decision["allow"] or not decision["branches"]:
        raise PermissionError("No authorized scope")
    if request["dimensions"] != ["branch"] or model["fields"]["branch"]["role"] != "dimension":
        raise ValueError("Only branch grouping is supported")
    if "branch" not in decision["fields"]:
        raise PermissionError("Branch dimension denied")
    metrics = request["metrics"]
    if not metrics or len(metrics) != len(set(metrics)):
        raise ValueError("Select at least one metric and avoid duplicates")
    aggregates = []
    for metric_id in metrics:
        metric = model["metrics"].get(metric_id)
        if metric is None or metric_id not in decision["metrics"]:
            raise PermissionError("Metric unavailable")
        if metric["grain"] != model["grain"] or "branch" not in metric["allowed"]:
            raise ValueError("Incompatible grain or dimension")
        expr = metric["expr"]
        if expr == {"op": "count_rows"}:
            aggregates.append((metric_id, "count_rows", None))
        elif expr.get("op") == "avg" and expr.get("nulls") == "ignore" and set(expr) == {"op","field","nulls"}:
            field_id = expr["field"]
            if field_id not in decision["fields"]:
                raise PermissionError("Metric input denied")
            field = model["fields"][field_id]
            if field["type"] not in ("integer", "numeric"):
                raise ValueError("AVG requires a numeric input")
            aggregates.append((metric_id, "avg", field_id))
        else:
            raise ValueError("Unsupported expression")
    return {"group": "branch", "branches": decision["branches"], "aggregates": aggregates}


def postgres_sql(model, logical):
    if model["source"] != "demo":
        raise ValueError("Unknown route")
    group = identifier(model["fields"][logical["group"]]["column"])
    projections = [group + ' AS "branch"']
    for metric_id, operation, field_id in logical["aggregates"]:
        if operation == "count_rows":
            expression = "COUNT(*)"
        elif operation == "avg":
            column = identifier(model["fields"][field_id]["column"])
            expression = f"AVG({column})"
        else:
            raise ValueError("Unsupported aggregate")
        projections.append(expression + " AS " + identifier(metric_id))
    sql = (f"SELECT {', '.join(projections)}\n"
           f"FROM {identifier(model['relation'])}\n"
           f"WHERE {group} = ANY($1::text[])\n"
           f"GROUP BY {group} ORDER BY {group}")
    return sql, logical["branches"]


if __name__ == "__main__":
    model = json.loads(psql(Path(__file__).with_name("semantic_model.sql").read_text()))
    request = {"model": "outbound_transfers", "version": 3,
               "dimensions": ["branch"], "metrics": ["transfer_count", "avg_credit_min"]}
    decision = {"allow": True, "branches": ["A"], "fields": ["branch", "duration"],
                "metrics": ["transfer_count", "avg_credit_min"]}
    logical = plan(model, request, decision)
    sql, branches = postgres_sql(model, logical)
    print("Logical plan", logical)
    print(sql, "\nParameters", branches)
    fixture = """
    CREATE TEMP TABLE transfer_rows(
        txn_id int PRIMARY KEY, origin_branch text NOT NULL, status text NOT NULL, credit_min int,
        CHECK ((status = 'PENDING' AND credit_min IS NULL) OR
               (status = 'CREDITED' AND credit_min IS NOT NULL AND credit_min >= 0))
    );
    INSERT INTO transfer_rows VALUES
        (1,'A','CREDITED',10),(2,'A','CREDITED',30),(3,'A','PENDING',NULL),(4,'B','CREDITED',90);
    """
    bind = r"""
    SELECT ARRAY(SELECT jsonb_array_elements_text(:'branches'::jsonb)) AS scope \gset
    EXECUTE demo_query(:'scope'::text[]);
    """
    result = psql(fixture + "PREPARE demo_query(text[]) AS " + sql + ";\n" + bind,
                  "-v", "branches=" + json.dumps(branches))
    print("branch|transfer_count|avg_credit_min\n" + result)
```
