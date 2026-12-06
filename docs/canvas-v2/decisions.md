# Canvas v2 技术路线

“需求”来自项目发起人。“采用”是这份计划的工程默认值，可由后续证据修订。“待验证”保留备选和决定选型的工单。变更选择时，在对应条目下追加日期、依据、证据及受影响的工单。

| 决策 | 当前选择与理由 | 哪些结果会改变选择 |
|---|---|---|
| D01 · 产品边界 · 需求 | 以 Tableau 的字段驱动分析为参照。用户能拖字段定义分组、度量、筛选和联动，也能排布组件。个人直接使用，已接入的宿主按最终用户身份嵌入。首版用同一真实业务项目贯穿两种入口。 | CAN-001 确认第一张报表的指标、已有 SQL 和使用者。CAN-017 由试点方在真实宿主验收。 |
| D02 · 服务与存储 · 采用 | 沿用 TypeScript、Next.js、Fastify 和 PostgreSQL。按身份与项目、数据授权、查询、画布、嵌入分模块。文件计算按需独立部署。PG 保存定义、版本、权限和审计。原始业务行保留在源端或文件中。暂沿用现有 Prisma 访问层。 | 单独开替换 ORM 或拆服务的票时，需要迁移收益、基线和回退办法。读取历史分支的实验结果后再评估。CAN-016/017 验证隔离与容量。 |
| D03 · 账户与宿主 · 采用项目模型，认证实现待验证 | 分开个人/团队空间、Canvas 项目、宿主应用和用户。成员角色控制项目操作，宿主注册配置身份交换与来源，短期会话限定画布和访问者。优先验证已有 Better Auth 探索和试点的企业身份提供方整合。 | CAN-003 对比复用代码、企业登录要求及个人首次登录行为。CAN-012 验证宿主身份映射、域名绑定、跨租户隔离和续期。 |
| D04 · 企业源查询 · 需求与采用 | Trino 统一只读查询企业已配置的 Hive、PostgreSQL 和 S3 表。企业负责 catalog 和 Hive metastore。Canvas 将受信字段映射和服务端授权范围编译成查询，保留 decimal 精度。独立上传文件走文件 Worker。 | CAN-008 先验证第一种真实 catalog；CAN-018 验证另两种。企业已有行列策略或身份透传方式在接入时记录，复核用户结果与参考 SQL 一致。 |
| D05 · 数据治理 · 采用 | 企业数据目录允许发现和申请。数据负责人批准指定主体、数据范围、有效期。每次查询、读缓存、下载和订阅续期均须服从有效授权；平台管理员角色与业务数据授权分开。 | CAN-007/016 验证撤权、缓存失效和已登录客户端。跨用户结果复用需要证明有效权限、数据版本及查询语义一致。 |
| D06 · 画布、SDK 和 CLI · 采用 | 以版本化定义共享布局、字段 ID、查询与视觉映射。草稿用于协作，发布生成可回退的版本。SDK 渲染发布版；CLI 的 diff、apply、publish 与 UI 走同一授权和写入服务。推荐先验证隔离式嵌入加薄 JS SDK。 | CAN-002 用样例往返确定契约；CAN-013 用包产物接入一个独立宿主。如试点必须深度注入宿主组件，再对比原生 React 嵌入所需的版本和样式约束。 |
| D07 · 免费 UI · 需求，组件待验证 | 管理界面用 shadcn 风格。编辑器先比较现有 dnd-kit/Recharts 与 React Grid Layout、Apache ECharts，以拖字段、键盘操作、响应式布局、交互和商用许可决定取舍。 | CAN-010 记录候选的版本、许可证、开发量与同场景结果。核心编辑或嵌入能力如依赖商业组件则淘汰该候选。 |
| D08 · 多人协作 · 待验证 | 在同一草稿比较 Yjs 共享文档与服务端顺序操作。服务端负责权限和发布快照。定义不同组件并改、同字段竞争、删除后被编辑、断线重连四种行为。 | CAN-014 通过双浏览器复现并记录收敛和操作延迟；CAN-015 验证 CLI 与在线编辑并存。选型在试验后记录。 |
| D09 · 项目私有源与实时流 · 待验证 | 默认由项目后端通过只读接口供数，或由企业批准的私有连接器提供。浏览器 SDK 持有短期访问身份。定义实时显示的新鲜度、断线和慢消费者语义。协作房间与数据订阅分别鉴权和限流。 | CAN-019 确认数据驻留与网络方向。如项目网络仅允许出站，比较项目侧出站连接与预聚合推送。CAN-020 用源端事件时间对比轮询和推送。 |
| D10 · 高流量 · 采用负载治理，数值待试点 | 分开测发布页读取、查询扇出、编辑广播和 Live 订阅。缓存不可变发布定义；查询合并、权限分区缓存、配额、取消和 Trino 资源组保护共享源。 | CAN-001 提供峰值、P95、可接受错误率和新鲜度。每票先用同机器同数据记录基线；CAN-017 按约定数值决定是否通过。压测记录含并发、持续时间、冷热比例和源端执行数。 |

## D11 · 新服务的语言选择 · 2026-12-06

根据项目发起人的语言偏好，Canvas 默认采用 Node.js 和 TypeScript。Web UI、浏览器 SDK、业务 API 和产品 CLI 可以共用契约包。看板使用 Node.js 标准库，测试使用内置测试运行器。Trino 继续执行企业数据的联合查询。

Go 是独立服务的候选。例如 CAN-021 的大文件解析如果受 CPU 或内存限制，可以用同一输入、相同容器资源对比 Node 和 Go Worker。CAN-020 的流服务若达不到连接数或事件延迟目标，先定位背压、上游读取和网络开销，再决定是否引入 Go。跨语言服务沿用版本化消息与查询结果契约。

Python 仅用于必需的 Python 专属 SDK 或算法库，并将该依赖封装在独立服务内。采用前在对应工单记录所需能力、Node.js 和 Go 的替代方案及不适用原因。性能结论使用业务负载下的吞吐、P95 和峰值内存。

## D12 · File worker 采用 DuckDB · 2026-12-07

在独立 Node.js File worker 内通过 `@duckdb/node-api` 嵌入 DuckDB。对于项目上传的 Parquet，Worker 按受信的数据集绑定取得固定版本的对象，用 `read_parquet` 执行字段投影、授权过滤和聚合，将有界结果映射为公共 QueryResult。CSV 使用已登记的列类型和解析选项；Excel 按指定工作表解析后交给同一聚合路径。保留原文件，首版无需把每次上传永久转换为 Parquet。

企业 catalog 中的 Hive 表继续走 Trino，包括底层存储为 Parquet 的表。实时订阅继续由流连接器处理。API 只接收结构化 QuerySpec；源路径、SQL 标识符、对象凭据和扩展由服务端控制。Worker 按任务限制并发、线程、内存和临时磁盘，取消后清理资源。

验证：用 DuckDB v2.0.1 的 Node 客户端生成包含八笔订单的 Parquet，再按日期和地区范围过滤、按月和地区求和。结果为十月 North 200.00、South 90.00，十一月 North 150.00、South 120.00，与架构文章的四组金额一致。此验证覆盖本地文件和十进制聚合。S3 版本读取、任务取消和容器内负载测试由 CAN-021 验收。[DuckDB Node 客户端](https://duckdb.org/docs/stable/clients/node_neo/overview.html) · [DuckDB Parquet 查询](https://duckdb.org/docs/stable/data/parquet/overview.html)

## 选型依据

- 字段、维度与度量指导分析编辑器的交互设计。 [Tableau 的字段语义](https://help.tableau.com/current/pro/desktop/en-us/datafields_typesandroles.htm)
- Hive connector 需要表元数据和底层存储；PostgreSQL 另有专用 connector。资源组可限制并发和排队。 [Trino Hive](https://trino.io/docs/current/connector/hive.html) · [Trino PostgreSQL](https://trino.io/docs/current/connector/postgresql.html) · [Trino 资源组](https://trino.io/docs/current/admin/resource-groups.html)
- 宿主后端换取短时令牌、按查看者收窄数据范围，可参考 Superset。 [Superset 嵌入](https://superset.apache.org/user-docs/using-superset/embedding/)
- 画布编辑和管理界面分选组件，原型用各项目的开源发行版。 [shadcn/ui](https://github.com/shadcn-ui/ui) · [React Grid Layout](https://github.com/react-grid-layout/react-grid-layout) · [Apache ECharts](https://github.com/apache/echarts)
- Yjs 提供并发共享数据结构；Grafana Live 展示向前端面板推送业务事件的方式。 [Yjs](https://docs.yjs.dev/) · [Grafana Live](https://grafana.com/docs/grafana/latest/setup-grafana/set-up-grafana-live/)

## 与旧项目衔接

在 v2 主分支实现契约和业务功能。复用编辑、上传或嵌入代码前，从旧版提交 `8744138` 取出候选实现并复核。试点前确认旧画布及数据集是否需要迁入。需要时先导出代表性样本，开迁移票，验证字段映射、发布版本、授权和回退，再安排切换。旧架构草案中的存储边界和精度样例可用作测试输入。[架构草案](../architecture/canvas-bi-data-contracts.md)
