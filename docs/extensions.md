# 用例与扩展

在工作台编辑用例，或向本机 4310 端口的 /api/run 发送下面的只读用例 JSON。请求头使用 application/json。/api/case 保存用例，更新时须携带 /api/state 返回的原 _revision。/api/state 返回公开配置、用例和报告，/api/cancel 接收运行 id。运行请求返回 202 表示排队成功，最终状态以报告为准。写入必须走[计划审批](workflow.md)。

```json
{
  "name": "商品与页面",
  "data": { "brand": "Toto" },
  "steps": [
    { "type": "api", "path": "/demo/api", "expectStatus": 200, "contains": "{{brand}}" },
    { "type": "browser", "path": "/demo", "selector": "h1", "contains": "{{brand}}" }
  ]
}
```

步骤串行运行。默认超时 30000 毫秒，timeoutMs 可设置为 1 至 120000。路径参数会编码。浏览器仅允许同源读取，重定向会被拦截。API 默认 GET，可指定 method、headers 和 body。启用写入前确认目标是受控测试系统，使用 operationKey 标识同一业务操作。未知结果会阻止相同写入，须先核查目标系统，禁止改名或换键盲目重试。

## 浏览器交互

浏览器步骤可在同一页面执行 1 至 50 个动作。示例适用于有搜索框、按钮和结果区域的自定义目标。选择器必须能唯一定位可交互元素。网络仅允许同源并经授权的 GET 和 HEAD，不支持依赖 POST 登录或跳转的流程。

```json
{
  "type": "browser",
  "path": "/search",
  "actions": [
    {"type":"fill","selector":"#query","value":"Notebook"},
    {"type":"click","selector":"#search"},
    {"type":"assertText","selector":"#results","contains":"Notebook"}
  ]
}
```

## 本地扩展

创建 adapters/local.cjs，重启后可通过 /api/run 提交自定义步骤。示例只做本地断言。

```js
module.exports = {
  async equals(step, { signal }) {
    signal.throwIfAborted();
    if (step.actual !== step.expected) throw new Error('Mismatch');
    return 'Values match';
  }
};
```

对应步骤为 `{"type":"equals","actual":2,"expected":2}`。第二个参数还提供 baseUrl。返回值为用于报告的短字符串。扩展拥有 Node 进程权限，请自行限制网络目的地，在 finally 中释放资源，响应 signal 中止。涉及写入的扩展必须强制要求 step.write 为 true，并自行校验授权。禁止把令牌、响应原文、个人信息写进结果。

构建后可通过 require('../packages/browser-engine') 在适配器中使用 fillTree、fillSelect、fillDate 和 core 中的定位、表单、截图工具。需要运行上下文的工具使用 withRuntime，根目录、模型目录和输出目录由适配器明确提供。截图和诊断快照可能包含页面数据，须按敏感资料处理。
