# 飞牛 fnOS Native FPK 打包

觅音以 **Native 应用**（Node.js + 统一网关 Unix Socket）交付。

指南：[Native 应用案例](https://developer.fnnas.com/docs/examples/native/) · [用户向导](https://developer.fnnas.com/docs/core-concepts/wizard/) · [环境变量](https://developer.fnnas.com/docs/core-concepts/environment-variables/) · [开放 API / 应用共享授权](https://developer.fnnas.com/api/authorization/shared-access/)

系统要求：`os_min_version=1.2.0401`，`micro_app=true`，`api-scope` 含 `trim.file.sharedAccess`。自定义下载目录可在应用设置内一键授权。

## 对外访问与端口

当前包走 **统一网关**，用户访问 `https://<NAS>/app/miyin`（或飞牛桌面 iframe），**没有独立的对外 Web 端口**：

- 安装时飞牛**不会**让你选网页端口，向导里也不提供端口项
- `cmd/main` 内的 `18980` 仅供本机 Nitro ↔ Socket 反代，不对外暴露
- 本地开发 / Docker 默认监听 `18980`（已避开常见的 3000）

若将来需要 `http://IP:端口` 直连，需另行声明 `service_port`（与网关模式不同）。

## 安装向导

| 字段 | 说明 |
|------|------|
| `wizard_auth_token` | 访问口令 → `AUTH_TOKEN`（**选填**；留空=开放模式） |
| `wizard_download_mode` | `default`（共享目录 `miyin/downloads`）或 `custom` |
| `wizard_download_dir` | 自定义绝对路径；若填写了 `/…` 路径即使 mode 仍为 default 也会自动按 custom 写入 |

运行时：`cmd/main` 从 `miyin.env` 加载后注入 `AUTH_TOKEN` / `DOWNLOAD_DIR`（及 `NUXT_*` 别名）。应用鉴权**优先读进程环境变量**，避免 Nuxt 仅识别 `NUXT_AUTH_TOKEN` 导致向导配置不生效。
| SESSION_SECRET | **安装时自动生成**，配置变更时保留 |

装后可在应用设置中再次打开配置向导（`wizard/config`）。

## 卸载向导

| 字段 | 说明 |
|------|------|
| `wizard_data_action` | `keep`（默认）：保留配置与数据；`delete`：删除配置、SQLite（含下载队列）、音源与运行日志 |

选择删除时**不会**清理已下载音乐（`miyin/downloads` 与自定义下载目录）。

## 生命周期状态与故障恢复

- 运行状态写在 `TRIM_PKGVAR/app.pid`（多行 v1 身份；兼容 ≤0.5.4 的单行 PID）。
- **上次开机遗留的状态**（`bootId` 不属于本次开机，且记录的 supervisor/Nitro 身份不再吻合）：停止/启动时自动清理状态；套接字若已无监听者一并清理，若被未知进程或非套接字文件占用则**保留现场**，停止仍成功退出，后续启动会明确失败并提示占用。
- **状态文件损坏或写入中断**（空文件、截断、乱码、字段缺失）：只把状态文件重命名为 `app.pid.corrupt.<时间戳>` 隔离，不向任何进程发信号、不删除未知占用；停止返回成功（避免阻断应用中心升级/卸载），下次启动可正常自愈。
- **字段值/身份不一致**（可能被篡改的状态）：继续拒绝停止并保留状态，不向无法核验的进程发信号。
- **无法通过应用中心更新时（0.5.5~0.5.7 重启后遗留状态的老用户）**：飞牛升级会先调用**旧版本**的停止脚本，旧版严格校验失败会让升级直接中止（错误码 10350，新包尚未安装）。请先在应用中心卸载本应用并选择**保留数据**，再安装新版本；升级到 0.5.8 及以后版本后，后续升级与重启不再需要手工处理状态文件。

## 双架构（D2 胖包）

`platform=all`。`better-sqlite3@13+` 的 npm 包自带 `prebuilds/linux-x64.node` 与 `linux-arm64.node`，运行时按 CPU 自动加载，一份 `.fpk` 通吃 x86 / ARM。

## 目录

```
packaging/fnos/
  server-entry.mjs
  scripts/build-fpk.sh
  miyin/
    manifest
    wizard/install | config | uninstall
    cmd/main + 生命周期脚本 + lib_config.sh
    config/privilege | resource
    app/ui/...
    app/server/   # build-fpk.sh 生成
```

## 发布产物（CI）

推送 tag `v*` 后，GitHub Actions 会：

1. 构建并推送 Docker 多架构镜像到 Docker Hub / GHCR
2. 安装官方 `fnpack`，执行本脚本打出 **x86+ARM 胖包** `.fpk`
3. 上传到 GitHub Release（如 `miyin-v0.2.0.fpk`）

本地无 `fnpack` 时脚本会自动下载官方 CLI 到 `tools/fnpack`（默认 1.3.4，等价于 `pnpm download:fnpack`）；也可用 `FNPACK_BIN` 指定已有二进制。CI 设置 `REQUIRE_FNPACK=1` 在下载失败时强制报错。产物除 `packaging/fnos/miyin/miyin.fpk` 外，还会复制一份到 `dist/miyin-v<version>.fpk`。

`fnpack` 1.3.3+ 默认要求开发者证书签名，未配置证书时脚本用 `--nosign` 生成手动安装/调试包；上传飞牛开发者后台请使用 `SIGN_WITH_DEVELOPER_CERT=1`（`pnpm build:fpk:signed` 单独执行，或 `pnpm release` 在 commit/tag/push 之前自动执行），脚本会校验包内 `META-INF/developer.crt` 与 `signature.json`。

```bash
MIYIN_VERSION=0.2.0 REQUIRE_FNPACK=1 ./packaging/fnos/scripts/build-fpk.sh
```

本地开发打包：

```bash
chmod +x packaging/fnos/scripts/build-fpk.sh packaging/fnos/miyin/cmd/*
./packaging/fnos/scripts/build-fpk.sh
```

需要：Node ≥ 22、pnpm、网络（拉取双架构 prebuild）、`fnpack`。
