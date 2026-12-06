# Canvas BI 数据契约与存储边界（拟议架构）

本文对应 `canvas-bi-overview` 架构图中的 F01–F09。它描述新的开发目标，不代表仓库中已经实现这些服务、接口或表。组件可以在同一 TypeScript 代码库中按模块实现；文件查询 Worker 应作为独立进程部署。

## 1. 已确认的约束

- 主要场景是用户对企业已有 Hive 表创建 Chart，Canvas 经 Trino 执行只读分析查询。
- 企业管理 Trino Connector、Hive Metastore、Schema 和物理表。Canvas 不在运行时创建 Schema、表、分区或注册上传文件表。
- CSV／Excel 原文件保存到企业 S3 兼容对象存储。上传阶段只保存文件和元数据；首次配置图表或查看需要数据的图表时，才按需读取、解析、计算。
- PostgreSQL 严格只存元数据与配置：不存源数据行、不存 `sampleRows`、不建立 `DatasetRow`，也不持久化 `QueryResult`。
- 文件分析由独立 File Query Worker 执行，不通过 Trino。文件不会为了查询而变成 Hive 表。
- 使用现有 PostgreSQL、Redis、Trino、Kafka 和 S3；不新增 Iceberg、Catalog 服务或 BullMQ。
- 企业 Hive 本身使用已有元数据设施。没有新增 Canvas Catalog 服务，不意味着 Hive 不需要企业现有 Metastore。[Trino Hive Connector 官方说明](https://trino.io/docs/current/connector/hive.html)

## 2. 贯穿图表的数据示例

企业已有表的完整 Trino 名称为 `hive.analytics.orders`：`hive` 是 Catalog，`analytics` 是 Schema，`orders` 是 DBA 管理的表。

| 列 | Trino 类型 | 示例值 |
|---|---|---|
| `order_date` | `DATE` | `2026-10-01` |
| `country` | `VARCHAR` | `JP` |
| `revenue` | `DECIMAL(18,2)` | `100.00` |

示例原始行：

| order_date | country | revenue |
|---|---|---:|
| 2026-10-01 | JP | 100.00 |
| 2026-10-02 | CN | 200.00 |
| 2026-10-03 | JP | 150.00 |

上传文件可以具有相同内容，但它始终是文件，没有对应的 Hive 表：

```csv
order_date,country,revenue
2026-10-01,JP,100.00
2026-10-02,CN,200.00
2026-10-03,JP,150.00
```

上述 CSV 示例使用 UTF-8、LF 换行，并包含最后一行末尾的 LF，原文件恰为 **90 bytes**；同样内容若采用 CRLF，则为 94 bytes。后面的文件引用采用 LF 版本。

Excel 示例是 `sales.xlsx`，Sheet 为 `Orders`，第一行包含上述三个列名。Sheet 名、标题行、日期格式、空值约定、字段类型保存在 PostgreSQL；单元格值不保存到 PostgreSQL。

两条路径都查询“2026-10-01 起各国家收入总和”，并返回相同结构：

```json
{
  "status": "SUCCEEDED",
  "columns": [
    {"id": "field_country", "name": "country", "logicalType": "STRING"},
    {"id": "metric_revenue_sum", "name": "revenue_sum", "logicalType": "DECIMAL", "precision": 38, "scale": 2, "encoding": "decimal-string"}
  ],
  "rows": [["JP", "250.00"], ["CN", "200.00"]],
  "rowCount": 2,
  "truncated": false
}
```

这里是两行聚合结果，不是把三行源数据搬进 Canvas 数据库。DECIMAL 在公共 JSON 契约中使用字符串，避免 JavaScript `Number` 丢失精度。绘图需要数值映射时由 Runtime 显式处理；表格和 Tooltip 保留原始十进制字符串。Trino 响应应使用保留精度的解析器／驱动适配，不能先转成浮点数再转回字符串。

## 3. F01–F09：每条线传什么

| 流编号 | 方向 | 传输形式与数据类型 | 示例 | 持久化边界 |
|---|---|---|---|---|
| F01 | Dashboard Runtime ↔ Canvas API | HTTPS JSON；`DashboardDefinition`、`QuerySpec`、`QueryResult` 或异步状态 | 发布版本 `rev_7`；国家收入图表；`[["JP","250.00"],["CN","200.00"]]` | Dashboard 配置存 PG；查询结果只在浏览器／短期缓存 |
| F02 | API → Query Coordinator | 内部方法调用或内部 RPC；已授权 `QuerySpec` + 服务端 `SecurityContext` | `ds_orders`、`field_country`、`SUM(field_revenue)`、允许国家 `JP/CN` | 查询任务状态可存 PG；安全上下文不可由浏览器自行指定 |
| F03 | Query Coordinator ↔ Trino | HTTP SQL 请求；分页 `columns` / `data` / `nextUri` 响应 | `SELECT country, SUM(revenue)...`；转成统一 `QueryResult` | SQL 和结果不作为业务数据写入 PG |
| F04 | Trino ↔ 企业 Hive 数据平台 | 读取已有 Metastore 表定义与底层文件；引擎内部类型化行／列块 | `hive.analytics.orders` 的 DATE / VARCHAR / DECIMAL | 企业数据保持在原数据平台；不存在 Canvas 复制表 |
| F05 | API ↔ PostgreSQL | 参数化元数据 SQL；Dataset、字段映射、Dashboard 版本、任务状态 | `SELECT definition_json FROM dashboard_revision...` | 仅元数据；禁止源数据行、预览样本和结果 |
| F06 | Query Coordinator ↔ Redis | 短期结果 JSON、分布式配额／租约、执行状态、任务消息 | `canvas:q:...`；`canvas:file-query:requests` | TTL 缓存有限结果；不缓存完整解析文件 |
| F07 | Query Coordinator ↔ File Query Worker | Redis Streams 上的任务 JSON；结果通过短期结果键／状态返回 | `jobId`、`datasetId`、`fileVersion`、`QuerySpec` | 队列消息不带 CSV 内容、Excel 单元格或原始行 |
| F08 | File Query Worker ↔ S3 | `GET` 原对象字节；Worker 内临时类型化行；输出聚合结果 | `sales.csv` bytes → 三行 → JP250 / CN200 | 原文件在 S3；临时文件／内存按任务结束清理 |
| F09 | API → Kafka | JSON 领域事件；文件可用、版本更新通知 | `dataset.file.available.v1` | Kafka 保存事件元数据；不包含源数据行或结果 |

F01、F03、F07 和 F08 都有请求与响应。F04 中的 Hive 是企业数据平台边界，包括已有 Metastore 和实际存储；不能理解成 Trino 把 SQL 交给 HiveServer2 执行。Trino Hive Connector 使用表元数据与数据文件进行查询。[Hive Connector](https://trino.io/docs/current/connector/hive.html)

F05 表示元数据仓储边界。API 保存配置，Coordinator／Worker 在执行中也需要通过同一仓储更新任务状态和读取可信文件引用；它不表示每个模块只能经 HTTP 绕回 API。

F06 中的协调和 F07 中的任务分发共用 Redis：F06 是 Redis 承担的基础设施职责，F07 是 Coordinator 与 Worker 的业务交互，二者不是两套队列。

F09 是事件侧路。查看图表不需要先经过 Kafka；Kafka 不运送 QueryResult，也不承担文件查询的请求／响应。

## 4. 组件的输入、输出与持有数据

| 组件 | 输入 | 输出 | 可以持有／保存什么 |
|---|---|---|---|
| Portal / Embed Dashboard Runtime | DashboardDefinition、用户交互、QueryResult | QuerySpec、渲染后的图表 | 浏览器内状态和有限结果；禁止直接携带源数据库凭证 |
| Canvas API | 身份会话、Dashboard／Dataset 配置、上传文件流 | 已授权配置、查询状态／结果、上传状态 | PG 元数据；上传时流式写入 S3，不先落业务行到 PG |
| Query Coordinator | QuerySpec、SecurityContext、可信字段与源引用 | 编译 SQL／文件任务、QueryResult／状态 | 有界临时结果、配额、超时、取消句柄；Redis 缓存 |
| Trino | 经校验生成的只读 SQL、企业授权身份／连接配置 | 类型化结果批次和查询统计 | 由企业 Trino 管理其自身执行资源；Canvas 不管理新表 |
| 企业 Hive | Trino 的元数据和数据访问请求 | 现有表定义与扫描数据 | 原有业务数据和企业已有 Metastore |
| File Query Worker | 任务引用、可信文件元数据、QuerySpec | 字段定义／临时预览／聚合 QueryResult、任务状态 | 受限内存或任务临时磁盘；完成、失败、取消后清理 |
| PostgreSQL | 元数据写入、状态更新 | 配置与可信映射 | 见第 10 节拟议表；无业务行数据 |
| Redis | 缓存、租约、配额、任务和状态 | 缓存命中、许可、待处理任务、短期结果 | 聚合／分页结果短期 TTL；不存完整文件行数组 |
| S3 | 上传原文件流；Worker GET | 原文件 bytes | 不可变原文件版本；不强制转换为长期 Parquet副本 |
| Kafka | 文件可用／版本更新事件 | 下游失效通知、审计或刷新触发 | 事件 envelope 和版本引用；不是行数据总线 |

## 5. 公共查询契约

稳定 Field ID 隔离图表配置和物理列名。改显示名称不会破坏图表；物理字段映射变化必须产生新的 `semanticVersion`。以下接口名称和 JSON 是建议，不是现有 API。

### DashboardDefinition

这是拟议的发布配置契约：`rev_7` 包含一个按国家显示收入的柱状图。Dashboard 保存布局、查询和呈现配置；数据结果另外查询，JSON 中没有业务数据行。`VizSpec` 通过稳定输出 ID 绑定坐标轴，不能依赖物理列名或返回列顺序。

```json
{
  "schemaVersion": 1,
  "id": "dash_sales",
  "revisionId": "rev_7",
  "title": "销售概览",
  "layout": {"columns": 12, "rowHeight": 64},
  "widgets": [
    {
      "id": "widget_country_revenue",
      "title": "各国家收入",
      "layout": {"x": 0, "y": 0, "w": 8, "h": 5},
      "querySpec": {
        "schemaVersion": 1,
        "datasetId": "ds_orders",
        "semanticVersion": 3,
        "dimensions": [{"fieldId": "field_country"}],
        "measures": [{"id": "metric_revenue_sum", "fieldId": "field_revenue", "aggregation": "SUM"}],
        "filters": [{"fieldId": "field_order_date", "operator": "GTE", "value": "2026-10-01"}],
        "orderBy": [{"outputId": "metric_revenue_sum", "direction": "DESC"}],
        "limit": 1000
      },
      "vizSpec": {
        "schemaVersion": 1,
        "chartType": "bar",
        "encodings": {
          "x": {"outputId": "field_country"},
          "y": {"outputId": "metric_revenue_sum"}
        }
      }
    }
  ]
}
```

### QuerySpec

```json
{
  "schemaVersion": 1,
  "datasetId": "ds_orders",
  "semanticVersion": 3,
  "dimensions": [{"fieldId": "field_country"}],
  "measures": [{"id": "metric_revenue_sum", "fieldId": "field_revenue", "aggregation": "SUM"}],
  "filters": [{"fieldId": "field_order_date", "operator": "GTE", "value": "2026-10-01"}],
  "orderBy": [{"outputId": "metric_revenue_sum", "direction": "DESC"}],
  "limit": 1000
}
```

`QuerySpec` 不允许浏览器提交 SQL、bucket、object key、Trino 表名或安全过滤器。API 根据 `datasetId` 解析可信配置并授权。File Dataset 可用同样的字段 ID 和查询语义，例如 `datasetId` 换成 `ds_sales_upload`。

关键类型规则：

| 字段 | 类型／约束 |
|---|---|
| `schemaVersion` | 整数；当前固定为 `1` |
| `datasetId`, `fieldId`, `outputId` | 非空字符串；服务端验证所属 Dataset 与 app |
| `semanticVersion` | 正整数；与服务端模型一致；变化后不能静默按不同字段含义执行 |
| `aggregation` | 首期白名单，如 `SUM`, `COUNT`, `MIN`, `MAX`, `AVG`；按字段类型检查 |
| `filters[].value` | 按字段类型校验；DATE 为 `YYYY-MM-DD`，DECIMAL 为规范十进制字符串 |
| `limit` | 正整数；服务端强制上限，不能只信客户端值 |
| 未知属性 | 请求验证采用 `additionalProperties: false` 或等价严格规则 |

字段类型不可靠时先要求完成字段识别／用户确认。文件中的混合值、空值、无法解析的日期和金额，应使用明确的错误／空值规则；不能为使查询通过而静默丢弃业务行。

### SecurityContext（服务端内部）

```json
{
  "tenantId": "tenant_acme",
  "appId": "app_sales",
  "subjectId": "user_42",
  "permissionVersion": 8,
  "datasetId": "ds_orders",
  "rowPolicy": {"fieldId": "field_country", "operator": "IN", "values": ["JP", "CN"]},
  "securityFingerprint": "sha256:server-computed-policy-context"
}
```

API 从可信会话、权限模型和企业接入策略产生该上下文。Coordinator 将用户筛选与权限筛选合并；Worker 也必须执行同一权限语义。是否将最终用户身份透传给 Trino，取决于企业已经提供的授权方式，不能通过客户端自报用户名取得权限。

### QueryResult 的关键 JSON Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "required": ["status", "columns", "rows", "rowCount", "truncated"],
  "properties": {
    "status": {"const": "SUCCEEDED"},
    "columns": {"type": "array", "items": {"type": "object", "required": ["id", "name", "logicalType"], "properties": {"id": {"type": "string"}, "name": {"type": "string"}, "logicalType": {"enum": ["STRING", "BOOLEAN", "INTEGER", "DECIMAL", "FLOAT", "DATE", "TIMESTAMP"]}, "precision": {"type": "integer"}, "scale": {"type": "integer"}, "encoding": {"type": "string"}}, "additionalProperties": false}},
    "rows": {"type": "array", "items": {"type": "array", "items": {"type": ["string", "number", "boolean", "null"]}}},
    "rowCount": {"type": "integer", "minimum": 0},
    "truncated": {"type": "boolean"}
  },
  "additionalProperties": false
}
```

Schema 只定义基本形状；运行时还要校验每行与 `columns` 数量一致，以及每个值满足对应列编码。DECIMAL 和超出 JSON 安全整数范围的 INTEGER 使用字符串；DATE、TIMESTAMP 使用约定的字符串格式；缺失值使用 `null`；禁止 `NaN`、`Infinity` 和 `undefined`。传输 envelope 可以另带 `queryId`、`dataVersion`、`cacheHit` 和耗时统计。

## 6. Hive 路径：数据类型如何变化

```text
Runtime QuerySpec JSON
  → API 授权 + PG 字段映射
  → Coordinator 编译 SQL text
  → Trino 扫描 DATE / VARCHAR / DECIMAL 类型列
  → Trino columns / data 分页 JSON
  → Coordinator 规范化 QueryResult JSON
  → Runtime 可视化
```

映射元数据示例：

| Field ID | 物理列 | 逻辑类型 | 角色 |
|---|---|---|---|
| `field_order_date` | `order_date` | DATE | 维度／过滤 |
| `field_country` | `country` | STRING | 维度 |
| `field_revenue` | `revenue` | DECIMAL(18,2) | 可聚合度量 |

编译后的只读 SQL 示例：

```sql
SELECT
  "country" AS "field_country",
  SUM("revenue") AS "metric_revenue_sum"
FROM "hive"."analytics"."orders"
WHERE "order_date" >= DATE '2026-10-01'
  AND "country" IN ('JP', 'CN')
GROUP BY "country"
ORDER BY "metric_revenue_sum" DESC
LIMIT 1000;
```

表名与列名来自已授权元数据的白名单；值按类型绑定或由经过验证的 SQL literal 编译器编码。示例中的常量是为了可读性，不表示可以直接拼接客户端字符串。禁止 DDL、写操作及客户端任意 SQL。

Trino HTTP 客户端提交 SQL，持续取 `nextUri` 的分页结果，检查错误并执行取消；不能以一页有数据判断整条查询完成。[Trino 客户端协议](https://trino.io/docs/current/client/client-protocol.html)、[Trino REST API](https://trino.io/docs/current/develop/client-protocol.html)

适配器读取 `columns` / `data`，将每个返回列映射到 output ID，按类型规范化。公共结果中 `revenue_sum` 是 decimal-string `"250.00"`；Trino 实际响应的值编码应以企业版本和驱动测试为准。

企业 Hive 数据变化后，下次查询可以读取变化，但短期缓存可能继续返回旧结果。首期用 TTL 和显式刷新控制新鲜度；没有确认的上游变更事件或可验证快照标识时，不承诺自动 CDC 或精确数据版本。

## 7. 文件路径：按需读原文件

### 上传阶段（图中的写入侧路）

```text
浏览器文件 bytes
  → API 流式写 S3 原文件
  → 完成对象写入
  → PG 提交 dataset_file_version 元数据
  → Kafka 发布 file.available 事件
```

S3 对象写入成功但 PG 提交失败时，应清理孤立对象或由定期清理任务处理；PG 未完成的文件版本不能被查询。上传成功只表示原文件可读取，不表示已扫描完整内容、识别类型或执行过图表查询。

文件引用示例：

```json
{
  "datasetId": "ds_sales_upload",
  "fileVersion": "fv_01",
  "bucket": "canvas-uploads",
  "objectKey": "tenant_acme/app_sales/ds_sales_upload/fv_01/sales.csv",
  "format": "CSV",
  "fileSizeBytes": 90,
  "parseOptions": {"encoding": "utf-8", "delimiter": ",", "headerRow": 1, "dateFormat": "YYYY-MM-DD"}
}
```

Excel 的 `parseOptions` 可包含 `{"sheetName":"Orders","headerRow":1,"dateFormat":"YYYY-MM-DD"}`。原对象 key 不可变；重新上传创建新的 `fileVersion` 和 key。文件版本记录的解析选项在完成配置后固定；改变 Sheet 或解析规则创建新的文件元数据版本，可以复用同一个不可变原对象，并更新 `semanticVersion`。若 S3 支持 VersionId，可额外记录，但应用自身版本仍是主要引用。ETag 不能被普遍当作内容 hash；多段上传等情况会影响其含义。[S3 Object API](https://docs.aws.amazon.com/AmazonS3/latest/API/API_Object.html)

### 首次配置与查看

首次配置图表时，API 发送 `INSPECT_FILE` 任务。Worker 按需读取标题行和有界内容，输出字段类型提案。PG 只保存字段定义；若显示预览样本，样本只通过临时响应给浏览器，不写 PG，也不进入通用 `metadata_json`。

查看图表时，Coordinator 发送 `QUERY_FILE` 任务。Worker 读取已解析出的可信版本引用，GET 原 CSV／Excel，依据字段映射和解析选项过滤、聚合，返回有限结果。Worker 必须施加文件体积、解析后内存、执行时间、结果行数和并发限制；XLSX 不应假定能够像 CSV 一样流式处理所有情况。允许任务临时磁盘，但结束后清理，不形成 Canvas 的持久化数据副本。

任务 envelope 示例（Redis Stream `canvas:file-query:requests`）：

```json
{
  "messageVersion": 1,
  "jobId": "job_101",
  "kind": "QUERY_FILE",
  "tenantId": "tenant_acme",
  "appId": "app_sales",
  "datasetId": "ds_sales_upload",
  "fileVersion": "fv_01",
  "semanticVersion": 3,
  "securityContextRef": "ctx_101",
  "querySpec": {
    "schemaVersion": 1,
    "datasetId": "ds_sales_upload",
    "semanticVersion": 3,
    "dimensions": [{"fieldId": "field_country"}],
    "measures": [{"id": "metric_revenue_sum", "fieldId": "field_revenue", "aggregation": "SUM"}],
    "filters": [{"fieldId": "field_order_date", "operator": "GTE", "value": "2026-10-01"}],
    "orderBy": [{"outputId": "metric_revenue_sum", "direction": "DESC"}],
    "limit": 1000
  },
  "deadlineAt": "2026-10-04T09:00:30Z",
  "resultKey": "canvas:query-result:job_101"
}
```

Worker 通过可信仓储解析 object key 与字段映射；任务不允许任意 URL／路径。`securityContextRef` 引用服务端保存的短期上下文，读取失败或过期时拒绝执行。Worker 聚合金额时也必须使用精确十进制算法，避免 JS 浮点累加。

结果写入有 TTL 和体积上限的 Redis 结果键，再更新任务状态；Coordinator 获取并返回统一 QueryResult。Redis Streams 消费者组提供领取与确认机制，重试、租约回收、取消和死信策略仍由 Canvas 实现。采用至少一次投递假设，Worker 按 `jobId` 去重并检查取消／截止时间。[Redis Streams](https://redis.io/docs/latest/develop/data-types/streams/)

## 8. 缓存、配额与异步生命周期

缓存键必须至少包含：

```text
tenantId + appId + securityFingerprint
+ datasetId + semanticVersion
+ dataVersion/cacheGeneration
+ canonical(QuerySpec)
```

文件查询的 `dataVersion` 是解析选项和字段映射一起验证的不可变 `fileVersion`。Hive 查询没有可靠快照版本时使用服务端 `cacheGeneration` 加短 TTL；人工刷新或可信事件可以增加 generation，使旧结果失效。用户 ID 可以是安全上下文的一部分；只有证明权限及结果语义相同，才能跨用户复用。

Redis 职责：

- 结果缓存有 TTL、字节数和行数上限；缓存的是图表聚合／有界分页结果，不是整份文件。
- 单次相同查询在多 API 副本间复用执行；租约带 owner、截止时间和 fencing／等价防陈旧写规则。
- 全局、app、数据源与文件 Worker 的配额跨副本生效；租约退出时释放，并有过期恢复。
- 排队有长度和等待期限上限。超过限制返回明确状态，不能无限堆积。

建议状态：

```text
QUEUED → RUNNING → SUCCEEDED
                → FAILED
                → CANCELLED
                → TIMED_OUT
QUEUED → CANCELLED / TIMED_OUT
FAILED → QUEUED （仅符合重试策略时，attempt 加一）
```

`SUCCEEDED` 表示该次执行完成，不保证结果缓存永久存在。结果已过期时 API 返回 `RESULT_EXPIRED`，在用户仍需查看时重新提交查询，不能从 PostgreSQL 取一个持久化结果。

建议 HTTPS envelope：快速完成返回 `200` + QueryResult；排队／执行中返回 `202 {"queryId":"job_101","status":"QUEUED","pollUrl":"/api/query-jobs/job_101"}`。轮询和取消都验证同一权限范围。Trino 查询取消使用其客户端协议；文件查询使用取消标识，Worker 定期检查。

## 9. Kafka 事件例子

```json
{
  "eventId": "evt_101",
  "eventType": "dataset.file.available.v1",
  "occurredAt": "2026-10-04T08:59:00Z",
  "tenantId": "tenant_acme",
  "appId": "app_sales",
  "datasetId": "ds_sales_upload",
  "fileVersion": "fv_01",
  "semanticVersion": 3
}
```

事件只表示文件／元数据状态变化，消费者可据此失效缓存或更新通知。消费者按 `eventId` 幂等处理；Kafka 不提供 PG 事务与事件发布天然原子性。API 发布失败需要记录元数据发布状态并重试，或采用 PG 元数据 outbox；outbox 保存事件 envelope，不保存业务数据。这个机制是实现项，不应在架构中宣称已经具备“恰好一次”。

Hive 更新只有在企业确实提供变更事件时才使用对应事件；不能把“企业已有 Kafka”自动解释为已经有 Hive CDC。

## 10. PostgreSQL 拟议表

SQL 提案见 [canvas-bi-proposed-schema.sql](./canvas-bi-proposed-schema.sql)。它用于评审，不能直接当作现有数据库 Schema，也不包含 Hive／Trino DDL。

| 表 | 保存的元数据 | 不保存的内容 |
|---|---|---|
| `data_source` | `TRINO_HIVE`／`S3_FILE` 类型、企业连接配置引用 | 源表数据、CSV 内容、明文数据库密码 |
| `dataset` | 来源引用、已有 Hive 表名、当前文件版本、语义版本、缓存 generation | Dataset 行记录 |
| `dataset_file_version` | 文件版本 → 不可变 S3 key、格式、大小、Sheet／解析选项 | CSV 行、Excel 单元格、预览样本 |
| `dataset_field` | 稳定 Field ID、类型、物理列／文件列映射、聚合规则 | 任意样例值、业务值枚举缓存 |
| `dashboard` | 名称、所属 app、草稿／发布 Revision 指针 | 查询结果 |
| `dashboard_revision` | 布局、VizSpec、QuerySpec、版本和发布时间 | 渲染所用数据行 |
| `query_job` | 状态、时间、尝试次数、源版本、QuerySpec、短期 Redis 结果键、错误分类 | 结果 body、源行、带数据内容的错误样本 |

`metadata_json`、`config_json`、`definition_json` 只能装对应白名单结构，禁止借 JSON 字段偷放样本或结果。Dashboard 筛选条件中的日期／国家值属于必要查询配置，可以保存；这与复制源表行不同。不得把 Worker 的解析诊断原始行或单元格内容塞进任务错误、日志或元数据。

Dashboard 发布版本固定图表配置；数据是否随源更新由 Dataset 绑定策略决定。默认可以查询当前数据，文件请求在接受时解析为具体 `fileVersion`；如果产品支持固定文件版本，发布配置显式记录对应版本。稳定发布配置不等于 Hive 数据快照，不能承诺历史 Hive 数据回放。

## 11. 开发与验收落点

1. 实现可信 Dataset 和稳定字段 ID；按企业已开放的 Catalog／Schema／表读权限发现元数据。
2. 打通 Hive QuerySpec → 授权 SQL → Trino → 统一 QueryResult；验证金额精度与权限过滤。
3. 让 Portal Preview 与 Embed SDK 共用 Dashboard Runtime；发布只保存配置。
4. 上传阶段只写 S3 和文件元数据；首次配置／查看才调文件 Worker。
5. Redis 提供有界缓存、跨副本配额、执行复用及文件任务；PG 只记录状态和引用。
6. 用同一份示例数据验证 Hive 与 CSV／Excel 返回 JP250.00 / CN200.00；检查 PG、Redis、Kafka 中的数据边界。
7. 压测前确认企业 Trino 实际版本、授权方式、并发资源限制与企业 S3 兼容性；这些是接入配置，不改变上述组件规划。

待确认的产品参数：可上传的文件体积上限、CSV／XLSX 格式范围、首次字段识别规则、文件查询超时、Hive 缓存 TTL、是否支持固定文件版本，以及公司是否提供可信的 Hive 更新事件。图中的数值和表名均为解释性示例，不是企业实际配置。

验收应包含：未查看／配置文件图表前没有全文件解析；查看后可以计算；再次上传不会覆盖旧对象；跨 app／权限上下文不能命中错误缓存；Worker 超时／取消后清理临时内容；数据库没有源数据行、样本和结果持久化。
