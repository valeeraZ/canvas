# Canvas v2

Canvas v2 面向基于获批数据制作画布的分析人员。首个业务试点将验收个人登录、分析与协作、发布，以及在宿主应用中嵌入已发布的画布。

## 项目资料

- [项目入口与交付顺序](docs/canvas-v2/README.md)
- [技术决策](docs/canvas-v2/decisions.md)与[数据契约架构草案](docs/architecture/canvas-bi-data-contracts.md)
- [项目简报 PDF](docs/canvas-v2/presentation/brief.pdf)与[交互式系统图](docs/canvas-v2/presentation/system.html)
- [发布画布和查询契约](packages/contracts/src/v2.ts)与[销售夹具](tools/test-data/canvas-v2-sales.json)

当前仓库包含 v2 项目计划、实施看板和已验收的契约。试点应用的实现进度见看板。

## 查看进度并运行验证

使用 Node.js 22.13 或更高版本。查询看板无需安装依赖。

```sh
node tools/canvas-board.mjs check
node tools/canvas-board.mjs next
```

安装开发依赖后运行契约测试、看板测试和类型检查。

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm test
corepack pnpm typecheck
```

用两个独立进程验证销售夹具的往返。

```sh
node --experimental-strip-types tools/test-data/verify-canvas-v2-sales.mjs | node --experimental-strip-types tools/test-data/verify-canvas-v2-sales.mjs -
```
