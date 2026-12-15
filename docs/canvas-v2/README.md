# Canvas v2 项目入口

新版 Canvas 让分析人员直接登录，基于获批数据制作画布，与同事或 coding agent 协作，并把已发布版本嵌入业务应用。用户已选定首版的验收方式：“两者一起，以一个真实业务项目从分析到嵌入的闭环验收”。个人直接使用 Canvas；宿主应用嵌入时才需要 onboarding。

[Canvas v2 产品定义](product-definition.md) 说明领导层需求下的平台范围、现有试点与五个交付里程碑的关系，以及生产验收所需的证据。

## 在新对话中继续

打开本仓库，运行以下命令。看板使用 Node.js 内置模块，支持 Node 22 LTS（22.13 起）和 Node 24 LTS，无需安装 npm 包。查询进度无需启动产品服务。

```sh
node tools/canvas-board.mjs check
node tools/canvas-board.mjs next
node tools/canvas-board.mjs list
```

`next` 先列已有工作和外部阻塞，再按试点优先级列出依赖已完成的工单。接手进行中的任务时先 `show`，读取上一条记录指定的代码位置、验证结果和下一步。各工单按依赖图推进，编号只用于定位。试点输入不足时继续独立就绪的技术工单。

可以把下面一句话直接发给新对话：

> 继续 Canvas v2。读项目入口，运行看板 check 和 next，接续已有实施记录，或领取第一张可执行的试点工单。按工单的验收方法实现和验证，结束时写回证据与下一步。

本机 pstack 的 `multi-phase-plan` 和 `sequence-verifiable-units` 用于按独立证据拆票。用 `session-pickup` 接续时，pstack 的本机 checkpoint 定位上次交接，Git 看板给出之后的最新状态。在其他机器可直接通过本页和命令恢复。看板自身的回归测试命令为 `node --test tools/tests/test-canvas-board.mjs`；测试在临时目录运行。

## 工作分别记在哪里

| 内容 | 权威记录 | 更新时机 |
|---|---|---|
| Feature、用户结果、里程碑、Ticket、依赖、实现范围、验收 | [backlog.json](backlog.json)，通过 `list` 和 `show` 阅读 | 新增需求、拆票或调整范围 |
| 实现记录、当前状态、阻塞与交接 | [implementation](implementation/)，通过看板命令写入 | 开工、取得进展、外部阻塞、验收 |
| 技术路线、理由、备选、验证工单 | [技术决策](decisions.md) | 选型变化或实验产生结论 |
| 现有实现与技术输入 | 本仓库运行代码；[现有架构草案](../architecture/canvas-bi-data-contracts.md) | 引用已有成果前核对代码与工作树 |

初始化时产品基线为主分支 `8744138`。已有 CSV、编辑器、共享和 SDK 代码可作为复用候选。Better Auth 的探索位于本机 `.worktrees/codex-open-source-auth-workspace`。历史工作树与未提交架构材料在其他 clone 中可能不存在。v2 工单完成情况以本看板的实际验收证据计算。

## 交付顺序

| 阶段 | 工单及关联 | 可见结果 |
|---|---|---|
| 启动 | CAN-001 取得试点证据；CAN-002 契约与 CAN-003 登录均可独立从主干开始 | 有真实项目验收依据；开发者可先用脱敏夹具验证契约，个人可创建项目 |
| 项目与数据 | CAN-004 成员，CAN-005 平台管理；CAN-006、007、008 依次完成登记、审批、Trino 查询 | 两种身份在同一数据集得到各自允许的结果 |
| 编辑与发布 | CAN-009 草稿发布；CAN-010 依赖查询和发布，CAN-011 增加联动 | 分析师从空画布拖出维度和指标，预览与发布可对账 |
| 接入与协作 | CAN-012、013 完成宿主和 SDK；CAN-014、015 完成协作和 CLI；CAN-016 完成查询隔离 | 在独立宿主安装打包后的 SDK；两位编辑者与 CLI 可安全修改草稿 |
| 试点上线验收 | CAN-017 汇合上述链路，依赖完整清单见工单 | 业务负责人用真实项目复核发布、回退、权限、对账与峰值负载 |
| 扩展 | CAN-018 企业 PostgreSQL 与 S3 表、CAN-019 私有数据接口、CAN-020 Live、CAN-021 文件分析 | 每类数据接入分别通过相同权限和结果契约验收 |

扩展是排期建议。若首个宿主依赖私有数据或实时流，把对应票改为 `pilot`，并加入 CAN-017 的依赖；原需求持续保留。真实项目、业务口径、容量目标及上线审批人由 CAN-001 补齐。

## 管理工单

一个 feature 描述一个用户结果；一张 ticket 对应一个可独立验收的变化，通常对应一个 PR。每张票的 `scope` 列出预计文件范围，`change` 定义交付，`unit`、`live`、`perf` 列出三类检查。`list` 按工单状态自动汇总 feature 进度。

1. 用 `show` 核对目标和依赖。在主工作目录领取，记录负责人、实现分支或工作树、第一步。并行对话共用此看板目录，在各自代码工作树实现。不同 clone 的领取需要先同步 Git。
2. 实现中用 `note` 写入改动位置、已运行的验证和下一步。遇到外部依赖用 `block` 写明缺什么、谁能提供、拿到后怎样恢复。恢复时用 `resume`。新对话接手可在 `note` 或 `resume` 时用 `--owner` 更新负责人并记录工作树。
3. 完成时用 `done` 填写实测的 unit、live、perf 结果，引用测试命令、提交、PR 或可访问的验收记录。涉及交互的票在合并前记录用户审阅结果。现场验证或必要评审尚缺时，保留 active 或 blocked。看板校验字段和依赖，证据内容由提交者和审阅者复核。
4. 记录应和实现一起进入版本控制。如果使用不同工作树，把工单号写入实现提交，在主看板记录对应提交或 PR。记录中只存脱敏数据与资料位置。

以下是命令格式。占位内容应替换成实际结果。

```sh
node tools/canvas-board.mjs show CAN-002
node tools/canvas-board.mjs start CAN-002 --owner '<负责人>' '工作树、分支和第一步'
node tools/canvas-board.mjs note CAN-002 '已改文件；验证命令及结果；下一步'
node tools/canvas-board.mjs block CAN-002 '阻塞原因、所需输入、恢复条件'
node tools/canvas-board.mjs resume CAN-002 '收到的输入与下一步'
node tools/canvas-board.mjs done CAN-002 '交付提交或证据位置' --unit '命令和结果' --live '真实入口和观察结果' --perf '基线、实测和结论'
```

新增 feature 时在 `backlog.json` 分配新的 F 编号和用户结果，新增 ticket 时在所属 feature 下沿用现有字段并分配未使用的 CAN 编号。写清前置 ticket 和三个可观察的验收条件，运行 `check`。它会拒绝重复编号、缺失引用、循环依赖和非法状态。已开工的 ticket 保留编号与历史；验收后出现新需求或回归，另开关联票。
