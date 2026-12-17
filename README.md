<img src="./dashboard/public/toto.svg" width="132" alt="Toto 小龟">

# Toto

[English](README.en.md) · [配置与凭据](docs/configuration.md) · [用例和扩展](docs/extensions.md) · [安全边界](SECURITY.md)

Toto 是本机使用的测试工作台。用同一份 JSON 数据驱动 HTTP 断言和 Chromium 页面检查，在浏览器里查看每一步的结果。可按需接入 AI、Jira 和 Confluence。

## 第一次运行

使用 Node.js 22.16 以上版本（建议 22 或 24 的维护版本）和 npm。在项目根目录运行以下命令。

```sh
npm ci
npx playwright install chromium
npm run build
npm start
```

打开 [本地工作台](http://127.0.0.1:4311/)。默认项目为 Demo Project，环境为 local。启动时自动创建 SQLite 数据库，未配置外部服务也可运行。Linux 缺少浏览器系统库时使用 `npx playwright install --with-deps chromium`。

1. 在「用例与数据」选择「API · 商品查询」，点击「运行用例」。本地模拟服务返回商品列表，断言 HTTP 200 且包含 Toto。
2. 选择「浏览器 · 首页标题」，点击「运行用例」。Chromium 打开本地示例页，检查 h1 包含 Toto。
3. 在「运行记录」查看状态，在「报告证据」查看每步结果。把期望文本改成 Missing 再运行，可观察断言失败。改变用例名称再点「保存用例」可另存，同名会覆盖。
4. 要测试自己的服务，请先在「集成与配置」核对当前目标，再按[配置指南](docs/configuration.md)设置目标并重启。设置目标后，所有相对路径都指向新目标，包括示例用例。

## 进阶功能

| 工作台入口 | 可验证的操作 |
|---|---|
| [项目组与环境、日志中心](docs/projects.md) | 新建项目、隔离凭据与测试记录、查看审批和操作日志 |
| [全量测试与规则](docs/batch.md) | 选择用例、冻结版本、分配并发与预算、审批、暂停与续跑、校验证据和重算质量门 |
| [检查与问题台账](docs/review.md) | AI 测试设计与草稿、产品文档检测和复查、Jira 队列和补充报告、问题跟进 |
| [Wiki 知识库](docs/knowledge.md) | 空间同步与续跑、附件缓存、短链、繁简检索 |

在默认项目打开「全量测试与规则」，输入批次名称，点击「全选」「预检」「确认并创建批次」「启动」。完成后点击「查看封存证据」和「重算质量门」。这条路径仅使用内置服务。

「用例与数据」支持通过 JSON 导入和导出目录。导入格式为 `{"cases":[...]}`，每次最多 200 条、2 MiB，仅新建用例。重名或校验失败会回滚整批，不会派发。跨项目迁移请删除目录中已有的同名示例。命令行可用 `node src/cli.js export-catalog` 和 `npm run import-catalog -- --input cases.json`。

## 运行与验证

- `npm start -- --port 4410 --ui-port 4411` 可避开被占用的端口。按 Ctrl+C 停止。一个数据目录同时只允许一个实例。
- `npm test` 执行本地测试。`npm run smoke` 在默认端口验证示例、重启恢复和界面，请先停止已启动的实例。
- `npm run check` 扫描候选发布目录。正式发布前还需人工检查数据、凭据、权属和许可证。
- `npm run build` 编译可选浏览器控件库，并将工作台静态文件校验后复制到 dashboard/dist。开发服务直接读取 dashboard/public，修改后重启。

通过[命令行与审批](docs/workflow.md)了解如何创建、审批和执行计划。已使用本地工作台的用户可直接重启，已有用例会自动获得版本号。更新同名用例需提供读取时的版本号。

本版本重新设计了配置、执行器和存储格式，不支持导入更早的企业版数据库。

## 许可证

Toto 采用 [Apache License 2.0](LICENSE)。欢迎阅读[贡献说明](CONTRIBUTING.md)。
