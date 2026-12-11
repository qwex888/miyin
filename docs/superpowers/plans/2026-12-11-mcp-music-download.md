# 觅音 MCP 接入实施计划

> 对应企划：`docs/superpowers/specs/2026-12-11-mcp-music-download-design.md`

**目标：** 在觅音内置一个带独立令牌的 Streamable HTTP MCP 服务，让本地 AI 客户端搜索歌曲/歌单并提交下载，同时在设置页提供开关与令牌管理，在仓库根目录提供接入说明。

**技术栈：** Nuxt 4 / Nitro、better-sqlite3、zod、Vue 3、Vitest。

---

## 文件结构

| 文件 | 职责 |
| --- | --- |
| `server/services/mcpSettings.ts` | MCP 开关与令牌的读写、生成、校验、环境变量优先级 |
| `server/utils/mcpAuth.ts` | Bearer 校验与 Origin 校验（与 HTTP 解耦，便于测试） |
| `server/services/playlistSearch.ts` | 四平台歌单关键词搜索适配 |
| `server/services/playlistService.ts` | 新增 `parsePlaylistById` 导出 |
| `server/services/mcpRefStore.ts` | 限时曲目/歌单快照与引用解析 |
| `server/services/mcpIdempotency.ts` | 幂等记录与批次摘要表读写 |
| `server/services/mcpTools.ts` | 六个工具的实现 |
| `server/services/mcpServer.ts` | MCP 工具清单、JSON-RPC 分发、instructions |
| `server/api/mcp.post.ts` / `mcp.get.ts` | MCP 端点 |
| `server/api/mcp/settings.get.ts` / `settings.put.ts` | 设置页读写接口 |
| `server/middleware/auth.ts` | 放行 `/api/mcp` 精确路径 |
| `app/pages/settings.vue` | 新增「MCP」标签页 |
| `server/utils/db.ts` | `mcp_idempotency` / `mcp_batches` 表 |
| `MCP.md` / `README.md` | 接入说明与入口 |
| `tests/mcp*.test.ts`、`tests/playlistSearch.test.ts` | 单测 |

---

## Task 1：MCP 设置服务

**文件：** 新建 `server/services/mcpSettings.ts`，测试 `tests/mcpSettings.test.ts`。

- 存储键 `mcp`，值 `{ enabled: boolean; token: string }`。
- `getMcpSettings()`：库内记录存在时以记录为准；不存在时读取 `process.env.MCP_TOKEN`，非空即 `{enabled:true, token}`。
- `generateMcpToken()`：`mcp_` + `randomBytes(24).toString('hex')`。
- `isValidMcpToken(token)`：`/^[A-Za-z0-9_-]{16,128}$/`。
- `saveMcpSettings({enabled, token?, regenerate?})`：非法令牌抛 400；关闭时保留原令牌。
- `getMcpStatus()`：`{enabled, token, source:'settings'|'env'|'none', endpoint}`，`endpoint` 为相对路径 `/api/mcp`。

测试：默认关闭；env 生效；保存后优先于 env；关闭保留令牌；非法令牌被拒；生成值符合格式。

## Task 2：鉴权与中间件

**文件：** 新建 `server/utils/mcpAuth.ts`；修改 `server/middleware/auth.ts`。

- `authorizeMcpRequest({authorization, origin, host})`：未启用或令牌为空 → `{ok:false,status:401,message:'MCP 未启用'}`；Bearer 缺失/不匹配 → 401；`Origin` 存在且其 host 与请求 Host 不同 → 403。
- 使用 `safeEqualString` 比较令牌。
- 中间件在 `/api/` 判断前放行 `path === '/api/mcp'`，其余 `/api/mcp/settings` 仍走网页会话鉴权。

测试：正确令牌通过；错误/缺失令牌拒绝；禁用拒绝；跨站 Origin 拒绝；同源 Origin 通过。

## Task 3：四平台歌单搜索

**文件：** 新建 `server/services/playlistSearch.ts`，测试 `tests/playlistSearch.test.ts`。

真实上游（已联网验证）：

| 平台 | 端点 | 字段 |
| --- | --- | --- |
| wy | `POST/GET https://music.163.com/api/cloudsearch/pc?s=&type=1000&limit=&offset=` | `result.playlists[].{id,name,trackCount,coverImgUrl,creator.nickname,playCount}` |
| tx | `https://c.y.qq.com/soso/fcgi-bin/client_music_search_songlist?query=&page_no=&num_per_page=&format=json&remoteplace=txt.yqq.playlist&flag_qc=0` | `data.list[].{dissid,dissname,imgurl,listennum,creator.name}` |
| kg | `https://mobileservice.kugou.com/api/v3/search/special?format=json&keyword=&page=&pagesize=&showtype=1` | `data.info[].{specialid,specialname,songcount,nickname,playcount,imgurl}` |
| kw | `https://search.kuwo.cn/r.s?all=&ft=playlist&pn=&rn=&rformat=json&encoding=utf8&client=kt` | `abslist[].{DC_TARGETID,name,nickname,songnum,playcnt,hts_pic}`（单引号伪 JSON，用 `parseLooseJson`） |

- 导出 `searchPlaylistsOnPlatform(platform, keyword, page, opts)` 与 `searchPlaylists(keyword, platforms, page, opts)`（并发 + `Promise.allSettled`，单平台失败进入 `failures`）。
- 统一返回 `{platform, playlistId, name, creator?, trackCount?, playCount?, cover?}`。
- 页面大小 20，页码从 1 开始；tx/kg/kw 的页码换算在适配器内部完成。
- 业务错误码（wy `code!==200`、tx `code!==0`、kg `status!==1`、kw `success===false`）抛错，避免空结果掩盖失败。

测试：用固定 JSON 样本测试四个映射函数；用一个 fake fetch 缺失，只测纯映射与错误探测。

## Task 4：按 id 解析歌单

**文件：** 修改 `server/services/playlistService.ts`（文件末尾新增导出）。

```ts
export async function parsePlaylistById(
  platform: string,
  id: string,
  opts?: { signal?: AbortSignal; onProgress?: (p: { index: number; total: number; title: string }) => void },
): Promise<PlaylistDraft> {
  if (platform === 'wy') return parseNeteasePlaylist(id, `https://music.163.com/#/playlist?id=${id}`, opts)
  if (platform === 'tx') return parseQqPlaylist(id, `https://y.qq.com/n/ryqq/playlist/${id}`, opts)
  if (platform === 'kg') return parseKugouPlaylist(id, `https://www.kugou.com/yy/special/single/${id}.html`, opts)
  if (platform === 'kw') return parseKuwoPlaylist(id, `https://www.kuwo.cn/playlist_detail/${id}`, opts)
  throw createError({ statusCode: 400, statusMessage: `暂不支持平台: ${platform}` })
}
```

测试：无效平台报 400（不需要网络）。

## Task 5：引用快照

**文件：** 新建 `server/services/mcpRefStore.ts`，测试 `tests/mcpRefStore.test.ts`。

- `putSearchSnapshot(items: SearchTrack[]): string` → `s_<12hex>`，每项引用 `t_<snapshot>_<index>`。
- `putPlaylistSnapshot(draft: PlaylistDraft): string` → `p_<12hex>`，歌单引用 `pl_<id>`，曲目引用 `pt_<id>_<index>`。
- `resolveTrackRef(ref)` / `resolvePlaylistRef(ref)` 返回 `{track}` / `{draft, index?}`，过期或不存在抛业务错误「引用已过期，请重新搜索」。
- TTL 30 分钟，最多 500 个快照，超限淘汰最旧。
- `resetMcpRefStore()` 供测试使用。

## Task 6：幂等与批次摘要

**文件：** `server/utils/db.ts` 增加建表；新建 `server/services/mcpIdempotency.ts`。

```sql
CREATE TABLE IF NOT EXISTS mcp_idempotency (
  key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mcp_batches (
  batch_id TEXT PRIMARY KEY,
  summary_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
```

- `withIdempotency(key, params, run)`：按 key 串行（进程内 Promise 链）；已有记录且指纹一致 → 直接返回；指纹不同 → 抛 409「幂等键已用于不同请求」；否则执行 `run()` 后写入结果。
- `saveBatchSummary(batchId, summary)` / `getBatchSummary(batchId)`。
- 指纹为参数 JSON 的 sha256。

## Task 7：工具实现

**文件：** 新建 `server/services/mcpTools.ts`。

- `search_tracks`：`searchPlatform`；`search_playlists`：Task 3；`get_playlist`：`parsePlaylistById` 或 `parsePlaylist(url)`，结果入快照。
- `enqueue_tracks`：解析引用 → `enqueueDownloadChecked(input, {action:'skip'})` → 映射 `kind` 为 `enqueued/skipped`。
- `enqueue_playlist`：`matchPlaylistTracks(tracks, {allowManualBypass:true})`，`selected && !needsConfirm` 的曲目批量入队（`batchEnqueueDownload(..., {silent:true})`）；`needsConfirm` 的返回候选与 `pt_` 引用。整单与选中两种模式共用。
- 批次摘要写入 `mcp_batches`，包含 `needsSelection`、`skipped`、`failed`。
- `get_download_status`：`getTask(id)` 或 `listTasks({batchId})`，输出 `status/progress/error`，并合并批次摘要。
- 所有工具输出转成紧凑 JSON 文本与 `structuredContent`。

## Task 8：MCP 协议与路由

**文件：** 新建 `server/services/mcpServer.ts`、`server/api/mcp.post.ts`、`server/api/mcp.get.ts`，测试 `tests/mcpServer.test.ts`。

- `initialize` 返回 `protocolVersion`（回显客户端支持值，否则 `2025-11-25`）、`capabilities.tools`、`serverInfo`、`instructions`（含「仅在用户明确要求下载时调用写工具」等 512 字内要点）。
- `tools/list` 返回六个工具与 JSON Schema。
- `tools/call` 调用 Task 7；业务错误以 `{isError:true, content:[{type:'text'...}]}` 返回。
- `notifications/initialized`、`notifications/cancelled` → HTTP 202 空响应。
- `ping` → `{}`；未知方法 → JSON-RPC `-32601`。
- `mcp.get.ts` 返回 405；`mcp.post.ts` 先鉴权再解析 JSON。

测试：initialize 握手、tools/list 数量、未知方法、通知 202、工具错误映射。

## Task 9：设置接口与页面

**文件：** `server/api/mcp/settings.get.ts`、`settings.put.ts`；修改 `app/pages/settings.vue`。

- GET 返回 `{enabled, token, source, endpoint}`；PUT 接收 `{enabled, token?, regenerate?}`，返回保存后的状态。
- 设置页新增第三个标签「MCP」：
  - 启用开关（checkbox）。
  - 令牌输入（复用 `token-wrap` / `PasswordVisibilityIcon`），右侧「生成」与「复制」按钮。
  - 端点只读框 + 复制。
  - Codex 配置代码块 + 复制（`~/.codex/config.toml`）。
  - 保存按钮与状态提示。

## Task 10：接入文档

**文件：** 新建 `MCP.md`；修改 `README.md` 能力列表与文档链接。

内容：端点与子路径说明、令牌生成步骤、Codex `config.toml` 示例、Claude Desktop/Cursor 的 `mcp-remote` 说明、六个工具的用途与示例、典型对话、curl 自检、排错与安全建议。

## Task 11：验证

- `pnpm vitest run tests/mcpSettings.test.ts tests/mcpAuth.test.ts tests/playlistSearch.test.ts tests/mcpRefStore.test.ts tests/mcpServer.test.ts`
- `pnpm test`
- `pnpm build`
- 启动实例，curl `initialize` / `tools/list` / `tools/call`，验证 401、403、405。