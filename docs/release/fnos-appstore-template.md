# 飞牛应用市场上架 · 可复用发版模板

面向「飞牛先锋开发者应用上架申请」表单
`https://trim-nas.feishu.cn/share/base/form/shrcn9ewk59TfoFWVAPMPy6aWSc`

后续发版只需给出**版本号**（或直接读 GitHub 最新 tag / release），按本文档执行即可。
基准案例：v0.5.4（2026-11-24）。

---

## 快速上手（90% 的情况只看这一段）

```bash
cd /Users/huangdongliang/code/miyin
V=0.5.5   # ← 只改这里

# 1) 下载并校验产物
gh release view v$V --json assets -q '.assets[].name'
mkdir -p .workbuddy/release-v$V
curl -sL -o .workbuddy/release-v$V/miyin-v$V.fpk \
  "https://github.com/qwex888/miyin/releases/download/v$V/miyin-v$V.fpk"
shasum -a 256 .workbuddy/release-v$V/miyin-v$V.fpk

# 2) 写备注（从 CHANGELOG.md 取该版本段，按「安全→稳定性→体验→性能→兼容」排序，260 字内）
$EDITOR /tmp/note.txt

# 3) 填表 + 上传（默认干跑，只截图不提交）
node docs/release/tools/fill-fnos-form.mjs --version=$V \
  --fpk=.workbuddy/release-v$V/miyin-v$V.fpk \
  --posters=docs/release/posters --note-file=/tmp/note.txt
# 核对 /tmp 下的截图，没问题再追加 --submit 提交
```

**三条铁律**（都是 v0.5.4 用血换的，详见第 8 节）：

1. **只在一个浏览器实例里提交**。别一边手动填、一边又让脚本补交，否则可能出现重复记录。
2. **提交要带飞书登录态**。未登录会话提交出来是**匿名记录**，在你自己的「我的提交记录」里看不到，等于白交。
3. **提交后立刻核对**：在登录了飞书的 Edge 里打开表单 → 右上角「查看提交记录」→ 最新一条应该是本次版本号。

**海报默认不用重做**：`docs/release/posters/` 那 5 张不含版本号，跨版本复用；只有主视觉改版或要加新功能图时才走第 4 节。

---

## 0. 输入

| 输入 | 来源 | 说明 |
|---|---|---|
| 版本号 | 用户指定，或 `gh release view --json tagName -q .tagName` / `git tag --sort=-v:refname \| head -1` | 去掉 `v` 前缀填表单 |
| 发版说明 | `CHANGELOG.md` 对应版本段 / `release_notes.md` / GitHub Release body | 用于写「备注」 |
| fpk 产物 | GitHub Release asset `miyin-v<version>.fpk` | 上传用 |

---

## 1. 取版本与产物（约 3 分钟）

```bash
cd /Users/huangdongliang/code/miyin
gh release view v<version> --json tagName,body,assets          # 确认产物名与摘要
mkdir -p .workbuddy/release-v<version>
curl -sL -o .workbuddy/release-v<version>/miyin-v<version>.fpk \
  "https://github.com/qwex888/miyin/releases/download/v<version>/miyin-v<version>.fpk"
shasum -a 256 .workbuddy/release-v<version>/miyin-v<version>.fpk
```

**校验**：sha256 必须等于 release asset 的 `digest`（`sha256:...`）；文件大小等于 asset `size`。
**读清单**：`tar xzf miyin-v<version>.fpk manifest` 确认 `version` / `display_name` / `platform=all` / `maintainer`。

---

## 2. 表单固定字段（几乎不变，直接抄）

| 字段 | 取值 | 依据 |
|---|---|---|
| 应用名称 | 觅音 | manifest `display_name` |
| 系统 | fnOS | 下拉预选 |
| 版本号 | `<version>`（不带 v） | manifest `version` |
| 上架类型 | 应用更新（首次上架才选「新应用上架」） | 历史提交记录 |
| 开发者 | miyin | manifest `maintainer`。**已确认口径（2026-11-24）**：统一填 miyin，不填原作者 qwex888（0.5.2 及以前填的是 qwex888，属历史遗留） |
| 发布者 | yoooocat | 历史提交记录 |
| 微信昵称/联系方式 | 苏格兰没底 | 历史提交记录 |
| 平台 | x86和arm | manifest `platform=all`，单包双架构 |
| fpk 文件 | `miyin-v<version>.fpk` | 见步骤 1 |

---

## 3. 备注（更新说明）撰写规则

表单「备注」是单行文本框，**一段话、200~260 字**，按影响面排序，六类取重点：

1. **安全**（最先写）：鉴权、路径穿越、内部字段透传、口令爆破防护
2. **稳定性**：子进程超时、异常内容拦截、卡死恢复
3. **下载体验**：取消/中止、自动换源、失败归因
4. **性能**：分块处理、增量计数、背压
5. **兼容修复**：长专辑、翻页、水合
6. **一句话收尾**：不写版本号以外的承诺

素材只从 `CHANGELOG.md` 的 `### Added / ### Fixed` 里取**用户可感知**的条目，不写 commit SHA、不写内部实现细节。

v0.5.4 成品文案（可直接改版本号复用结构）：

> v0.5.4 以安全与稳定性修复为主：修复飞牛网关子路径部署下鉴权整体失效、音源 ID 可越目录写文件、客户端透传内部字段可删任意文件三处安全问题；ffprobe/ffmpeg 子进程增加硬超时，音源返回网页/错误页不再当歌曲落盘；整专下载支持中途取消、超过 3 分钟无进度自动中止，失败自动换源真正生效；批量取消/重试/换音质/换源改分块处理并严格跟随筛选；访问口令错误次数递增延时、累计 10 次锁定 5 分钟；修复长专辑（QQ>1000 集、酷狗>100 集）加载不全、搜索翻页混入上游推荐、入队判重弹窗被遮罩挡住等问题。

### 3.1 带旧版本升级指引的备注（涉及生命周期/升级修复时必写）

当修复涉及「旧版本在设备重启后残留运行状态、导致应用中心无法直接更新」时，备注里必须给受影响用户直接可执行的恢复路径，不写技术细节：

> 若你正在使用 0.5.5~0.5.7 且设备重启后遇到更新失败或无法启用：请先在应用中心卸载本应用并选择「保留数据」，再重新安装新版，配置、音源与下载队列都会保留。

- 同步要求：`CHANGELOG.md` 的 `[Unreleased]` 首条写「升级提示」，发版脚本会把它作为 manifest `changelog`（应用中心更新说明）的第一句展示。
- 该指引只能覆盖「已陷入旧版残留状态」的用户；新版发布后应再验证：健康旧版直接升级、卸载保留数据后重装、以及新版自身重启/损坏状态自愈。

---

## 4. 应用详情页截图 / 海报（默认**不重新生成**）

`docs/release/posters/` 下 5 张 1920×1080 成品属于**跨版本复用资产**，不含版本号，正常发版直接上传：

| 文件 | 内容 |
|---|---|
| `01-封面.png` | 品牌封面：多源音乐聚合 |
| `02-多源搜索.png` | 五平台聚合搜索 + 试听 + 详情面板 |
| `03-下载队列.png` | 三态队列 + 实测路径 |
| `04-音源管理.png` | 洛雪音源列表 + 沙箱说明 |
| `05-音质与元数据.png` | 详情面板特写（音质/歌词/试听） |

### 仅在以下情况才重做

- 主视觉改版（配色 / 导航结构 / 品牌 logo 变化）
- 需要新增功能图（例如新增「歌单导入」海报）

重做流程：

```bash
# 1) 起一个隔离实例（不要直接连真实库）
cp -R data /tmp/myshots/data
ln -s "$PWD/downloads" /tmp/myshots/downloads
PORT=18998 HOST=0.0.0.0 DATA_DIR=/tmp/myshots/data DOWNLOAD_DIR=/tmp/myshots/downloads \
  node .output/server/index.mjs &

# 2) 抓图：本机 Chrome 无头会被系统杀，用 playwright 自带的 headless shell
HS=~/Library/Caches/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-mac-arm64/chrome-headless-shell
$HS --no-sandbox --disable-gpu --hide-scrollbars --window-size=1440,900 \
    --virtual-time-budget=16000 --screenshot=/tmp/myshots/ui-queue.png \
    "http://<LAN-IP>:18996/queue"
```

⚠️ 三个已踩过的坑：

1. **回环地址 + SSE 长连接**会让 headless 渲染直接挂死 → 起一个本地代理，把 `/api/downloads/events` 返回 204，并注入脚本强制 `dark` 主题、自动切到「已完成」页签。
2. **系统路径会出现在截图里** → 抓图前对**临时库副本**执行
   `UPDATE download_tasks SET file_path=replace(file_path,'<本机下载目录>','/vol1/1000/Music/miyin/downloads');`
3. **CJK 渲染**：`cairosvg` 在本机缺 libcairo 不可用，用 workbuddy python 环境的 Pillow：
   `/Users/huangdongliang/.workbuddy/binaries/python/envs/default/bin/python3`

```bash
# 3) 出图
python3 docs/release/tools/make-posters.py /tmp/myshots docs/release/posters public/logo-512.png
```

---

## 5. 填写与提交（一条命令）

```bash
node docs/release/tools/fill-fnos-form.mjs \
  --version=0.5.4 \
  --fpk=.workbuddy/release-v0.5.4/miyin-v0.5.4.fpk \
  --posters=docs/release/posters \
  --note-file=/tmp/note.txt          # 备注文案，见步骤 3
  # 核对截图无误后追加 --submit
```

脚本做什么：起一个 headless chromium（CDP 9333）→ 打开表单 → 依次写入 6 个文本字段
（应用名称/版本号/开发者/发布者/微信昵称/备注）→ 选 3 个下拉（系统/上架类型/平台）→
`DOM.setFileInputFiles` 注入 5 张海报与 fpk → 校验表单回显的文件名 → 截图 → 可选提交并确认「提交成功」。

默认**干跑**（不提交），带 `--submit` 才提交；任何一步校验失败直接退出非 0。

### 为什么必须走 CDP，而不是浏览器 MCP

| 方案 | 结果 |
|---|---|
| `mcp__browser__*` 坐标点击 | 飞书表单 DOM 在 `dom_cua_get_visible_dom` 里几乎为空（只剩 分享/提交 两个按钮），只能靠坐标；且每次点击后页面重新滚动，截图与点击之间状态会漂移，必须"滚一次、单独截一次、再点" |
| 内置浏览器 `cua_keypress` 粘贴 / 快捷键 | **完全无效**：Cmd+V 送不进页面（用文本剪贴板实测无回显），Cmd+Shift+G / Cmd+A / Return 送不进原生面板 |
| 桌面自动化（computer-use） | 原生「打开」面板是独立 sheet，advisor 给不出可靠坐标；应用不在前台时后台键盘投递全部丢弃 |
| **CDP + `DOM.setFileInputFiles`** | 可用。绕过原生面板，直接把文件塞进 `input[type=file]`，飞书正常走自己的上传流程 |

### 表单结构备忘（选择器）

- 6 个文本字段：`[contenteditable="true"]`，DOM 顺序即 应用名称→版本号→开发者→发布者→微信昵称→备注
- 3 个下拉：`.bitable-177b9c__select-dropdown`（索引 0=系统 1=上架类型 2=平台），选项为 `.b-select-option`
- 2 个文件框：`input[type=file]`（索引 0=应用详情页截图，1=fpk），class `attache-upload`，均 `multiple`
- 提交按钮：`button` 且 `innerText === '提交'`

⚠️ 选择器里的 `177b9c` 是飞书 Base 的表 ID 片段，换表会变，脚本里已按当前表写死；换表需改 `FIXED` 附近的选择器。


---

## 6. 结果留存

- 海报：`docs/release/posters/`（跨版本复用，`git add -f`）
- 生成脚本：`docs/release/tools/make-posters.py`
- 填表脚本：`docs/release/tools/fill-fnos-form.mjs`
- 本次产物与校验值：`.workbuddy/release-v<version>/`（本地，不入库）
- 提交后回填本文档「历史提交记录」表：

| 版本 | 上架类型 | 开发者 | 备注要点 | 提交日期 | 记录核对 |
|---|---|---|---|---|---|
| 0.5.0 | 应用更新 | qwex888 | — | — | ✅ 在「我的提交记录」 |
| 0.5.2 | 应用更新 | qwex888 | — | — | ✅ 在「我的提交记录」 |
| 0.5.3 | 应用更新 | miyin | — | — | ✅ 在「我的提交记录」 |
| 0.5.4 | 应用更新 | miyin | 安全修复（子路径鉴权/路径穿越/内部字段透传）+ 子进程硬超时 + 整专下载可取消 | 2026-11-24 | ⚠️ 用户确认已提交，但登录态「我的提交记录」里未见该条（提交发生在匿名会话），需市场侧按 base 数据表核实 |

---

## 7. 待确认项（每次发版复核一次）

- [ ] 开发者字段：**已确认填 `miyin`（2026-11-24）**，不再使用原作者 qwex888
- [ ] 「微信昵称/联系方式」是否需要随联系人变化更新
- [ ] 单包双架构（platform=all）是否一直走「x86和arm」，若将来拆包需改为分别上传
- [ ] 应用详情页截图数量上限（当前每次 5 张）
- [ ] 备注为单行文本，超长会被折叠；当前控制在 260 字内

---

## 8. ⚠️ 提交身份（v0.5.4 实录，必读）

v0.5.4 这次踩了两个坑，都跟「提交发生在哪个浏览器」有关：

1. 内置浏览器标签页里人工填了一份，最后由用户手动点了提交 → 页面回显「提交成功」
2. 同时另开了一个 headless chromium 用 CDP 填了同一份表并提交 → 页面同样回显「提交成功」

**结果**：在登录飞书的 Edge 里打开「查看提交记录」，最新一条仍是 **0.5.3，没有 0.5.4**。
原因是这两个会话都**没有飞书登录态**，提交落地也只能是匿名记录，不挂在账号名下；从开发者视角等于没交。

**所以三条铁律：**

| 规则 | 说明 |
|---|---|
| 一个入口 | 一次发版只用**一个**浏览器实例走完「填写 → 上传 → 提交」，中间不换实例；用户已经手动接手了，就不要再开脚本补一份 |
| 要带登录态 | 提交必须在**已登录飞书**的浏览器里完成。内置 WorkBuddy 浏览器和 headless 实例都可能是匿名会话 |
| 提交后核对 | 打开表单 → 右上角「查看提交记录」→ 最新一条应是本次版本号。看不到就等于没交成 |

**推荐执行顺序**：

1. **首选**：让 Edge 带调试端口启动（`--remote-debugging-port=9222`，profile 保持 Default），`fill-fnos-form.mjs --port=9222` 直接驱动它 —— 既是登录态、又能用 `DOM.setFileInputFiles` 塞附件；
2. 次选：在已登录的 Edge 里手动填 + 手动选文件，脚本不参与；
3. 兜底：纯 headless 全自动 —— 只适用于「不在意提交人归属」的场景，且**必须确认用户没有同时在手动交**。

⚠️ 关 Edge 要用 `osascript -e 'tell application "Microsoft Edge" to quit'`；本机该调用会因缺少「自动化」授权报 -10004，退化用 `killall "Microsoft Edge"`（需要等几秒才真正退出，别急着判断失败）。重开加 `--restore-last-session` 恢复标签页。

让 Edge 带调试端口启动（登录态在 Default profile 里，不会丢）：

```bash
killall "Microsoft Edge" 2>/dev/null; sleep 5          # 必须确认已退出，否则新参数不生效
open -na "Microsoft Edge" --args --remote-debugging-port=9222 --restore-last-session
sleep 3; curl -s http://127.0.0.1:9222/json/version | head -3   # 有 JSON 即成功

# 之后脚本加 --port=9222 直接驱动这个已登录的 Edge
node docs/release/tools/fill-fnos-form.mjs --version=$V --port=9222 \
  --fpk=.workbuddy/release-v$V/miyin-v$V.fpk --note-file=/tmp/note.txt --submit
```

脚本会优先挑 URL 含 `feishu.cn/share/base/form` 的标签页，不会误碰其他工作页面。
