# canvas

Canvas is a multi-tenant BI platform designed for embedded analytics.

新版 Canvas 的产品范围、技术决策、工单看板和对话交接见 [Canvas v2 项目入口](docs/canvas-v2/README.md)。

## Workspace

- `apps/backend`: API and worker runtime for the backend modular monolith.
- `apps/web`: tenant and operator web surfaces.
- `packages/*`: shared contracts, infra adapters, and common utilities.
- `infra/*`: deployment artifacts and environment definitions.
