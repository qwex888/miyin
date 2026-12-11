# 觅音 MCP 接入说明

觅音内置一个 [Model Context Protocol](https://modelcontextprotocol.io) 服务，让本地 AI 客户端（Codex、Claude Desktop、Cursor 等）直接搜索歌曲与歌单，并把下载提交到觅音队列。

- 传输：Streamable HTTP，无会话，JSON 响应
- 端点：`{觅音地址}/api/mcp`（飞牛等子路径部署时同样带上挂载前缀）
- 鉴权：`Authorization: Bearer <MCP 令牌>`
- 首版不提供服务端 SSE 流，`GET /api/mcp` 返回 405，请用 POST 发送 JSON-RPC 消息

## 1. 在觅音里启用

1. 打开 **设置 → MCP**。
2. 勾选「启用 MCP 服务」。
3. 点「自动生成」得到 `mcp_` 开头的令牌，或填入自己的令牌（16–128 位字母、数字、下划线或短横线）。
4. 点「保存 MCP 设置」，再点「复制 Codex 配置」。

设置页保存过之后以设置页为准；从未保存时，服务启动时注入的环境变量 `MCP_TOKEN` 会自动生效。保存即时生效，无需重启。

## 2. 配置客户端

### DSH（DeepSeek Harness）

DSH 的 MCP 支持由官方插件 `@deepseek-ai/dsh-mcp-client` 提供，随 `@deepseek-ai/dsh` 自带，无需额外安装。

配置写入当前 profile 的用户 patch 层。常规 `dsh web` 的 profile 是 `web`，文件为
`~/.dsh/profiles/web/cordis.patch.yml`（`DSH_HOME` 默认 `~/.dsh`）：

```yaml
- insert:
    - id: miyin-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: miyin
        transport: streamable-http
        url: http://127.0.0.1:18980/api/mcp
        headers:
          Authorization: 'Bearer mcp_xxxxxxxx'
        toolCallTimeoutMs: 60000
```

只想临时试用时，把同样的内容存成 `miyin.cordis.yml`，启动时叠加：

```bash
dsh web --patch ./miyin.cordis.yml
```

- 工具会以 `mcp__miyin__search_tracks`、`mcp__miyin__enqueue_tracks` 这类名字出现。
- 修改配置后新开一个会话；首次连接是异步发现工具，等 `mcp__miyin__*` 出现再发指令。
- 断线时插件会按退避策略自动重连；重连预算耗尽后工具被注销，重启或重载 `dsh web` 恢复。
- 已在 DSH `0.2.2-rc.5`（MCP 客户端库 `2.5.0`）上实测握手、工具发现、搜索与入队。
- 同一份配置也可写到 `$DSH_HOME/cordis.patch.yml`，对本机所有 profile 生效；不要覆盖已有内容，只追加这一个 `insert` 条目。

### Codex CLI / ChatGPT 桌面端

编辑 `~/.codex/config.toml`（或项目的 `.codex/config.toml`）：

```toml
[mcp_servers.miyin]
url = "http://localhost:18980/api/mcp"
http_headers = { Authorization = "Bearer mcp_xxxxxxxx" }
```

不想把令牌写进配置时，改用环境变量：

```toml
[mcp_servers.miyin]
url = "http://localhost:18980/api/mcp"
bearer_token_env_var = "MIYIN_MCP_TOKEN"
```

然后重启 Codex，用 `/mcp` 查看已连接的服务。

### Claude Desktop / Cursor（仅支持 stdio 时）

用 [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) 做本地桥接：

```json
{
  "mcpServers": {
    "miyin": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "http://localhost:18980/api/mcp",
        "--header",
        "Authorization: Bearer mcp_xxxxxxxx"
      ]
    }
  }
}
```

### 飞牛 FPK 子路径部署

端点是 `http(s)://<飞牛地址>/app/miyin/api/mcp`，其余配置不变。

## 3. 工具

| 工具 | 读/写 | 说明 |
| --- | --- | --- |
| `search_tracks` | 读 | 按关键词搜索歌曲，可指定平台 `wy/kw/kg/tx`，返回可下载的 `ref` |
| `search_playlists` | 读 | 按关键词搜索歌单，覆盖网易云、QQ 音乐、酷狗、酷我，返回歌单 `ref` |
| `get_playlist` | 读 | 用歌单 `ref` 或分享链接打开歌单，分页返回曲目 `ref` |
| `enqueue_tracks` | 写 | 把选中的曲目 `ref` 提交下载，可指定音质 |
| `enqueue_playlist` | 写 | 整单或选中曲目提交下载，低置信度匹配会返回候选而不是自动入队 |
| `get_download_status` | 读 | 按 `taskId` 或 `batchId` 查询进度与结果 |

写工具必须带 `idempotencyKey`。同一键 + 同一参数重试只生效一次；同键换参数返回冲突。

### 典型流程

```text
用户：帮我下载周杰伦的《晴天》
→ search_tracks { "keyword": "周杰伦 晴天", "platform": "wy" }
→ enqueue_tracks { "refs": ["t_s_ab12cd34ef56_0"], "idempotencyKey": "chat-2026-12-11-001" }
→ get_download_status { "taskId": "..." }
```

```text
用户：把这个歌单下下来 https://music.163.com/#/playlist?id=123456
→ get_playlist { "url": "https://music.163.com/#/playlist?id=123456" }
→ enqueue_playlist { "playlistRef": "pl_p_ab12cd34ef56", "mode": "all", "idempotencyKey": "chat-2026-12-11-002" }
→ get_download_status { "batchId": "..." }
```

```text
用户：搜一下「华语 2000 年代」的歌单，先看看有哪些
→ search_playlists { "keyword": "华语 2000 年代" }
```

### 行为约定

- 只有用户明确要求下载时才调用写工具；搜索不会入队。
- 遇到同名版本、不同录音版本或 `needsSelection` 时必须让用户选择；服务端不会自动下载低置信度曲目。
- 开启觅音判重时，重复项按「跳过」处理，结果里会说明命中了哪条已有任务。
- 任务状态为 `completed` 才能报告下载完成；`queued` / `running` 只能报告进度。
- 请求具体音质时会硬校验实测结果（如请求 `flac` 只给 16bit 以下或有损内容会被换源）；实测时长明显超出预期（Live/拼接版）同样换源。
- `get_download_status` 的 `verification` 字段给出实测时长、码率、位深、采样率；队列页也会显示「已校验 …」。
- 文件保存在觅音下载目录，由觅音配置决定，MCP 不接受自定义路径。
- 曲目/歌单引用 30 分钟内有效；过期后重新搜索即可。

### 音质

`quality` 可选：`highest`（默认，按设置多档尝试）、`flac24bit`、`flac`、`320k`、`128k`。

## 4. 排错

| 现象 | 原因 |
| --- | --- |
| `401 MCP 未启用` | 设置页开关未开，且没有 `MCP_TOKEN` |
| `401 MCP 令牌无效` | `Authorization` 缺失、不是 `Bearer ` 前缀，或令牌与设置页不一致 |
| `403 MCP 拒绝跨站请求` | 浏览器请求的 `Origin` 与访问地址不一致；客户端请直连端点 |
| `405` | 用了 GET；首版只用 POST |
| 工具返回「引用已过期」 | 超过 30 分钟或觅音重启过，重新搜索 |

### curl 自检

```bash
curl -s http://localhost:18980/api/mcp \
  -H 'Authorization: Bearer <MCP 令牌>' \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

看到 `serverInfo.name` 为 `miyin` 即连通。再列出工具：

```bash
curl -s http://localhost:18980/api/mcp \
  -H 'Authorization: Bearer <MCP 令牌>' \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
```

## 5. 安全建议

- MCP 令牌等同于「搜索 + 提交下载」权限，不要贴在公开仓库或聊天记录里。
- 只在可信网络或反向代理鉴权后暴露端点；公网部署请同时设置 `AUTH_TOKEN`。
- 更换令牌后，旧令牌立即失效，记得同步更新客户端配置。
- 服务会拒绝跨站浏览器请求，但不会限制调用频率；暴露公网时建议在网关上做限流。