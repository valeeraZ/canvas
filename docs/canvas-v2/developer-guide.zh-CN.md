# Canvas v2 开发指南

[English](developer-guide.en.md) · 内部开发资料 · 2026-12-17

假设你负责银行支付系统的 Python 后端。早上，支付运营同事发来一张截图。A 分行受理了 3 笔跨行转账，只有 2 笔到账，看板上写着「平均到账耗时 20 分钟」。

同事想确认一件事。「第 3 笔还在路上，这 20 分钟是除以 2，还是除以 3？」

你可以打开 SQL 查清楚。接下来，运营想按手机银行和柜台拆开看，各分行也想把这张图放进自己的门户，且只能看到本分行的转账。Canvas 要让报表作者自己选字段，同时保证每张图沿用同一个计算口径，每个人只看到获准的数据。

这里用 Python 和 SQL 讲解 Canvas v2 的目标设计。实际服务采用 Node.js 和 TypeScript。第 1 章的实验只需要 Python 3。想跟着请求读代码，可以直接打开[第 12 章的 PostgreSQL 实验](#lab)。

[看板](#api) · [语义模型](#model) · [查询规划](#planner) · [计算错误](#math) · [权限](#policy) · [文件](#files) · [任务](#jobs) · [K8s](#ops) · [项目结构](#repo) · [Jenkins](#ci) · [发布与验收](#delivery)

<a id="api"></a>

## 1. 跨行转账看板

先看四笔虚构的转账。每行是一笔已受理的转账，按汇出分行归属。到账耗时从银行受理开始，算到收款账户入账为止。这里用整分钟，暂时只考虑处理中和已到账两种状态。

| 转账编号 | 汇出分行 | 当前状态 | 到账耗时 |
| --- | --- | --- | --- |
| 1 | A | 已到账 | 10 分钟 |
| 2 | A | 已到账 | 30 分钟 |
| 3 | A | 处理中 | 未知 |
| 4 | B | 已到账 | 90 分钟 |

先用手算一下 A 分行的数字，再把下面的代码放进 Python 解释器。后面几个实验会继续用这个 `db`。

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

答案是除以 2。`COUNT(*)` 数的是受理笔数，A 分行有 3 笔。`AVG(credit_min)` 只看有到账耗时的两笔，结果是 (10 + 30) ÷ 2 = 20 分钟。第 3 笔的 `NULL` 表示还不知道最终耗时。

把查询里的 `AVG(credit_min)` 换成 `AVG(COALESCE(credit_min, 0))`，再算一遍。平均值降到了 13.33 分钟，相当于告诉读者这笔钱在受理时就到了。这也是建表时用 `CHECK` 禁止给处理中转账填耗时的原因。试完记得改回原来的查询。

如果运营想看客户已经等了多久，可以另算「在途时长」。这需要从数据源再取一个字段，用查询时点减去受理时间。

### 保存和打开

我们先写保存接口。用户把柱状图拖到页面左上角，API 至少得记住它放在哪、按什么分组、算哪些指标。

```mermaid
flowchart LR
    Editor -->|Save| API
```

把一个图表叫作 **Widget**，把一组组件和它们的布局叫作 **Dashboard**。下面是一份简化的保存内容。`querySpec` 记录要算什么，`view` 记录怎么算完以后画出来。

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

这时，第 3 笔的到账回执到了。从受理到入账一共用了 50 分钟。在同一个 Python 会话里更新这笔转账，再查一次。

```python
db.execute("SAVEPOINT before_credit")
db.execute("UPDATE transfer_rows SET status = 'CREDITED', credit_min = 50 WHERE txn_id = 3")
print(summary())  # [('A', 3, 30.0), ('B', 1, 90.0)]
db.execute("ROLLBACK TO before_credit")
db.execute("RELEASE before_credit")
```

受理笔数仍是 3，平均耗时却变成了 (10 + 30 + 50) ÷ 3 = 30 分钟。图表配置一个字都没改。最后两行撤回这次更新，后面仍用原来的四笔转账。

这就是为什么读者重开看板时，API 要先读定义，再按当前读者和数据版本取数。保存的配置属于**元数据**。示例里的转账记录属于业务数据，生产中留在获批的数据源或文件里。

```mermaid
flowchart LR
    Viewer -->|Open| API
    API -->|Read definition| PG[(PostgreSQL)]
    API -->|Authorized query| Source[Data source]
    Source -->|Grouped rows| API
    API -->|Chart data| Viewer
```

刚才的 SQL 能直接读 `origin_branch` 和 `credit_min`，保存的 JSON 里却只有 `branch` 和 `avg_credit_min`。后端到哪里找到这两组名字之间的关系？

<a id="model"></a>

## 2. 把业务口径存进 PostgreSQL

假设现在由你做字段选择面板。`txn_id` 和 `credit_min` 都是整数。你愿意让用户算平均到账耗时，可你大概不会给他们一个「平均转账编号」选项。光看数据库类型，前端分不出这两列的用途。

**Semantic Model（语义模型）** 把这些业务约定存下来。它让应用知道一行数据代表什么，哪些字段能用来分组，以及每个指标怎么计算。

拿这四行来说，**粒度**是一行一笔已受理的转账，**维度**是汇出分行，**指标**是受理笔数和已到账转账的平均耗时。这里特意写明「汇出」，因为同一笔转账也可能有收款分行，选错了就会把业绩归给另一家分行。

### 一次模型配置

假设你和支付运营负责人一起配置模型。先把刚才手算时用到的约定逐条写进系统。

1. 在数据目录选择获准的数据集 `transfers`。确认 `txn_id` 唯一，同一笔转账收到新回执时更新原记录。核对 `PENDING` 的耗时为空，`CREDITED` 的耗时有值。
2. 在模型编辑器里把 `origin_branch` 映射为维度 `branch`，显示名填「汇出分行」。把 `credit_min` 映射为指标输入 `duration`，单位选分钟。
3. 在指标编辑器中配置 `transfer_count`，按行计数。再新建 `avg_credit_min`，输入选 `duration`，聚合选平均，忽略空值。先只允许按汇出分行拆分。预览四行数据，负责人核对 A 分行是 3 笔、20 分钟，再批准版本。

如果你用过 Django Admin，可以把这些界面理解成几张有关联的表单。保存指标时，后端把表单转换成一份可以校验的公式。

```json
{"op":"avg","field":"duration","nulls":"ignore"}
```

这个小对象就是一棵最简单的抽象语法树（AST）。`op` 指定运算，`field` 告诉后端要检查哪个字段的类型和权限。你可能已经注意到，公式里没写 `status`。这里能直接用平均值，是因为数据集已经保证只有到账的转账才有耗时。假如源系统给处理中交易填了 0，必须先修正数据映射，或者在发布前拒绝这批数据。

### 顺着一条记录找真实列

在第 12 章的实验里，打开 `semantic_model.sql`，从 `INSERT INTO model_metric` 往回找。先找指标，再找列。这里的 `@3` 表示第 3 版。

```text
outbound_transfers@3
  model_input     → transfers@4
  model_metric    → avg_credit_min@2
    metric_version  → avg(duration)
    model_field     → duration → transfers@4.f03
    dataset_field   → f03 → credit_min
```

你可能会想，既然最后都要读 `credit_min`，为什么还要经过 `duration` 和 `f03`？

假设源系统把列名改成 `credit_seconds`。如果改的只是名字，在新结构版本里重绑列就够了。但这次单位也从分钟变成了秒。直接重绑，会把 120 秒显示成 120 分钟。发布前要验证单位，按批准的规则换算成 2 分钟。M1 的简化公式还不会做这种换算，可以先用经验证的数据准备步骤统一单位，否则拒绝发布。

所以，`dataset_field` 记录这一版数据实际提供了什么，`model_field` 记录模型使用的业务含义。两边的版本固定后，开发人员才能查清哪次改动影响了看板。

### 配置责任

以下是建议的职责划分。同一个人可承担多个角色，系统分别检查各项权限。

| 角色 | 在界面中完成的工作 |
| --- | --- |
| 平台管理员 | 登记应用及连接，配置租户、环境、密钥引用、配额和支持联系人 |
| 数据负责人 | 选择获批的表、接口或文件。确认字段分类、使用者、范围、有效期和共享方式 |
| 模型作者 | 在 Model Editor 绑定字段，选择维度、主键、粒度、表关系和计算方法 |
| 指标负责人 | 定义时间口径、单位、空值、聚合及适用维度。用参考结果审核、认证和发布版本 |
| 报表作者 | 拖入已批准的字段、设置图表与联动，预览并发布看板 |
| 读者 | 在授权范围内筛选、下钻、保存个人视图或申请导出 |

连接器可以发现字段类型。负责人再确认字段的业务含义。新增列先登记和分类，再决定是否开放。预览标明抽样范围，显示有权查看的空值率、重复键、未匹配键和连接前后行数。临时数据要有到期规则。

模型从草稿进入校验、预览和审核。发布时，服务端检查引用、字段类型、公式依赖环、授权、粒度、允许的分组组合和参考结果，再固定定义版本。审批状态与当前发布指针分开保存。变更公式时先查血缘，再发新版本。更新依赖看板需要评审和迁移，保留旧版本直到兼容期结束。

### 表之间的关系

沿下图读两条路径。查 `branch` 只需模型字段和数据集字段。查 `avg_credit_min` 还要先从指标定义中取出输入字段 `duration`。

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

### 持久化约定

所有项目范围的主外键与查询条件都包含 `tenant_id` 和 `project_id`。为反向依赖查询建立外键列索引。关系、归属和版本使用关系表。公式树、展示格式、布局与 QuerySpec 适合 JSONB。JSON 内的字段引用由发布校验器检查。

| 表或记录 | 关键内容 |
| --- | --- |
| `data_source`、`dataset` | 连接器、获准路径、密钥引用、负责人、分类和逻辑数据集 ID |
| `dataset_version`、`dataset_field` | 数据集 ID、结构版本、物理绑定、稳定字段 ID、列名、类型、分类和可用聚合 |
| `dataset_file_version` | 外部对象版本、校验和、文件清单、数据时点、保留策略。刷新可以只改变数据快照 |
| `semantic_model`、`model_input` | 模型 ID 和版本、粒度键、日历、审批状态、输入角色及确切结构版本。M1 先限制为一个主输入 |
| `model_field` | 逻辑 ID、别名、显示名、角色、物理字段引用。复合外键防止绑定到其他版本的同名字段 |
| `metric_version`、`model_metric` | 指标版本、负责人、公式、基础粒度、时间规则、单位、适用维度和认证状态。关联表固定模型采用的指标版本 |
| `preparation_flow`、`flow_input` | 步骤版本、输入依赖、检查点和输出血缘。按依赖顺序执行，拒绝循环 |
| 内容、授权和运行记录 | 工作区成员、应用、授权及有效期、看板修订、个人覆盖、报告项、任务输入、尝试、审计事件和过期结果引用 |

**版本分别解决不同问题。** 看板修订决定显示什么。模型和指标版本决定怎么算。结构版本决定真实列如何绑定。快照决定用哪批数据。重现历史数字还需保留筛选、时区、日历和授权上下文，并重新检查当前访问权。

<a id="planner"></a>

## 3. 从拖动字段到执行 SQL

在编辑器里把「汇出分行」拖到横轴，把「平均到账耗时」拖到纵轴，再把「受理笔数」放进悬浮提示。Web 已经从模型接口拿到显示名称和稳定 ID，所以它只需发送下面的查询描述，也就是 QuerySpec。

```json
{
  "model": "outbound_transfers",
  "version": 3,
  "dimensions": ["branch"],
  "metrics": ["transfer_count", "avg_credit_min"]
}
```

### 跟着 Python 走一遍

假设你在 API 上打了断点。程序刚读完元数据，`model` 是一个字典。下面这几行可以放在第 12 章脚本读取 `model` 的位置之后。

```python
metric = model["metrics"]["avg_credit_min"]
expr = metric["expr"]
field = model["fields"][expr["field"]]

print(expr["op"])     # avg
print(field["type"])  # integer
print(field["column"])  # credit_min
```

这几行解释了 Resolver 的工作。知道列名之后，还有两件事要查。当前读者有权使用这列吗？按汇出分行统计时，同一笔转账会不会算两次？

实验中的 `plan()` 检查权限和单个输入声明的粒度。假设读者只能查 A 分行，得到的逻辑计划如下。这里还没有 PostgreSQL、Trino 或 DuckDB 的语法。

```text
Scan transfers@4
  → Restrict branch to ['A']
  → Group by branch
  → Compute count_rows(), avg(duration)
  → Return branch, transfer_count, avg_credit_min
```

接下来才轮到 `postgres_sql()`。它用受信映射替换列名，把 `avg` 翻译成 `AVG`。授权值单独绑定到 `$1`。如果让用户直接提交物理表名和任意 SQL，刚才关于字段和权限的检查就很难成立。

```sql
SELECT origin_branch AS branch, COUNT(*) AS transfer_count, AVG(credit_min) AS avg_credit_min
FROM transfer_rows
WHERE origin_branch = ANY($1::text[])
GROUP BY origin_branch
ORDER BY origin_branch;
```

数据库返回 `A | 3 | 20`。看一下 `AS avg_credit_min`。它把物理列的计算结果重新命名为前端认识的 ID。于是图表可以用 `row["avg_credit_min"]` 找到柱子的高度，查看器完全不需要知道 `credit_min`。

### 生产请求的分工

实验用 PostgreSQL 同时模拟目录和数据源。生产里，同一个查询可能落到企业服务、Trino 或文件 Worker。把“怎么算”与“交给谁算”分开，就可以拿同一组参考结果测试不同执行路径。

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

可以用下面这段 Python 伪代码理解 Fastify 里的一次同步请求。`resolve` 只读获准的元数据。权限服务给出强制限制，规划器把它们写入计算步骤，协调器再选择执行路径。

```python
async def preview(identity, spec):
    model = await catalog.resolve(identity, spec.model, spec.version)
    scope = await policy.require_query(identity, model, spec)
    logical = planner.build(model, spec, scope)
    route = engine.choose_route(logical, model.source)
    return await coordinator.run(identity, logical, route)
```

`planner.build` 接收完整输入，可以直接在单元测试中比较计划。`coordinator.run` 涉及缓存、连接器、超时和重试，要在集成环境验证。一个来源如果不能执行必要的权限过滤，执行器只能选另一条获批、资源可控的路径，或者拒绝请求。

调试时可以把一次查询分成三个断点。

| 断点 | 看什么 | 出错的表现 |
| --- | --- | --- |
| Resolver 输出 | 精确版本、字段 ID、操作符、输入类型、列映射 | 字段改名后查不到，或把秒当成分钟 |
| Planner 输出 | 分组键、允许的维度、粒度、授权谓词、排序与行数上限 | 跨组重复计数，或限制条件出现在聚合之后 |
| Adapter 输出 | 受信标识符、参数、执行方言、数据时点、精度及预算 | 换数据源后结果漂移、超时或精度丢失 |

M1 可以先支持计行、计非空值、求和、平均、最小和最大。实验只实现计行和忽略空值的平均。遇到未知字段、重复指标、非法操作符或预算不足，返回具体错误。

### API 速查

FRAME 与获准的非 FRAME 应用可以直接使用 HTTP。Canvas Web、SDK 和 iframe 复用服务端契约。个人直接使用 Canvas，宿主集成需先登记。以下为 v1 提案。接口冻结时用 OpenAPI 固定路径、鉴权范围、分页、错误格式、限流、幂等与兼容策略。

| 动作 | 接口示例 | 服务端处理 |
| --- | --- | --- |
| 识别调用者 | `GET /v1/me` | 返回已验证应用、有效用户或服务身份及授权范围 |
| 发现数据 | `GET /v1/datasets?cursor=…`、`GET /v1/datasets/{id}/schema` | 先过滤可见范围，再计数、分页和返回字段 |
| 读取模型 | `GET /v1/semantic-models/{id}/versions/{version}/schema` | 返回可选维度、指标、单位和允许的组合 |
| 预览 | `POST /v1/queries` | 验证 QuerySpec，解析模型，检查权限和预算 |
| 创建与重开 | `POST /v1/dashboards`、`GET /v1/dashboards/{id}` | 保存定义并返回 ID 和 ETag。重开时校验内容访问权 |
| 变更 | `PATCH /v1/dashboards/{id}`、`DELETE /v1/dashboards/{id}` | 检查所有权、依赖和版本。编辑用 `If-Match` 防止覆盖并发修改 |
| 展示 | `POST /v1/dashboards/{id}/render` | 加载允许的版本、合并筛选并返回有限结果，长任务返回 202 与任务 ID |
| 追踪 | `GET /v1/jobs/{id}`、`GET /v1/jobs/{id}/results`、`POST /v1/jobs/{id}/cancel` | 分别核对当前授权，返回状态、有效结果或取消进度 |

前端把维度、指标、筛选和排序保存为 QuerySpec，把轴、颜色、图例、布局与组件 ID 保存在展示定义中。同一结果能支持多种图表。重排时用稳定的系列键保持颜色。表格做服务端分页和可视区域渲染。

客户端还要知道列类型、单位、行数、是否截断、数据时间、版本、告警和 trace ID。金额可以用固定小数位的字符串传输，Python 用 `Decimal` 读取。遇到空结果、数值零、超时或旧快照，界面分别展示实际状态。

<a id="math"></a>

## 4. SQL 跑通了，平均值却错了

### 一笔转账，三条回执

支付运营想只看收到过渠道回执的转账。你找到一张回执流水表。第 1 笔依次收到「已接收」「处理中」「已到账」三条消息。其余每笔各收到一条。在第 1 章的 Python 会话里把回执和转账连起来。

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

A 分行只受理了 3 笔，怎么查出了 5 行？先去掉 `COUNT` 和 `AVG`，看看 JOIN 交给它们的内容。

```text
txn_id   credit_min   message_type
1        10           RECEIVED
1        10           PROCESSING
1        10           CREDITED
2        30           CREDITED
3        NULL         RECEIVED
```

看第一列。编号 1 的钱只转了一次，10 分钟却参与了三次平均。于是 (10 + 10 + 10 + 30) ÷ 4 = 15。`COUNT(DISTINCT t.txn_id)` 能把笔数修回 3，`AVG` 依然是错的。

再读一遍需求。「收到过回执」只需要判断至少有一条匹配记录。用 `EXISTS` 做这个判断，每笔转账在外层查询里仍然只占一行。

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

如果运营还想看每笔转账收到几条回执，就先按 `txn_id` 汇总回执，再把每笔的一行汇总连回转账表。若连没有回执的转账也要列出来，用 `LEFT JOIN`，把缺失的回执数记为 0。这里的 0 真的是零条，和前面尚未知晓的到账耗时含义不同。

这就是模型里要记录“一对多”的原因。它提醒规划器，沿这条关系查数据会改变一行的含义。M1 先支持单输入，用这组数据测试未来的 JOIN 规则。遇到含义不明确的关联就返回可解释的错误。

### 合并两台机器的结果

假设两个 Worker 各算一家分行。A 分行平均 20 分钟，B 分行平均 90 分钟。把两个平均值再平均，得到 55 分钟。可 A 有两笔到账，B 只有一笔，这样算会让 B 的那一笔占整整一半的权重。

要合并结果，Worker 得多带一点信息。

```python
parts = db.execute("""
    SELECT SUM(credit_min), COUNT(credit_min)
    FROM transfer_rows GROUP BY origin_branch
""").fetchall()
total = sum(minutes or 0 for minutes, _ in parts)
count = sum(n for _, n in parts)
print(round(total / count, 2) if count else None)  # 43.33
```

A 返回 40 分钟、2 笔已到账，B 返回 90 分钟、1 笔已到账。合并后是 130 ÷ 3 ≈ 43.33 分钟。注意 SQL 里的 `COUNT(credit_min)`。如果换成 `COUNT(*)`，那笔在途转账又会混进分母。透视表总计也要按同一口径算。通常由 Trino 或 DuckDB 执行聚合，Canvas 负责给出表达式和检查结果。

换成到账率，要分别合并已到账笔数和受理笔数。换成汇款客户数，同一客户可能在两家分行转账，需要在授权范围内按客户 ID 去重。换成交易金额，100 港元和 100 美元就得按币种分别汇总，或者先按批准的汇率和时点折算。账户余额还要指定观察时点，周一和周二的余额相加并不能代表周二的日终余额。

### 分行占比的分母

一位能看 A 和 B 两家分行的经理选中 A。他想知道 A 占全部获准转账受理笔数的比例，结果应为 3 ÷ 4 = 75%。如果先把 B 过滤掉再算总数，结果就成了 3 ÷ 3 = 100%。

这两个数字的差别在于分母在哪一步计算。**LOD（Level of Detail）** 让指标定义自己的计算粒度。图上按分行画柱子，分母可以按所有获准分行算一次。

```mermaid
flowchart LR
    S["获准查看 A、B 两家分行"] --> F["选中 A 分行"]
    F --> N["分子：A 分行受理 3 笔"]
    S --> D["分母：两家分行共受理 4 笔"]
    N --> R["3 ÷ 4 = 75%"]
    D --> R
```

拟议的 `FIXED` 先应用强制权限和上下文筛选，再计算固定粒度，最后应用普通筛选。`INCLUDE` 临时加入更细的分组键再汇总。`EXCLUDE` 在普通筛选后去掉某个分组键。若用户只能看 A，起点就只有三行，分母也只能是 3。

同样的顺序问题也会出现在排名里。先取前 20 条再排名，得到的是这 20 条里的名次。全局排名要先确定授权集合、分区、排序和并列规则，再分页。

### 编辑与联动

用稳定字段 ID 绑定跨页筛选，保存组件是否参与联动。参数有类型，可以只改变参考线。联动时给请求附带选择版本，丢弃迟到结果。对每个字段，在获准值域中区分已选、仍匹配和已排除。层级下钻按需加载子节点，明细再次鉴权。比较集合分别维护上下文。日历版本定义财年、周起点、时区和迟到数据处理。

M1 用小样本验证这些语义。复杂表达式、透视表和完整关联交互在 M2 展开。优先让执行引擎处理支持的计算。只有验证出能力缺口并确定资源上限后，才引入专用计算进程。

<a id="policy"></a>

## 5. 两个人打开同一张看板

Bob 是区域经理，能看 A 和 B 两家分行。Alice 在 A 分行做支付运营，只能看 A。Bob 先打开转账看板，API 把结果放进 Redis。五秒后 Alice 打开同一个链接。假设缓存键写成这样。

```python
cache_key = f"dashboard:{dashboard_id}"
```

两个请求得到完全相同的键。Alice 会读到 B 的数据。哪怕你在页面上把 B 那一行隐藏掉，刚才的 75% 仍然泄露了她无权看到的总量信息。

把这段流程拆成三步。首先，DSP 是企业身份系统。它帮助 API 验证是谁在使用哪个应用。如果一个定时服务用自己的凭据跑批，就只采用显式授给这个服务的权限。

```mermaid
flowchart LR
    Client --> API -->|Verify identity| DSP
```

然后，API 把经过验证的身份、资源和动作交给 OPA（Open Policy Agent）。你可以把它理解成一个独立的规则服务。它回答 Alice 能否查询、允许哪些分行和字段。执行过滤的仍是 API 或 Worker。

```mermaid
flowchart LR
    Client --> API -->|Verify identity| DSP
    API -->|Check dataset access| OPA
    OPA -->|Branch A only| API
```

最后再查缓存。现在 Alice 的查询只覆盖 A。下面这几种情况在前端应该有不同的表现。

| 场景 | 服务端行为 | 读者看到什么 |
| --- | --- | --- |
| Alice 没选分行 | 服务端限制为 A 分行 | 受理 3 笔，平均到账耗时 20 分钟 |
| 她通过调用参数传入 B | 在允许执行的查询上取 A 与 B 的交集 | 空结果，清掉旧数字 |
| 她失去了数据集权限 | 停止查询，返回 403 | 看板标题可能仍可见，数据受限 |
| OPA 超时 | 停止供数，返回 503 | 授权服务暂时不可用，可重试 |

### 实现时的权限检查

1. 登记应用负责人、租户、环境、可信来源、允许的数据源、操作、配额、保留期和支持渠道。Istio 处理入口流量、请求大小和限流。API 用 DSP 验证会话及用户委托。服务调用采用明确授予的服务权限。忽略调用方自行声明的用户身份。
2. 分别核对工作区成员、内容访问、数据集、行、列、明细、导出和管理权限。委托调用同时受应用范围和用户权限限制。数据负责人可以把授权限定在特定看板内。宿主短期会话绑定应用、用户、来源和内容，续期、登出和转岗都需要复查。
3. Git 中评审 Rego 规则，PostgreSQL 提供授权事实。API 和 Worker 通过 Core 直接调用集群内 OPA。明确拒绝返回 403。超时或无法取得有效决策时停止供数并返回 503。对隐藏列、筛选值、工具提示、下载和模型输入执行相同限制。
4. 页面筛选与强制权限取交集。仅能看 A 的人选择 B 时，允许的查询结果为空。撤销整个数据集权限则拒绝访问。对状态、取消和下载分别核对任务所有者、应用及当前授权。

### 缓存与审计

先复核权限，再决定能否使用 Redis 或合并进行中的请求。缓存键至少覆盖租户、项目、应用、有效主体或已证明等价的范围、策略和授权版本、模型与指标版本、绑定、数据快照、标准化计划、参数、选择版本、日历及时区。未验证等价性时按主体隔离。设置有效期。撤权、源变更和刷新需失效旧范围或推进缓存代次。最后一个读者取消时，才考虑终止共享的上游查询。

审计记录回答谁在何时通过哪个应用对哪个资源执行了什么操作。记录决定、策略版本、请求和任务 ID、版本、时长与结果，限制敏感信息和日志访问。血缘记录从源列到指标、看板、报告和外部应用的依赖。变更前沿血缘查影响。

<a id="files"></a>

## 6. 用 8 GiB 的 Pod 处理大文件

现在换个问题。业务人员上传了一个 100 GB 的 CSV，你的 Pod 内存上限只有 8 GiB。能跑吗？

先看查询要留下多少东西。假设只需要统计每个分行的转账受理笔数，且只有两家分行。下面这段 Python 展示了计算需要记住什么。传入的迭代器每次只给一条已经通过权限检查的记录。

```python
from collections import Counter

def count_transfers(rows):
    totals = Counter()
    for row in rows:
        totals[row["branch"]] += 1
    return totals
```

读完第一亿行时，计数器里仍然只有两个键。把 `branch` 换成唯一的 `txn_id`，同样的循环现在可能要记住一亿个键。两次扫描的文件一样大，内存需求差得很远。

所以我们要同时看输入大小和计算中间需要保留的状态。排序、跨表 JOIN、去重和窗口计算都有可能需要很大的中间结果。DuckDB 可以把部分中间结果写到临时盘，临时盘也需要配额。100 GB 是要验证的实验条件。

### 选择执行位置

企业表已经在 Hive 里时，优先让获准的企业服务或 Trino 完成过滤和分组。比如三亿行，每行约 500 字节，原始大小约 150 GB。如果最后只有 20 家分行，API 可以只收 20 行汇总。检查实际执行计划才能知道源端读了多少。

文件在 S3 时，Worker 可以直接在进程里使用 DuckDB。对写 Python 的人来说，类似于在任务函数里 `import duckdb`。Worker 从队列拿到对象引用，读文件，执行查询，把有限的结果交回去。

| 来源 | 执行方式和边界 |
| --- | --- |
| FRAME 应用 | 走获准的 FRAME 数据服务。登记生产者、可用谓词、分页、超时、认证与数据时点。GRADE 和 CIBDP Hive 的具体路径要各自验证允许与拒绝，或记录批准的排除项 |
| 获准直连 | Trino 只读查询企业已配置的目录和表。企业管理 catalog、metastore 和底层存储。协调器按数据源配额提交。PostgreSQL 和 S3 表也要逐项确认路由 |
| 文件 | 上传到获批对象存储，登记不可变版本、格式、校验和、负责人和保留期。DuckDB 在独立 Node.js Worker 中通过 `@duckdb/node-api` 执行文件分析。Excel 先按指定工作表、表头和类型解析 |

实时查询读源，缓存短期复用结果，抽取会保留数据副本。对持久抽取先批准用途、位置、负责人、血缘和保留期。PostgreSQL 持久化元数据及引用。浏览器通过受控上传路径传输分片，API 记录进度和完成状态。队列只传文件引用。

### 从 CSV 到 Parquet

假设这 150 GB 均匀分布在五年里。按年月分目录后，查一个月有机会把候选数据缩到 150 ÷ 60 = 2.5 GB。这叫**分区裁剪**。打开那个月的 Parquet 文件后，如果 100 列里只需要 2 列，就可以跳过其他列块。这叫**列裁剪**。最终读取量还要看压缩、文件布局和引擎能否识别过滤条件。

如果读取每秒 500 MB，写出每秒 100 MB，放任读取端继续跑，20 秒后就可能多积压约 8 GB。Python 里的 `Queue(maxsize=4)` 能帮你理解背压。四个位置满了，生产者就等消费者腾位置。实际还要限制每批的字节数。这个进程内的缓冲区和下一章负责跨 Pod 分发任务的队列各有用途。

### 文件处理顺序

1. Worker 在打开固定版本的对象前复核授权。校验编码、引号、空值、类型和错误记录。一个完整 CSV 先由一个 Pod 领取。带引号的换行可能跨越任意字节边界。上游提供多个完整分片时，按分片分别领取和写入，最后验证合并清单。
2. 文件可原地读取。反复扫描且获准保留抽取时，可按常用日期键写分区 Parquet。分区裁剪跳过无关目录，列裁剪只读所需列块。避免为每个高基数 ID 建目录。在源端尽早过滤、选择列和聚合，确认实际计划与扫描量。
3. 对读取、解析和写出施加背压。写入变慢时限制在途批次，缓冲满就等待。排序、高基数分组、JOIN、去重和窗口可能保留大量状态。限制线程、内存、临时盘、运行时间、返回行数和字节数，给进程的其他分配留余量。
4. 每次尝试写独立的临时路径。核对文件校验和、行数、失败记录、控制合计和结构。增量刷新要固定时间窗、按业务键和版本去重、处理迟到更新。事务内校验当前尝试并切换清单引用及水位。失败时保留最后一次完整状态，按策略标明过期，清理孤立文件。

<a id="jobs"></a>

## 7. Worker 重启后的那份任务

假设用户在 09:00 提交文件转换。API 进程刚返回 202 就重启了。只要任务还保存在 API 的内存中，Kubernetes 就算拉起了一个完全健康的新 Pod，也不知道用户刚才提交过什么。

所以返回 202 之前，API 必须先把任务可靠地交出去。

```mermaid
flowchart LR
    API -->|Commit job| PG[(PostgreSQL)]
    PG -->|Committed| API
```

如果写任务成功、写队列失败，用户会看到一条永远无人处理的记录。理想情况是两次写入共用一个事务。做不到时，在写任务的同一事务里留下一条“待发送”的记录，这张表叫 outbox。另一个进程按这条记录补发消息。即使补发两次，稳定的任务键也让消费者能认出同一个任务。

```mermaid
flowchart LR
    API -->|Commit job| PG[(PostgreSQL)]
    PG -->|Committed| API
    Worker -->|Claim job| PG
    PG -->|Job ID and lease| Worker
```

### 一份任务，两次执行

09:01，Pod A 领走任务 42。数据库把它记为第 1 次尝试。Pod A 定期续租，表示自己还在处理这个任务。

09:05，Pod A 和数据库断开连接。它可能已经退出，也可能还在写文件。租约到期后，Pod B 接手同一个任务 42，获得第 2 次尝试的执行权。它复核授权，再从固定版本的输入文件重新开始。

09:08，Pod A 恢复连接，抢先写完了。能不能发布？看下面这条示意 SQL。两次尝试各写一个私有目录，最终只更新一条指向结果清单的记录。

```sql
UPDATE jobs
SET status = 'SUCCEEDED', result_ref = $1
WHERE tenant_id = $2 AND project_id = $3 AND job_id = $4
  AND active_attempt_id = $5 AND status = 'RUNNING'
  AND lease_expires_at > clock_timestamp()
RETURNING job_id;
```

A 提交的是 1，数据库里写的是 2，更新零行。A 的文件留待清理。B 仍需通过数据校验、授权检查和上面的条件才能发布。用户轮询的始终是任务 42。

这里有两个不同的重复问题。客户端没收到 202，再次提交时靠幂等键找回任务 42。Worker 失联引发重复执行时，靠尝试编号决定谁能发布。邮件已经送达，发送进程却没来得及记账，还需要下游回执和投递去重。

### 任务接口与队列

使用 PostgreSQL 持久化任务及当前尝试。pg-boss 是队列候选。Worker 有空位时主动领取任务。Kubernetes 调度 Pod，队列协调任务归属。导入和查询分队列，防止交互查询排在大量导入之后。后续可增加 `data-refresh`、`report-render` 和 `ai-task`。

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

| 场景 | 实现规则 |
| --- | --- |
| 提交 | 任务包含租户、应用、主体引用、类型、输入版本、参数摘要和跟踪 ID。先验证 Prisma 与 pg-boss 能否共享事务。若不能，事务内写 job 和 outbox，由转发进程按稳定键去重入队。提交成功才返回 202 |
| 重试提交 | 唯一范围包括租户、应用、有效主体和幂等键。比对请求摘要，相同则返回原任务，不同则报冲突 |
| 并发领取 | 短事务中锁定可用任务并更新状态。可用 `FOR UPDATE SKIP LOCKED` 理解其语义。提交后通过租约续期。执行期间释放数据库行锁 |
| Pod 消失 | 租约过期后在重试上限内重新入队。保留 job ID，每次使用新的 attempt ID。当前尝试且租约有效才可提交。更新影响 0 行时丢弃迟到结果 |
| 取消与到期 | 区分请求中、已取消、不支持和已完成。向引擎传播取消并处理完成竞争。对有权用户可返回 410 表示产物已过期。重试耗尽时记录失败原因和人工处置入口 |
| 外部副作用 | 用调度批次、接收人和渠道去重，核对回执。重试前检查已发送状态和当前权限。任务重试本身无法保证邮件只发送一次 |

<a id="ops"></a>

## 8. 给哪个 Deployment 扩容

你在监控里看到 100 个文件任务排队，CPU 却只有 15%。先看最老的任务等了多久，再看 Worker 正在等什么。它们可能全在等 S3 读取。如果 S3 只允许 3 个并发请求，增加到 20 个 Pod 也只能有 3 个在读。

再换一种情况。来了 10 个独立文件，数据源有余量，当前只有两个可用的执行位。这次扩容就有意义。一个执行位代表同时处理一份重任务的能力。它和 Pod 数量是否相等，取决于每个 Pod 允许的并发。

### 三个镜像，四个应用 Deployment

API 主要花时间在鉴权、查定义和提交任务。文件转换还要占用 CPU、内存和临时盘。把它们分开部署，文件任务耗尽自己的内存时，其他用户仍有机会正常保存草稿。

导入任务和交互查询使用同一个 Worker 镜像。一个 Deployment 设置 `WORKER_QUEUES=file-import,file-profile`，另一个设置 `WORKER_QUEUES=file-query`。这样就能分别给两种任务预留容量。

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

| Deployment | 初始实验副本 | 主要信号 |
| --- | ---: | --- |
| `canvas-web` | 2 | 请求量、错误率、首屏耗时 |
| `canvas-api` | 2 | 在途请求、P95、CPU、数据库连接饱和度 |
| `canvas-file-import` | 1 | `file-import,file-profile` 的最老等待时间、磁盘与写出速率 |
| `canvas-file-query` | 2 | `file-query` 的交互等待、运行数、内存与读吞吐 |
| OPA 服务 | 2 | 决策延迟、策略版本、就绪与拒绝数。单独管理策略镜像或规则包 |

### 扩缩容

先固定三个文件 Pod 测量，每个 Pod 同时运行一个重任务。可以试用 4 核、8 GiB 内存上限、30 GiB 临时盘，DuckDB 最多 4 个线程，内存预算约 5 GB，临时目录 `/scratch/duckdb` 预算约 20 GB。它们是实验输入。按进程峰值和实际单位核算余量。

生产可评估 KEDA 配合 HPA。针对每个池独立设上下限。单池 2 至 20 个副本仅供试算。根据等待时间、就绪和运行任务、空闲槽位、租户及上游余量决定新增容量。上游已限流时继续排队或按限额拒绝并提示重试。缩容先停止领取，收到 SIGTERM 后在宽限期内完成或安全交还租约。

```text
admit_now = min(ready_independent_jobs, free_local_slots, free_tenant_slots, free_source_slots)
target_slots = ceil(arrivals_per_hour * hours_per_job / target_utilization)
ceil(10 * 0.5 / 0.70) = 8
```

每小时 10 个任务、每个平均半小时，需要 5 个持续忙碌的执行位。按 70% 目标利用率估算需 8 个。若源端仅允许 3 个并发读，多出的 Pod 仍要等待。对不同文件大小分别测量，并在共享 I/O 下重测。Trino 使用独立资源组和集群容量策略。

### 排障与恢复

按应用、工作负载和数据源分解入口、鉴权、排队、执行、读取、渲染和投递时间。P95 表示 95% 的观测值在该时长以内。分开记录 202 延迟、队列年龄、完成时间、扫描量、缓存冷热、outbox 延迟、连接池、重试次数和过期清理。用 trace ID 串联脱敏日志。

队列增长时先检查独立可执行任务数、最老等待、内存、临时盘和上游配额。API 变慢时查共享连接池和入口配额。恢复演练覆盖 API、OPA 和 Worker 副本丢失、数据库恢复、缓存重建、待执行作业对账和凭据轮换。服务负责人确认恢复时限（RTO）、容许数据损失窗口（RPO）和撤权时限。

<a id="repo"></a>

## 9. 把一次改动放进 Monorepo

假设运营负责人想把「平均到账耗时」改成「受理至到账平均用时」。按第 2 章的设计，模型作者修改显示名称，发布经过审核的配置就可以了。指标 ID 仍是 `avg_credit_min`，图表继续读取同一列。

现在运营想看「95% 的转账在多少分钟内到账」。他们确认只统计已到账的转账，需要计算到账耗时的第 95 百分位。当前编译器只会算平均值和计数，这次就要改代码了。先顺着一次请求找位置。

| 改动 | 到哪里找 | 需要确认什么 |
| --- | --- | --- |
| 在已有指标列表里选择新指标 | `apps/web` | 如果只是目录多了一项，现有字段面板就能画出来。新增公式编辑控件时才需要改界面 |
| 让编辑器提交新的公式操作 | `packages/contracts` | 如果公共公式 Schema 增加操作，更新校验和类型。只按指标 ID 发起的查询仍可沿用原结构 |
| 约定百分位算法 | `packages/core` | 明确连续插值还是离散取值、如何处理空值和分组。验证执行路径是否支持同一算法 |
| 接收请求 | `apps/api` | 复用字段权限与模型解析。对不支持的组合返回具体原因 |
| 在文件上执行 | `apps/worker` | 核对 DuckDB 的结果与参考值，检查资源限制。只有执行逻辑变化时才需要修改 Worker 代码 |

这也是为什么一个仓库里有五个 npm 项目，却只需要三个镜像。Web、API、Worker 各有一个启动进程。Contracts 和 Core 在应用构建时作为依赖安装。你不会为一个类型定义单独起一个 Pod。

### 目录与依赖

五个目录分别执行 npm 安装、测试和构建。Jenkins 根配置编排子项目。根目录无需统一的 npm 安装、工作区链接或任务编排工具。各项目独立提交锁文件，使用公司批准的 Node.js、npm 和 Registry 配置。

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

每个子项目都有 `.cicd/jenkins_config.yml`、`package.json`、`package-lock.json`、`tsconfig.json` 和 `src/`。三个应用各有独立 Dockerfile。示例、测试和工具目录按需建立。目录树是规划，花括号列出同级目录。

| 项目 | 内部目录与职责 | 交付物 |
| --- | --- | --- |
| `web` | `app/` 管登录、工作区、项目和管理页面。`features/` 管模型编辑、字段面板、图表、画布编辑和查看。`lib/api-client/` 封装 HTTP | `canvas-web` 镜像 |
| `api` | `auth/` 校验 DSP 和会话。`modules/` 按身份、应用、项目成员、数据源、模型、指标、查询、上传、看板和任务分路由。负责 OpenAPI、校验和响应 | `canvas-api` 镜像 |
| `worker` | `consumers/` 处理导入、查询、数据概况和刷新。`duckdb/` 持有本地引擎和原生依赖。`runtime/` 管资源、健康检查、停机和清理 | `canvas-worker` 镜像 |
| `contracts` | 身份、数据集、模型、指标、QuerySpec、QueryResult、组件、看板、任务和错误的公共类型与运行时 Schema。只依赖浏览器可用的库 | Nexus 包 `@hsbc/canvas-contracts` |
| `core` | 后端共用的元数据访问、授权、规划、执行协调和基础设施。提供明确的子路径导出 | Nexus 包 `@hsbc/canvas-core` |

图中箭头指向当前项目通过 npm 引用的包。Web 通过 HTTP 调用 API。API 和 Worker 通过任务契约协作。

```mermaid
flowchart TD
    Web[apps/web] --> Contracts[packages/contracts]
    API[apps/api] --> Contracts
    Worker[apps/worker] --> Contracts
    API --> Core[packages/core]
    Worker --> Core
    Core --> Contracts
```

### Core 内部分工

| 目录 | 责任边界 |
| --- | --- |
| `prisma/`、`src/database/`、`src/config/` | 维护 Schema、迁移、连接与环境变量校验。用一次独立迁移步骤升级数据库 |
| `src/catalog/`、`src/dashboard/` | 数据源、字段、血缘、组件定义、草稿、发布、个人视图 |
| `src/semantic/` | 模型解析、指标版本、公式树、函数签名和校验 |
| `src/query/planner/` | 纯计算。接收已解析模型、请求和授权限制，输出带类型的逻辑计划。外部 I/O 由调用方完成 |
| `src/query/engine/` | 选执行路径，管理并发、缓存、取消、结果标准化及任务提交 |
| `src/query/compiler/`、`src/connectors/` | 编译受信操作，适配 Trino 和 FRAME。文件计划通过队列交给 Worker 内的 DuckDB |
| `src/authorization/`、`audit/`、`observability/` | 共用 OPA 决策格式、审计、日志、指标与追踪 |
| `src/cache/`、`queue/`、`storage/` | 封装 Redis、持久队列和对象存储 |

只从包的公开入口导入，如 `@hsbc/canvas-core/semantic` 和 `@hsbc/canvas-core/query`。构建输出应包含 JS、类型声明和所需 Prisma 资源。检查 `exports`、`files`、生成客户端及运行镜像的平台兼容性。跨目录相对路径和编译器别名无法替代实际发布的依赖。

<a id="ci"></a>

## 10. 一次提交的构建过程

你在同一个 Git 提交里改了 Contracts 和 Core。打开 Jenkins，Core 的构建日志却显示它还在使用旧的契约。先检查它实际安装了哪个版本。

公司使用普通 npm。每个子项目单独安装依赖，没有 pnpm 或 npm workspaces 提供的本地链接。即使两个目录在同一个仓库，Core 执行 `npm ci` 时，仍然按自己的清单和锁文件去 Nexus 解析 Contracts。

所以第 9 章那张图和下面这张图的箭头方向正好相反。看代码时，Core 引用 Contracts。看构建时，Contracts 得先发布，Core 才能安装它。Web 只依赖 Contracts，所以它可以和 Core 同时开始。

### All-in-One Chain

根目录 `.cicd/jenkins_config.yml` 定义依赖图。两个库按内部示例使用 `BasicNpmPipelineBehavior` 发布，三个应用使用 `ScriptOnlyNpmPipelineBehavior` 构建镜像。`@hsbc` 是示例 scope。接入前向 CI 维护人核对可用 scope、模板版本、输出变量、受保护分支和 PR 发布规则。以下为构建依赖，箭头从产物指向消费者。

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

1. 从同一 Git 提交构建 `contracts`。验证 Schema、编译声明和包内容。发布不可覆盖的版本，确认 Nexus 可读后输出 `contractsVersion`。
2. 并行构建 `core` 与 `web`。两者都注入同一个确切的 `contractsVersion`。Core 通过测试后发布并输出 `coreVersion`。
3. 并行构建 `api` 与 `worker`。为每个项目直接注入两个版本。检查 Core 对 Contracts 的依赖与应用一致。
4. 每个应用使用自己的构建上下文。通过临时注入的 Nexus 凭据安装依赖。保留最小运行产物，避免将认证文件打进镜像。用同一组镜像做跨服务测试。
5. 记录 Git SHA、两个包版本、各有效锁文件、镜像摘要、迁移版本和策略版本。发布时提升同一批产物。回退前确认数据库和排队中的任务仍可被目标版本读取。

以下为 API 和 Worker 的依赖片段。示例中特意使用不同版本号，消费者以两个上游输出为准。

```json
{
  "dependencies": {
    "@hsbc/canvas-contracts": "1.0.125",
    "@hsbc/canvas-core": "1.0.87"
  }
}
```

### 锁文件与测试

当依赖精确版本从 1.0.0 改为 1.0.1，而锁文件仍记录旧版本，`npm ci` 会拒绝安装。用本地 tarball 和 npm 11.6.1 已复现。公司 Jenkins 的转换器是否同步锁文件仍需验证。

- 如果 Chain 已同步清单和锁文件，直接执行 `npm ci`。
- 如果只替换 `package.json`，在隔离构建目录先运行 `npm install --package-lock-only --ignore-scripts`。核对锁文件差异、Nexus 地址、完整性和预期依赖树，再执行 `npm ci`。出现无关升级就停止构建。若模板先自动安装，需将同步动作前移至模板允许的安装前步骤。
- 如果模板使用 `test.enabled: false` 跳过内置 Jest，显式增加 Vitest 或 Node 测试步骤。让失败阻止发布。核对模板是否对脚本和 Docker 阶段传递非零退出码。

### 本地联调

在已实现对应脚本的子项目内执行以下命令。使用与 CI 一致的 npm 配置和已发布依赖。先构建 Contracts，再构建 Core，最后启动三个应用。

```sh
npm ci
npm test
npm run build
```

应用开发用 `npm run dev`。快速联调可在已编译的库目录运行 `npm link`，然后在消费方执行 `npm link @hsbc/canvas-core`。重装依赖后检查链接。验证发布包时，在库目录用 `npm pack --dry-run` 检查内容，再运行 `npm pack`。在临时消费项目中安装 tarball，确保所有内部依赖在 Nexus 或实验环境可解析。提交前清除本地路径依赖。独立客户端只能使用公开契约。

<a id="delivery"></a>

## 11. 从一张图到一次发布

### 读者看到哪一版

假设支付运营门户正在展示第 2 版看板。作者打开编辑器，把柱状图改成表格，自动保存成第 3 版草稿。此时读者刷新页面，仍然看到第 2 版柱状图。直到发布操作把当前版本指针切到第 3 版，门户才会显示表格。

另一个作者手里还有更早的草稿。他保存时带上读取时拿到的 ETag，API 通过 `If-Match` 发现版本不一致，拒绝覆盖。这里保护的是作者的改动。第 7 章的 attempt ID 保护的是 Worker 发布的结果。两处都要在写入那一刻确认自己仍有权更新目标。

如果回退到第 2 版，柱状图会回来。第 1 章的第 3 笔转账如果已经到账，平均值仍可能是 30 分钟。要重现更新前的 20 分钟，还得找到当时获准保留的数据快照。

### 同一份报告的两位接收人

Bob 订阅了每周报告，并把 Alice 加入接收人。如果系统直接把 Bob 的 PDF 发给 Alice，等于把 B 分行的数据也发给了她。文件生成以后，再去网页上隐藏一行已经来不及了。

调度器要记住模板、页面顺序、筛选、数据版本和收件人。生成文件前先确定每个收件人的数据范围。发送前再次检查。Alice 的范围如果缩小，就重新生成或停止交付。链接可以过期，已下载的副本无法靠撤权收回。

### 代理发起的请求

Alice 问 AI「全行哪家分行的转账平均到账最慢？」代理只能查询 A 分行。它可以解释 A 的 20 分钟是怎么算的，同时说明自己看不到其他分行，无法给出全行排名。M1 可以先用脚本充当代理，分别用 Alice 和 Bob 的委托请求同一指标，再比较普通 API 的结果。这个测试不需要接入真实模型。

### 开发与验收速查

- **看板。** 保存组件的稳定 ID、QuerySpec、布局和展示映射。草稿支持自动保存、撤销与版本冲突处理。发布只切换到已验证修订。个人筛选保存在私有覆盖记录中。字段删除后提示修复。回退时重新检查模型兼容性及当前授权。
- **宿主与协作。** 直接 API 消费者可自己绘图。需要现成界面时验证薄 JS 或 React SDK 与 iframe，检查来源、版本、退出和续期。允许的宿主通过配置切换看板。提取共享展示运行时供 Web、SDK 和报告使用。CLI 的 diff、apply 和 publish 复用写入授权与版本校验。评论锚定修订和组件。多人编辑比较 Yjs 和服务端顺序操作，测试同字段冲突、删除竞争及断线重连。
- **报告与订阅。** 固定模板、页面顺序、内容版本、筛选和数据时点。按接收人授权生成文件，交付时再检查。缩权后重算或停止投递。链接有有效期，已下载副本无法收回。验证 PDF、图片和 PowerPoint 分页与布局。区分原始 CSV 或 XLSX 与保留类型、层级、小计和状态含义的格式化 XLSX。告警记录窗口与阈值变化。事件接口校验签名、去重、重试并限制目的地。
- **AI。** 管理员控制功能、允许的模型、外发、脱敏、保留期和停用。代理只能使用获准目录和工具。每次调用披露最少信息，异步恢复时复核委托。模型提议 QuerySpec，Canvas 计算，用户检查依据并确认草稿后再保存。发布和导出单独鉴权。证据记录模型版本、工具、授权决定、结果引用与人工操作。数值变化需要数据支持，因果解释需要额外证据。
- **拆分时机。** M2 出现跨端复用时提取图表和看板运行时。M3 可为报告渲染、调度、SDK 和 CLI 建项目。M4 按模型配额和凭据隔离需求考虑 AI Worker。流式订阅、写回、原生移动端、外部执行扩展及故事视图按各自条款另行审批。新项目沿用独立 npm 与 Chain 规则。

| 阶段 | 交付证据 |
| --- | --- |
| M1 平台基础 | FRAME 应用和独立非 FRAME 客户端凭公开契约完成身份验证、数据发现、创建、重开和渲染。验证拒绝、撤权、队列恢复和隔离。用小样本验证防重复聚合、关联筛选、嵌入和代理授权 |
| M2 自助分析 | 真实作者使用共享指标、公式、透视表、跨页筛选、响应式布局和下钻，核对业务结果 |
| M3 报告与集成 | 在独立宿主安装 SDK，验证组合报告、格式化导出、权限投递、版本替换和协作 |
| M4 业务试点 | 用同一个真实业务项目从数据批准走到宿主嵌入。验收获准 AI、功能缺口与跨业务配置 |
| M5 生产上线 | 安全、容量、无障碍、恢复、可重复部署、运维交接与回退演练通过审批 |

### M1 实施顺序

1. 固定公共 Schema、OpenAPI、错误与版本策略。用独立进程和 Python 客户端回放精确小数、空值和不兼容版本。
2. 建立项目、应用身份、DSP 委托、OPA 和审计。验证直接服务身份、伪造用户头、跨租户 ID、转岗及停用。
3. 绑定一个批准的数据集和基础指标，先跑通一张柱状图。验证两种可见范围、相同权限结果一致、热缓存撤权、过期下载和 ETag 冲突。
4. 接入受控执行路径及持久任务。测试重复提交、Pod 消失、迟到结果、取消竞争、损坏文件和刷新失败。重任务运行中同时保存草稿并打开看板。
5. 用已发布包和隔离测试环境验证独立客户端。归档请求、预期结果、实际结果、版本和 trace ID。仅记录脱敏证据。

### 需求索引与待确认项

- M1 架构核对表列出 13 条主要 BR。身份与接入为 BR-068、085、116，来源为 BR-001、002、003、099，字段与内容为 BR-009、010、091，管理与共享为 BR-069、093，任务为 BR-097。直接 API、文档和嵌入同时参考 BR-115、117、056、096。
- 数据关系、指标与粒度见 BR-005、006、011、032 至 037、098、120。报表与订阅见 BR-057 至 060、086 至 089。AI 见 BR-063 至 067。完整需求与启用条件以原文为准。
- NFR-001 至 008 覆盖正确性、时延、规模、隔离、新鲜度与恢复。NFR-009 至 018 覆盖授权、安全、无障碍、设备、AI 和扩展。NFR-019 至 032 覆盖观测、数据处理、交付、兼容性、工作负载和接入。
- 查询 5 到 10 秒为待评估基准。对至少 10 GB 文件和数亿行数据集定义格式、行宽、偏斜、选择率、并发、冷热、硬件与通过门槛。50 GB、100 GB 属于扩展试验。分别测首屏、查询、交互、排队、完成和报告可用时间。用两套实质不同的模型验证配置复用。
- 仍需确认首个宿主、业务负责人、参考 SQL、两组授权、真实流量、企业连接路径、DSP 委托、队列事务、CI 模板行为及生产阈值。用仓库根目录的 `node tools/canvas-board.mjs next` 和 `node tools/canvas-board.mjs show CAN-001` 查看实际进度。

### 项目资料

[需求及验收原文](../requirements/frame-canvas-technical-and-business-requirements.md) · [产品范围](product-definition.md) · [技术决策](decisions.md) · [平台架构](presentation/canvas-m1-platform-article.html) · [前端架构](presentation/canvas-m1-frontend-article.html) · [组件选型](m1-open-source-guide.md) · [项目入口](README.md)

<a id="lab"></a>

## 12. PostgreSQL 与 Python 实验

在同一目录分别保存下面两个代码块为 `semantic_model.sql` 和 `semantic_planner.py`。使用 Python 3、`psql` 和允许创建临时表的实验数据库。设置 `PGHOST`、`PGPORT`、`PGUSER`、`PGDATABASE` 后运行 `python3 semantic_planner.py`。两个会话分别模拟元数据目录和外部数据源，断开后临时表自动消失。可单独运行 `psql -X -v ON_ERROR_STOP=1 -f semantic_model.sql` 查看解析结果。

先找脚本末尾的 `if __name__ == "__main__"`。从这里往上读，只跟踪四个变量。`model` 是 PostgreSQL 解析出的字典，`request` 是前端发来的 ID，`decision` 是模拟的权限决定，`logical` 是还没翻译成 SQL 的计算步骤。脚本打印 SQL 时，对照第 3 章看 `duration` 在哪里变成了 `credit_min`。

每次只改一个条件，跑完再恢复。这样能分清是模型、授权还是数据改变了结果。

| 改动 | 应看到的结果 | 原因 |
| --- | --- | --- |
| 原样运行 | A 分行，3 笔，20 分钟 | 第 3 笔已受理，仍在处理中，耗时为空 |
| 将 `decision["branches"]` 改为 `["A", "B"]` | 多出 B 分行的 1 笔、90 分钟 | 同一计划绑定了更大的授权范围 |
| 从 `decision["fields"]` 移除 `duration` | `Metric input denied` | 指标依赖列也要通过权限检查 |
| 将 `request["version"]` 改为 4 | `Model version mismatch` | 数据集结构是第 4 版，加载的模型仍是第 3 版 |
| 将 `(3,'A','PENDING',NULL)` 改成 `(3,'A','CREDITED',50)` | A 分行，3 笔，30 分钟 | 更新这笔转账的状态和到账耗时，配置保持不变 |
| 将 `(3,'A','PENDING',NULL)` 改成 `(3,'A','PENDING',0)` | 插入时违反 `CHECK` 约束 | 处理中转账还没有最终到账耗时 |

实验把来源和数据集标识放进 `dataset_version`，用可读 ID，固定一个输入和一个分组维度，模拟 OPA 决策。它演示单次解析、权限约束和 SQL 参数绑定。正式实现还要覆盖审批历史、跨版本迁移、数据分类策略和连接器。业务数据表只用于实验。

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
