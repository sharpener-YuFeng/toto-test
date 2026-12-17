# 贡献指南

Wiki 的繁简检索使用 opencc-js。该依赖声明 MIT AND Apache-2.0，再分发时请一并核对其 LICENSE、LICENSES 和 THIRD_PARTY_LICENSES.md。

请使用合成数据和本地模拟服务。提交前执行 README 中的构建、测试、冒烟验证和发布检查。说明受影响行为、验证环境、失败路径和未验证项。涉及异步任务需覆盖取消、重复请求和重启恢复。

Toto 采用 [Apache-2.0](LICENSE)。请确保有权按此许可提交贡献。锁定的 Playwright、Playwright Core、Playwright Test 和 TypeScript 标注 Apache-2.0，Node 类型和 undici-types 标注 MIT。再分发依赖或浏览器二进制前须另行检查对应许可及声明。
