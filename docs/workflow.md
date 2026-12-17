# 命令行与执行计划

Toto 运行在单用户本机环境。用 `npm start` 启动后，在同一目录打开第二个终端。命令行复用正在运行的工作台，端口与地址应一致。服务未启动时可单独运行 `npm run db:init` 初始化并关闭实例。平时启动会自动初始化。

## 从用例到报告

1. 运行 `npm run status` 查看可用用例、版本号和计划记录。
2. 运行 `npm run plan -- --name "API · 商品查询"` 生成待审批计划，记录返回的 id。
3. 运行 `npm run approve -- --plan-id PLAN_ID --by tester`。将 PLAN_ID 替换成上一步的 id。拒绝时附加 `--reject`。
4. 运行 `npm run run -- --plan-id PLAN_ID`。返回的 id 是运行编号。这个命令提交任务后退出，退出码 0 仅表示已接收。
5. 用 `npm run report -- --run-id RUN_ID` 查询状态和步骤证据，也可在界面下载 JSON。运行中可用 `npm run cancel -- --run-id RUN_ID` 请求取消。

`npm run storage:inventory` 汇总当前项目的用例、任务、批次、缓存及未知结果数量。`npm run storage:check` 另外执行 SQLite 快速检查、外键检查、封存报告和附件缓存 SHA-256 校验。发现不一致会列出对应编号并返回非零退出码。两项操作均不清除证据。

## HTTP 与版本约束

向本机后端发送 JSON，先通过 GET /api/state 取得用例及其 _revision。POST /api/case 创建时省略版本，覆盖同名时必须传原版本。内容有变化才递增，版本冲突返回 409。此时重新读取并对比双方修改，避免直接覆盖。

只读步骤可通过 POST /api/run 直接运行。写步骤须启用 allowWrites，并按以下顺序调用。界面会分别展示保存、审批和执行结果。

| 请求 | JSON 示例 | 返回结果 |
|---|---|---|
| POST /api/plan | `{"name":"Example","_revision":1}` | 计划 id、版本、目标来源和 pending 状态 |
| POST /api/approve | `{"id":"PLAN_ID","by":"tester","decision":"approve"}` | approved 或 rejected |
| POST /api/execute | `{"id":"PLAN_ID"}` | 运行 id 和 queued 状态 |
| GET /api/plans | 无 | 计划决策及关联的运行编号 |

计划绑定已保存用例、版本、项目、环境、目标地址、写入开关以及本地适配入口文件的摘要。内容变化后重新制订计划。适配器间接依赖和外部服务版本不在摘要中。审批人是本地记录字段，无法证明身份或提供多人职责分离。

每个计划只能提交一次。进程中断后，派发中的计划保留 unknown，已创建的运行按步骤另行恢复。接到 409 或连接丢失时先检查计划、报告及目标回执。相同未确认写入会被阻止。旧格式未知写入缺乏可重建指纹，会暂停所有新写入。当前不提供自动重试或解锁。

## 跨平台复测

新模块也可以从命令行调用。工作台运行时，执行 `npm run batch -- --action list`、`npm run review -- --action list` 或 `npm run knowledge -- --action wiki.status`。需传参时增加 `--input 参数文件.json`，文件内填写操作的 input 对象。可附加 `--group 项目编号`。请勿把含项目资料的参数文件放入发布目录。

`node --test test/public/portability.test.js` 在内存中用 POSIX 路径和区分大小写的目录模拟 Linux、macOS 配置读取，检查环境变量、密钥分支和导入路径。测试不会改变宿主操作系统。完整验收应在目标系统运行 README 中的安装、构建、测试和冒烟流程。

可选 WebKit 验证先运行 `npx playwright install webkit`，设置环境变量 `TOTO_TEST_BROWSER=webkit` 后执行 `node --test test/public/dashboard.test.js`。该选项只影响工作台交互测试。实际浏览器用例默认使用 Chromium。
