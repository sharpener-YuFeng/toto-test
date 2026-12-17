# 本地配置与可选集成

默认监听 `127.0.0.1`，后端端口为 `4310`，前端端口为 `4311`。项目名为 `Demo Project`，环境名为 `local`，数据保存在仓库下的 `var`。默认关闭测试写入，使用内置演示目标。

设置从高到低依次使用命令行参数、进程环境变量、仓库根目录的 `.env`、`config/local.json` 和 `config/default.json`。可复制 `.env.example` 为 `.env`，取消需要修改的设置前的注释。也可用 `--config` 或 `TOTO_CONFIG` 指定另一份 JSON 本地配置。文件与目录的相对路径从仓库根目录解析。

| 本地 JSON 字段 | 环境变量 | 命令行参数 |
| --- | --- | --- |
| `host` | `TOTO_HOST` | `--host` |
| `port` | `TOTO_PORT` | `--port` |
| `uiPort` | `TOTO_UI_PORT` | `--ui-port` |
| `project` | `TOTO_PROJECT` | `--project` |
| `environment` | `TOTO_ENVIRONMENT` | `--environment` |
| `dataDir` | `TOTO_DATA_DIR` | `--data-dir` |
| `allowWrites` | `TOTO_ALLOW_WRITES` | `--allow-writes=true` 或 `--no-allow-writes` |
| `targetUrl` | `TOTO_TARGET_URL` | `--target-url` |
| `credentialsFile` | `TOTO_CREDENTIALS_FILE` | `--credentials-file` |
| `integrations.timeoutMs` | `TOTO_INTEGRATION_TIMEOUT_MS` | `--integration-timeout-ms` |
| `integrations.ai.endpoint` | `TOTO_AI_ENDPOINT` | `--ai-endpoint` |
| `integrations.ai.model` | `TOTO_AI_MODEL` | `--ai-model` |
| `integrations.jira.baseUrl` | `TOTO_JIRA_BASE_URL` | `--jira-base-url` |
| `integrations.jira.apiVersion` | `TOTO_JIRA_API_VERSION` | `--jira-api-version` |
| `integrations.wiki.baseUrl` | `TOTO_WIKI_BASE_URL` | `--wiki-base-url` |

如需测试自己的服务，将 `targetUrl` 设置为 HTTP(S) 地址。可以带路径，认证信息、查询参数和片段需留空。步骤路径若以 `/` 开头，会从被测地址的站点根目录解析。例如在 `config/local.json` 中填写以下内容。

```json
{
  "project": "Inventory",
  "environment": "test",
  "targetUrl": "http://127.0.0.1:5400",
  "allowWrites": false
}
```

## AI、Jira 与 Wiki

可按需配置各项集成。集成地址使用 HTTPS，本机回环地址也支持 HTTP。单次请求默认超时 10 秒，包含读取响应的时间。

- AI 需要完整的接口地址和模型名，支持 OpenAI 兼容 Chat Completions（例如 `https://ai.example.com/v1/chat/completions`）及路径以 `/responses` 结尾的 Responses API。服务需要认证时提供 `TOTO_AI_API_KEY`，请求会使用 Bearer 认证，并发送 `store: false`。生成结果是包含用例名称和只读 GET 步骤的草稿，由用户后续审阅和执行。
- Jira 使用部署根地址，默认 REST API v3。对使用 REST API v2 的部署设置 `--jira-api-version 2` 或 `TOTO_JIRA_API_VERSION=2`。提供 `TOTO_JIRA_USERNAME` 与 `TOTO_JIRA_TOKEN` 时使用 Basic 认证。仅提供令牌时使用 Bearer。输入问题编号后可读取摘要和说明，例如 `DEMO-123`。
- Wiki 使用 Confluence 根地址。Cloud 站点一般形如 `https://example.atlassian.net/wiki`。提供 `TOTO_WIKI_USERNAME` 与 `TOTO_WIKI_TOKEN` 时使用 Basic 认证。仅提供令牌时使用 Bearer。输入数字页面编号后可读取页面标题和正文。

在操作系统环境变量中提供令牌和用户名。Windows 也可使用下述 DPAPI 文件。凭据以 DPAPI 文件中的同名值为准，未保存的字段才读取环境变量。同名进程环境变量优先于 `.env`。

## Wiki 本地缓存

先配置 Wiki 地址并启动工作台。用页面编号显式同步所需页面。

```sh
node src/cli.js wiki:sync --id 12345
node src/cli.js wiki:search --query "搜索词"
node src/cli.js wiki:read --id 12345
node src/cli.js wiki:reindex
node src/cli.js wiki:check-links
```

同步获取单个 Confluence 页面的版本及正文，将去除标记和已配置凭据后的文本保存到数据目录的 SQLite。同步失败保留已有缓存，较旧的响应也不会覆盖较新的版本。搜索匹配已缓存页面的标题和正文，最多返回最近同步的 50 个结果，支持中文子串。数据目录按 Wiki 地址区分页面，同一目录只有一个缓存站点时可在未配置 Wiki 地址的情况下读取。

搜索、读取、重建索引和链接检查均从本地缓存执行。链接检查核对可识别的同站数字页面链接，`NOT_CACHED` 表示目标编号尚未同步到本地。手动同步仅获取指定页面，范围为正文、版本和可识别的数字页面链接。

## Windows DPAPI 凭据

从仓库根目录在 PowerShell 7 运行以下命令，通过掩码输入为 AI 保存令牌。

```powershell
$totoSecret = Read-Host "AI 令牌" -AsSecureString
$totoCredential = [System.Management.Automation.PSCredential]::new('toto', $totoSecret)
@{ TOTO_AI_API_KEY = $totoCredential.GetNetworkCredential().Password } |
    ConvertTo-Json -Compress |
    node src/core/settings.js seal-credentials
Remove-Variable totoSecret, totoCredential
```

标准输入接收一个 JSON 对象。可用字段包括 `TOTO_AI_API_KEY`、`TOTO_JIRA_USERNAME`、`TOTO_JIRA_TOKEN`、`TOTO_WIKI_USERNAME` 和 `TOTO_WIKI_TOKEN`。每次保存会替换整份凭据文件。更新其中一项时，请一并提供还需要保留的字段。

默认文件为 `var/credentials.dpapi`。如已通过本地配置指定文件位置，保存命令和程序启动会读取同一个配置。文件由当前 Windows 用户加密，由同一系统上的同一个 Windows 用户读取。Linux 和 macOS 通过环境变量配置凭据。
