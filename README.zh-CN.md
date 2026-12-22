# 夸克网盘 Docker — REST API 与 MCP 服务器

[English](README.md) | **简体中文**

[![Build](https://github.com/keiko233/quark-cloud-drive/actions/workflows/app.yml/badge.svg?branch=main)](https://github.com/keiko233/quark-cloud-drive/actions/workflows/app.yml)
[![Docker image](https://img.shields.io/badge/ghcr.io-keiko233%2Fquark--cloud--drive-2496ED?logo=docker&logoColor=white)](https://github.com/keiko233/quark-cloud-drive/pkgs/container/quark-cloud-drive)
[![Platform](https://img.shields.io/badge/platform-linux%2Famd64-555)](#系统要求)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-8A2BE2)](https://modelcontextprotocol.io)

**把夸克网盘装进 Docker。** 本项目在容器中运行夸克网盘桌面客户端，并对外提供
清爽的 **REST / OpenAPI 接口**和 **MCP 服务器**。你可以用脚本、接口客户端或 AI 助手
浏览网盘、签发外部零落盘 HTTP Range 流式直链、把文件和文件夹下载到自己的服务器、
管理云端任务，以及转存分享链接。

不需要桌面环境、不需要显卡，也不需要一直开着浏览器窗口。夸克客户端空闲时会
自动休眠，收到请求后再自动唤醒。

## 功能特点

- **一条命令部署** — 可运行在 x86_64 Linux 主机、NAS、虚拟机或家用服务器上。
- **扫码登录** — 用夸克 App 扫一次码即可，本项目不会保存你的密码。
- **REST + OpenAPI** — 所有操作都是简单的 JSON 接口，并附带可交互的接口文档。
- **MCP 服务器** — 支持 Claude Code、Cursor 等兼容 MCP 的客户端，地址为 `http://<主机>:3000/mcp`。
- **零落盘流式直链** — 签发带时效签名的 `/dl/<token>/<filename>` 流式链接，完整支持 `206 Range` 断点续传与拖拽起播，可直接交给浏览器、`aria2c`、`curl` 或 `VLC`/`IINA`/`PotPlayer` 使用，且传输期间夸克客户端可照常自动休眠。
- **支持多挂载目录的本地下载** — 把任意文件或文件夹下载到宿主机的 `./downloads`（或通过 `targetDir` 与 `QUARK_DOWNLOAD_DIRS` 定向到其他挂载目录），支持暂停、继续和取消。
- **云端任务管理** — 查看、恢复或删除夸克离线下载、云保存等任务。
- **分享转存** — 把 `pan.quark.cn` 分享链接保存到自己的网盘，可填写提取码和目标文件夹。
- **低空闲占用** — 空闲时约占用 60–80 MiB 内存；REST、MCP 与已签发的 `/dl` 流保持在线，仅在需要刷新凭证时自动唤醒客户端。
- **登录状态持久化** — 登录会话、设置和任务历史在容器重启后仍然保留。

## 快速开始

### 系统要求

- Docker Engine 24+ 和 Docker Compose v2（可用 `docker compose version` 检查），或 Podman 4+ 加 Compose provider
- **x86_64 / amd64** 主机 — 镜像面向 `linux/amd64`。ARM 主机可以通过模拟运行，但不保证性能
- 推荐使用 Linux x86_64。Windows / macOS 可通过 Docker Desktop 的 Linux 虚拟机运行；Apple Silicon 会使用 amd64 模拟
- 至少 1 GB 内存和 2 GB 可用磁盘空间
- 一个夸克账号，以及用于扫码的夸克 App

### 1. 启动容器

新建一个文件夹，只下载 Compose 文件并启动服务：

```bash
mkdir quark-cloud-drive
cd quark-cloud-drive
curl -fL -O https://raw.githubusercontent.com/keiko233/quark-cloud-drive/main/docker-compose.yaml
docker compose up -d
```

Compose 文件会自动拉取 GHCR 上的预构建镜像，不需要克隆仓库或下载源码。

Podman 用户可以使用同一个 Compose 文件，通过 `podman compose`（或
`podman-compose`）启动；镜像本身兼容 OCI。从源码构建见
[docs/architecture.md](docs/architecture.md#development-and-checks)。

如果你的 Compose 版本不会自动拉取镜像，请先执行 `docker compose pull`。

Windows 用户可以在浏览器打开上面的链接，将文件保存为 `docker-compose.yaml`，
然后在该文件夹中运行 `docker compose up -d`。

想从源码自行构建？请先查看
[docs/architecture.md](docs/architecture.md#development-and-checks) 中的构建前提条件。

检查服务是否正常：

```bash
curl http://localhost:3000/healthz
# {"ok":true}
```

### 2. 用夸克 App 登录

1. 在浏览器打开 <http://localhost:3000/login/qrcode>。
2. 用夸克手机 App 扫描二维码并确认登录。
3. 打开 <http://localhost:3000/login/status>，返回 `{"loggedIn":true}` 就表示已登录。

如果二维码页面不方便，也可以打开 <http://localhost:3000/vnc>，直接使用完整的
夸克客户端窗口登录。

只需要登录一次。登录会话保存在 `./wine-data-spark`，更新或迁移容器时请保留这个
文件夹。

### 3. 开始使用

| 内容 | 地址 |
| --- | --- |
| 交互式 API 文档 | <http://localhost:3000/> |
| OpenAPI 规范 | <http://localhost:3000/spec.json> |
| MCP 地址 | <http://localhost:3000/mcp> |
| noVNC 登录窗口 | <http://localhost:3000/vnc> |

> 本项目是 API / MCP 网关，不是完整的网页版网盘界面。请通过接口文档、自己的
> 脚本或 MCP 客户端来操作网盘。

## 接入 AI 助手（MCP）

MCP 服务器使用 **Streamable HTTP** 传输方式。在支持 MCP 的客户端中添加：

```
http://<服务器IP>:3000/mcp
```

客户端配置示例：

```json
{
  "mcpServers": {
    "quark-cloud-drive": {
      "type": "http",
      "url": "http://localhost:3000/mcp"
    }
  }
}
```

使用 Claude Code 时：

```bash
claude mcp add --transport http quark-cloud-drive http://localhost:3000/mcp
```

添加后可以这样向 AI 助手提问：

- “列出我夸克网盘里的文件。”
- “给我生成一个 `demo.mp4` 的外部流式下载直链。”
- “把 `电影` 文件夹下载到服务器的 `movies/2026` 目录。”
- “把这个分享链接转存到我的网盘：`https://pan.quark.cn/s/...`”
- “还有哪些云端任务在运行？”

### 可用的 MCP 工具

| 工具 | 作用 |
| --- | --- |
| `login_qr_code` | 获取用于登录的二维码图片 |
| `login_status` | 检查夸克会话是否已登录 |
| `get_account` | 查看网盘已用容量和总容量 |
| `list_files` | 列出某个文件夹（`fid=0` 为根目录） |
| `get_file` | 查看单个文件或文件夹的信息 |
| `create_download_link` | 为单个文件签发零落盘 HTTP Range 流式下载直链 |
| `start_download` | 把文件或文件夹下载到服务器的 Downloads 目录或白名单 `targetDir` |
| `list_downloads` | 查看本地下载进度和保存路径 |
| `control_downloads` | 暂停、继续或取消本地下载 |
| `list_cloud_tasks` | 列出夸克云端任务及状态统计 |
| `control_cloud_tasks` | 恢复或删除云端任务 |
| `save_share` | 把夸克分享链接转存到网盘 |
| `get_share_import` | 检查分享转存是否完成 |

## 常见操作（REST）

以下示例假设服务地址为 `http://localhost:3000`，根目录的 `fid` 为 `0`。

列出根目录文件：

```bash
curl "http://localhost:3000/files?fid=0"
```

查看账号容量：

```bash
curl http://localhost:3000/account
```

生成外部流式下载直链（可直接用于浏览器、`aria2c`、`curl`、`VLC` 等，不会触发夸克 CDN `412`）：

```bash
curl -X POST http://localhost:3000/downloads/links \
  -H "Content-Type: application/json" \
  -d '{"fid":"<文件fid>"}'
```

把文件或文件夹下载到服务器本地（可选指定 `targetDir`）：

```bash
curl -X POST http://localhost:3000/downloads \
  -H "Content-Type: application/json" \
  -d '{"fid":"<文件或文件夹的fid>","targetDir":"movies/2026"}'
```

查看下载进度：

```bash
curl "http://localhost:3000/downloads?taskId=<任务ID>"
```

查看正在运行的云端任务：

```bash
curl "http://localhost:3000/cloud-tasks?status=running"
```

转存分享链接：

```bash
curl -X POST http://localhost:3000/share-imports \
  -H "Content-Type: application/json" \
  -d '{"url":"https://pan.quark.cn/s/...","passcode":"1234"}'
```

完整的接口列表、请求/响应字段说明和 v1 迁移指南见
[docs/api.md](docs/api.md)。

## 文件与数据

| 位置 | 内容 |
| --- | --- |
| `./downloads` | 默认本地下载目录；如需定向到其他挂载卷可配置 `QUARK_DOWNLOAD_DIRS` |
| `./wine-data-spark` | 夸克登录会话和客户端设置 — 请保留，否则需要重新扫码 |
| `app-data` Docker 卷 | API 设置、任务历史与直链签名密钥（`kv.sqlite3`） |

本地下载只有在状态变成 `finish` 后才算完成。下载文件夹会同时下载整个文件夹树，
包括所有子文件夹。

## 配置

默认配置适合大多数用户。需要调整时：

```bash
cp .env.example .env
# 编辑 .env 后应用修改
docker compose up -d
```

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SERVER_PORT` | `3000` | API、MCP、OpenAPI 文档、`/dl` 流式链接和 noVNC 使用的端口 |
| `PUBLIC_BASE_URL` | *(自动推导)* | 生成 `/dl/<token>/<filename>` 绝对链接时使用的外部访问地址 |
| `QUARK_LINK_TTL_SECONDS` | `3600` | 流式下载直链的默认有效时长（秒） |
| `QUARK_DOWNLOAD_DIRS` | *(空)* | 额外允许下载的挂载目录白名单并映射独立 Wine 盘符（例如 `media=/media`） |
| `DOCKER_MEMORY` | `768m` | 容器内存上限 |
| `DOCKER_CPUS` | `2.0` | 容器 CPU 上限 |
| `DOCKER_SHM_SIZE` | `256m` | 夸克客户端使用的共享内存大小 |
| `QUARK_AUTOSTART` | `true` | 随容器自动启动夸克客户端 |
| `CLIENT_IDLE_MINIMIZE_AFTER_MS` | `120000` | 空闲 2 分钟后最小化夸克窗口 |
| `CLIENT_IDLE_STOP_AFTER_MS` | `300000` | 空闲 5 分钟后停止夸克客户端 |
| `LOG_LEVEL` | `info` | 日志级别（`debug`、`info`、`warn`、`error`） |
| `ENABLE_HW_GPU` | `0` | 仅构建时使用：启用可选的硬件 GPU 支持 |
| `QUARK_DISPLAY` | `xvfb` | 显示后端；配合 `ENABLE_HW_GPU=1` 可改为 `xorg` 启用 GPU |

完整变量列表见 [`.env.example`](.env.example)。硬件 GPU 支持是可选项，仅在宿主机
有兼容的 `/dev/dri` 设备时有意义，详见
[docs/architecture.md](docs/architecture.md#resource-footprint-and-gpu-opt-in)。

## 日常维护

更新到最新镜像：

```bash
docker compose pull
docker compose up -d
```

查看日志：

```bash
docker compose logs -f
```

停止服务：

```bash
docker compose down
```

备份登录状态和任务历史，请复制 `./wine-data-spark` 和 `app-data` 卷。如需重置登录，
停止容器、删除 `./wine-data-spark`，再重新启动容器并扫描新的二维码。

修改网页端口：在 `.env` 中设置 `SERVER_PORT=8080`，执行 `docker compose up -d`，
然后访问 <http://localhost:8080>。

## 常见问题

- **隔一段时间后第一次请求很慢。** 这是正常现象：夸克客户端空闲时会休眠，请求
  会自动唤醒它，通常需要几秒钟。
- **二维码过期了。** 刷新 <http://localhost:3000/login/qrcode>。
- **更新后需要重新登录。** 请检查 `./wine-data-spark` 是否被删除或移动。
- **3000 端口被占用。** 在 `.env` 中修改 `SERVER_PORT`。
- **NAS 上提示 `exec format error` 或启动非常慢。** 镜像面向 `linux/amd64`，
  请使用 x86_64 主机，或开启 amd64 模拟。
- **下载完成后看不到文件。** 只有任务状态变为 `finish` 才会写入最终文件；较大的
  文件夹需要等待一段时间。
- **需要打开登录窗口。** 访问 <http://localhost:3000/vnc>。

## 安全说明

- **服务本身没有内置鉴权。** 不要把 3000 端口直接暴露到公网。请放在可信局域网、
  Tailscale / WireGuard 等 VPN 之后，或使用带认证的反向代理。`/dl/<token>/<filename>`
  流式链接自带独立过期签名，不会对外暴露夸克账号 Cookie。
- `./wine-data-spark` 包含你的夸克登录会话，请像保护密码一样保护它，
  不要分享给他人。
- 一个容器对应一个夸克账号。需要多账号时，请运行多个容器，并使用不同的
  `SERVER_PORT` 和数据目录。
- 本项目是非官方社区项目，与夸克或阿里巴巴无关。请在遵守夸克服务条款的前提下
  使用。

## 开发

架构说明、资源占用细节和开发命令见
[docs/architecture.md](docs/architecture.md)。常用命令：

```bash
bun install --frozen-lockfile
bun run check
bun run test
```

## 相关文档

- [API 参考](docs/api.md) — 接口、工作流程和 v1 迁移
- [架构与开发](docs/architecture.md)
- [English README](README.md)
