# 静域 · Quiet Mesh

[![CI](https://github.com/giovannizhu/quiet-mesh/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/giovannizhu/quiet-mesh/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/tag/giovannizhu/quiet-mesh?sort=semver&label=release)](https://github.com/giovannizhu/quiet-mesh/pkgs/container/quiet-mesh)

[English](README.md)

面向自建 ZeroTier Controller 的管理控制台。设备加入私有 Network，由 Network owner 审批；控制台展示谁在线、以什么方式连接。

![成员控制台：待审批成员、在线状态、Online since 和路径类型](docs/screenshots/members.png)

## 目录

- [为什么需要 Quiet Mesh](#为什么需要-quiet-mesh)
- [功能](#功能)
- [两种部署](#两种部署)
- [工作原理](#工作原理)
- [环境要求与兼容性](#环境要求与兼容性)
- [快速开始（Docker）](#快速开始docker)
- [上手流程：第一个小时](#上手流程第一个小时)
- [配置项](#配置项)
- [备份与恢复](#备份与恢复)
- [安全模型](#安全模型)
- [常见问题与排错](#常见问题与排错)
- [路线图](#路线图)
- [参与开发](#参与开发)
- [报告安全漏洞](#报告安全漏洞)
- [许可证](#许可证)

## 为什么需要 Quiet Mesh

自建 ZeroTier Controller 之后，成员要通过 Controller 主机上的本地 JSON API 管理，通常是用 `curl` 加上 `authtoken.secret`。这个 token 能控制该 Controller 上的所有 Network，所以不能交给各个 Network 的负责人，而且没有任何记录说明是谁批准或修改了什么。Quiet Mesh 在 Controller 前面加了一个 Web 控制台。由一个 Admin 决定控制台管理哪些 Network；每个 Network 有自己的 Network owner 和独立密码，负责审批待审批成员（Pending member）、编辑 Network config、接收通知，但看不到 Controller 的 token，也看不到其他 Network。Controller 仍然是唯一的数据来源：控制台不创建 Network，也不另存一份成员列表；它的状态丢失了，也不会让任何设备掉线。

## 功能

### Network owner

- **成员表。** 批准或拒绝待审批成员（它们在顶部单独排队）；给成员改名、固定托管 IP、取消授权或删除。所有列都可排序，搜索覆盖名称、Node ID 和 IP，状态筛选可以只看在线、离线或未知的成员。页面可见时每 15 秒自动刷新，刷新后保留排序、筛选和滚动位置，自动刷新也可以关闭。“添加设备”面板给出该 Network 的 `zerotier-cli join` 命令。
- **详情抽屉。** 点击成员表中的任意行，或在连通性、审计和 Network config 中点击成员名称，即可打开抽屉，内容包括 Node ID、托管 IP、授权状态和加入时间；状态、Online since、最后在线、延迟、直连 / 中继路径和客户端版本；管理操作（取消授权和删除前会就地确认；在抽屉中批准待审批成员时，也会一并保存已填写但尚未保存的名称或固定 IP）；以及该成员最近 20 条 Audit event。成员的 Physical IP 只出现在“诊断信息”区，默认折叠，需要手动展开。
- **Online since**（界面中为“上线于”）。成员当前这段连续在线是从什么时候开始的，由后端每 30 秒一次的轮询观察得出。它显示在成员表、抽屉和 CSV 中，后端每次启动时重新计时。
- **Network config。** 查看和编辑 IP 池、路由、DNS、IPv4 和 IPv6 地址分配模式、MTU、组播上限、广播以及 Network 名称。保存前“检查更改”会展示差异；若他人在此期间改过配置，保存会被拒绝；写入后回读 Controller 校验。会删除托管子网路由、让 IP 池落在所有路由之外、让 DNS 配置不完整、或让已授权成员的 IP 失去路由的修改会被拒绝，并列出受影响的成员。流规则、capabilities 和 tags 只读展示。
- **连通性。** 哪些成员直连 Controller、哪些经 Root 中继：既有在线成员的直连 / 中继比例，也有逐个成员的延迟和客户端版本；另外列出 Controller 使用的 Root（Planet 和 Moon），包括它们的地址、延迟以及是否可达。该视图与成员表共用最后更新时间和自动刷新开关，点击任意成员名称可打开详情抽屉。
- **通知。** 出现新的待审批成员时，每个已启用的 Notification channel 都会收到一条纯文本消息，包含 Network 名称、Node ID、客户端版本和首次出现时间；设置了 `PUBLIC_URL` 时还附带控制台链接。channel 可以是 Webhook（Slack、Discord 或任意 HTTP 接收端，可选用 `X-Quiet-Mesh-Signature` 头做 HMAC-SHA256 签名），也可以是经由你自己的 bot 发送的 Telegram 会话。每个 Network 最多 10 个 channel，每个都有自己的消息语言、启用开关、“发送测试消息”按钮，并显示最近一次投递的结果。消息中不会出现 Physical IP、托管 IP 或成员名称。
- **审计。** 通过控制台顶部的“审计”页签进入该 Network 的历史记录：成员变更、Network config 修改、Notification channel 变更和投递失败，并合并了与 owner 相关的 Registry 事件（修改密码、使用认领 / 重置 / 重新绑定链接）。每一行都注明“操作者”：owner、管理员或系统。这是角色而不是具体的人，因为一个 Network 只有一个共用的 owner 密码。可按分组后的事件类型和时间范围（最近 24 小时、7 天、30 天或全部）筛选，点击成员名称可打开详情抽屉。成员事件每个 Network 保留 180 天或 5000 条。事件只记录变更的字段名，不记录名称、IP 或密钥。
- **导出 CSV。** 导出当前筛选和排序后的行：名称、Node ID、托管 IP、状态、是否授权、最后在线、延迟、客户端版本，以及后端提供时的 Online since。数值保持机器可读，表头跟随界面语言，单元格做了防表格公式注入处理。Physical IP 不会被导出。
- **owner 设置。** 修改 Network 密码，修改后该 Network 的其他会话全部失效。在 Cloudflare deployment 中还可以轮换后端 bearer。
- **导航与防误操作。** 顶栏下方的下划线页签用于在成员、审计、Network config、连通性和通知之间切换。在非输入框且无弹窗打开时，`/` 聚焦成员搜索、`r` 手动刷新、`1`–`5` 切换页签。Network config 或通知表单有未保存更改时切换页签会先确认，退出登录前也会弹出确认。

### Admin

- **Registry。** Docker deployment 中会列出 Controller 上的全部 Network，控制台尚未管理的显示为“未启用”。Cloudflare deployment 中由 Admin 按 Network ID 添加。每个 Network 可以有一个只有 Admin 能看到的私有标签，可以禁用、重新启用或删除（需输入完整 Network ID 确认）。支持按 Network ID 或私有标签搜索，并按状态（活跃、待认领、已禁用、未启用）筛选；桌面端配有对齐的表头，危险操作与常规操作分隔显示。删除时还会清除该 Network 在后端上的 Notification channel。
- **Setup link。** 发给 Network owner 的一次性链接：认领（24 小时）、重置丢失的 owner 密码（30 分钟），以及在 Cloudflare deployment 中为迁移后的后端重新绑定（30 分钟）。链接只显示一次，复制按钮带已复制反馈，并在纯 HTTP 环境下 Clipboard API 不可用时自动回退；新链接会撤销之前未使用的链接；未使用的链接也可以手动撤销。签发链接和删除 Network 都需要再次输入 Admin 密码。Docker deployment 中，“由我认领”会在 Admin 自己的浏览器里打开认领页面。
- **Registry 审计。** `/admin/audit/` 列出所有 Network 的 Registry 生命周期事件和 Setup link 事件，每条都注明操作者（owner、管理员或系统），筛选方式与 owner 的审计相同。Admin 看不到成员，也看不到 Network config。
- **公开目录。** 设置 `PUBLIC_DIRECTORY=true` 时，首页以随机的 Public ref 列出已启用的 Network，Network ID 部分遮蔽；否则首页是一个需要手动输入 Network ID 的登录页。

### 所有人

- 中英双语，可在页面顶部切换；主题可选跟随系统、浅色、深色；密码框支持显示 / 隐藏切换；响应式布局适配到 360px 手机宽度，控制台页签自动换行不裁切，移动端以紧凑行展示成员，窄屏顶栏中的 Network ID 采用中间省略，同时保留 Controller 前缀与末尾区分网络的十六进制字符。

| | |
|---|---|
| ![成员详情抽屉](docs/screenshots/member-drawer.png) | ![连通性面板：直连 / 中继比例与 Root](docs/screenshots/connectivity.png) |
| ![Network config 视图](docs/screenshots/network-config.png) | ![暗色主题下的成员控制台](docs/screenshots/members-dark.png) |

截图来自内置的 mock 模式，只包含文档示例值。

## 两种部署

| | Docker deployment | Cloudflare deployment |
|---|---|---|
| 组成 | 与 zerotier-one 同机的一个容器 | Cloudflare Pages + D1，每个 Network 一个后端，经 Cloudflare Tunnel 访问 |
| Network | 自动发现同机 Controller 上的全部 Network | 每个后端严格绑定一个 Network |
| Registry | `data` 数据卷中的 SQLite | D1 |
| 指南 | 下文[快速开始](#快速开始docker) | [docs/cloudflare-deployment.md](docs/cloudflare-deployment.md)（英文） |

两种部署运行同一套 UI、同一套 BFF handler 和同一个后端，角色模型也相同：一个管理 Registry 的 **Admin**，以及每个 Network 各自的 **Network owner**（管理该 Network 的成员）。组件如何协作、安全边界在哪里，见 [docs/architecture.md](docs/architecture.md)（英文）。术语见 [GLOSSARY.md](GLOSSARY.md)。

## 工作原理

ZeroTier 的私有 Network 本身就有加入申请的流程：设备加入后成为一个 `authorized=false` 的成员（Member），处于等待状态。待审批成员指的就是这种成员。批准它就是在 Controller 上设置 `authorized=true`，拒绝它就是删除该成员。Quiet Mesh 不另建申请系统，也不另存一份成员列表。

两种部署由同样的四个组件构成。浏览器只与同源的 BFF 通信。BFF 负责会话、Registry 和 Setup link，并只把固定的一组路由转发给后端。后端是唯一持有 Controller `authtoken.secret`、也是唯一访问 Controller 的组件。下面两张图标出了各个边界的位置，完整说明见 [docs/architecture.md](docs/architecture.md)（英文）。

### Docker deployment

```mermaid
flowchart TB
  browser["浏览器<br/>只持有会话 Cookie"]
  subgraph host["Controller 主机"]
    subgraph container["quiet-mesh 容器：host 网络、只读根文件系统、无 capabilities"]
      bff["UI + BFF，Node.js<br/>默认 127.0.0.1:8380"]
      registry[("Registry<br/>/data/registry.sqlite")]
      backend["后端 zt_auth_api.py<br/>NETWORK_SCOPE=all，默认 127.0.0.1:8381"]
      bstate[("后端状态库<br/>/data/backend/state.sqlite3")]
    end
    zt["zerotier-one Controller<br/>127.0.0.1:9993"]
  end
  targets["Webhook 接收端、Telegram Bot API"]
  browser -->|"会话 Cookie，写操作必须同源"| bff
  bff --- registry
  bff -->|"loopback，固定路由白名单，<br/>每次启动生成的 bearer，X-ZT-Network-ID"| backend
  backend --- bstate
  backend -->|"loopback HTTP，只读挂载的 authtoken.secret"| zt
  backend -.->|"仅用于通知"| targets
```

一个后端服务同机 Controller 上的全部 Network，但每个请求仍限定在一个 Network ID 上，并在访问 Controller 之前校验（[ADR-0001](docs/adr/0001-two-deployments-different-network-binding.md)）。Node 服务进程负责托管后端：后端退出时 Node 进程也随之退出，由容器的重启策略把两者一起拉起（[ADR-0003](docs/adr/0003-docker-container-runs-node-bff-and-python-backend.md)）。

### Cloudflare deployment

```mermaid
flowchart TB
  browser["浏览器<br/>只持有会话 Cookie"]
  subgraph cf["Cloudflare"]
    pages["Cloudflare Pages<br/>UI + BFF"]
    d1[("D1 Registry<br/>后端 origin 和 bearer 以 AES-256-GCM 加密")]
    tunnel["Cloudflare Tunnel"]
  end
  subgraph host["Controller 主机，每个 Network 一台"]
    backend["后端 zt_auth_api.py<br/>NETWORK_SCOPE=single，127.0.0.1:8090<br/>systemd DynamicUser"]
    bstate[("后端状态库<br/>/var/lib/zt-auth-api/state.sqlite3")]
    zt["zerotier-one Controller<br/>127.0.0.1:9993"]
  end
  targets["Webhook 接收端、Telegram Bot API"]
  browser -->|"HTTPS，会话 Cookie"| pages
  pages --- d1
  pages -->|"HTTPS，每个 Network 独立的 bearer，<br/>每个响应都必须回显 X-ZT-Network-ID"| tunnel
  tunnel -->|"主机上的 cloudflared，不开放入站端口"| backend
  backend --- bstate
  backend -->|"loopback HTTP，authtoken.secret"| zt
  backend -.->|"仅用于通知"| targets
```

每个后端都是一个远程的、凭据独立的源站，因此严格绑定一个 Network：它只服务配置的那个 Network ID，响应中的 Network ID 不一致时 BFF 直接拒绝（fail closed）。部署步骤见 [docs/cloudflare-deployment.md](docs/cloudflare-deployment.md)（英文）。

## 环境要求与兼容性

| | |
|---|---|
| **Docker deployment** | 一台运行 zerotier-one 的 Linux 主机，其 Controller 上至少有一个 Network（或使用可选的 `zerotier` Compose profile），以及带 Compose v2 的 Docker。[docs/controller-setup.md](docs/controller-setup.md)（英文）介绍如何搭建 Controller 和它的第一个 Network。容器使用 host 网络。通过 `compose.override.yaml` 运行发布的镜像需要 Compose 2.24 或更高版本（用于 `!reset`）。 |
| **镜像架构** | `linux/amd64` 和 `linux/arm64`。发布工作流在推送前会用假 Controller 对 amd64 镜像做冒烟测试；arm64 镜像会构建，但 CI 中不运行。 |
| **镜像内容** | UI 和 BFF 使用 Node.js 24，后端使用 Python 3.12。不包含 zerotier-one。 |
| **Cloudflare deployment** | 一个可使用 Pages 和 D1 的 Cloudflare 账号。每台后端主机需要带 systemd 的 Linux、Python 3.12（只用标准库）、作为该 Network Controller 的 zerotier-one（[docs/controller-setup.md](docs/controller-setup.md)，英文），以及位于 `/usr/bin/cloudflared` 的 `cloudflared`。构建控制台需要 Node.js 24 和 pnpm 10。 |
| **ZeroTier** | Quiet Mesh 使用 zerotier-one 在 `127.0.0.1:9993` 上的本地 API。peer 表的解析（直连 / 中继、延迟、Root）对照 ZeroTierOne 1.16 的 peer JSON 核对过，后端测试使用的 peer 数据带有 1.14 和 1.16 的版本号。可选的 `zerotier` profile 运行 `zerotier/zerotier:1.14.2`。其他版本未经测试。 |
| **浏览器** | 浏览器测试（`pnpm test:e2e`，在本地运行，CI 不运行）使用 Chromium，覆盖桌面、平板和手机宽度，并带 axe 无障碍检查。其他浏览器未经测试。除非设置 `INSECURE_HTTP=true`，会话 Cookie 只在 HTTPS 或 `localhost` 下有效。 |

## 快速开始（Docker）

需要一台运行 zerotier-one 的 Linux 主机，其 Controller 上至少已创建一个 Network（控制台管理 Network，但不创建 Network），以及带 Compose v2 的 Docker。还没有 Controller？[Controller 设置指南](docs/controller-setup.md)（英文）从一台空白主机讲到建好 Network 并接入第一台设备，包括 `create-network` 命令和 Controller identity 的备份。镜像不包含 zerotier-one：容器使用 host 网络，经 `127.0.0.1:9993` 访问 Controller 本地 API，只需以只读方式挂载它的 `authtoken.secret`。

```bash
git clone <本仓库> quiet-mesh && cd quiet-mesh
docker compose up -d --build
docker compose logs quiet-mesh      # 日志中有一次性的 Admin Setup link
```

1. **Admin Setup link。** 首次启动时，容器日志会输出一个一次性链接，30 分钟内有效，用来设置 Admin 密码。未使用的链接在每次重启时被替换；一旦用过，就不会再生成。如果想直接下发密码，设置 `ADMIN_PASSWORD_HASH`（见[配置项](#配置项)）。
2. **访问控制台。** 控制台监听 `127.0.0.1:8380`。会话 Cookie 带 `Secure` 属性，浏览器只在 HTTPS 或 `localhost` 下保存：可以在前面放一个 TLS 反向代理，并把 `PUBLIC_URL` 设为它的源地址；也可以开 SSH 隧道（`ssh -L 8380:127.0.0.1:8380 host`）后访问 `http://localhost:8380`。如果只通过 ZeroTier Network 访问控制台，`INSECURE_HTTP=true` 可以让纯 HTTP 登录生效，页面会常驻一条警告。
3. **启用 Network。** Controller 上的每个 Network 都显示为“未启用”。启用后会生成一个给 Network owner 的 Setup link，owner 只需设置密码。如果你自己就是 owner，点“由我认领”即可；Admin 密码和 owner 密码仍然相互独立。

主机上还没有 Controller？`docker compose --profile zerotier up -d --build` 会同时运行官方 `zerotier/zerotier` 镜像；先在 `.env` 中设置 `ZT_AUTHTOKEN=./zerotier-one/authtoken.secret`。Controller 上还没有 Network 时，用 `docker compose exec quiet-mesh node /app/server.mjs create-network --name <name> --subnet <ipv4-subnet>` 创建一个（[详情](docs/controller-setup.md#4-creating-a-network)，英文）。

**发布的镜像。** 打 tag 的版本会以 `ghcr.io/giovannizhu/quiet-mesh` 发布 `linux/amd64` 和 `linux/arm64` 两种架构，标签为 `1.0.0`、`1.0`、`1` 和 `latest`。如果不想自己构建，添加一个 `compose.override.yaml`（需要 Compose 2.24 或更高版本）：

```yaml
services:
  quiet-mesh:
    image: ghcr.io/giovannizhu/quiet-mesh:1
    build: !reset null
```

**升级。** 拉取或重新构建镜像后执行 `docker compose up -d`。Registry 和后端状态库在启动时自动迁移；如果数据库由更新的版本写入，容器会拒绝启动，而不是降级它。

## 上手流程：第一个小时

以下以 Docker deployment、空的 `data` 数据卷为例。如果想先在没有 Controller 的情况下看看界面，可以用 mock 模式运行控制台（`cd web && pnpm install && pnpm dev`，见 [CONTRIBUTING.md](CONTRIBUTING.md#run-the-console-in-mock-mode)，英文）。

**Admin**

1. **启动容器。** 执行 `docker compose up -d --build`，然后从 `docker compose logs quiet-mesh` 中找到 Admin Setup link。未设置 `PUBLIC_URL` 时，链接指向 `http://127.0.0.1:8380`，请把主机和端口换成你实际访问的地址。
2. **设置 Admin 密码**（12 到 128 个字符），需在 30 分钟内完成。之后在 `/admin/login/` 登录。
3. **启用 Network。** Registry 中列出 Controller 上的全部 Network，状态为“未启用”。点“启用”会登记该 Network，并提供一个认领用的 Setup link，24 小时内有效，只显示一次。
4. **把 Setup link 交给 Network owner**，请通过私密渠道发送。如果你自己就是 owner，点“由我认领”，并设置一个与 Admin 密码不同的 owner 密码。

**Network owner**

5. **认领 Network。** 打开 Setup link，设置 Network 密码。在 Docker deployment 中认领只需要这一步。随后控制台打开 `/network/deadbeef00c0ffee`，以后也从这里登录（`PUBLIC_DIRECTORY=true` 时也可以从首页进入）。
6. **批准待审批成员。** “添加设备”会给出 `zerotier-cli join deadbeef00c0ffee`。在设备上运行后，它会出现在“待审批”队列中。点“批准”，可以顺便填写名称和托管子网内的固定 IP；或点“拒绝”，这会删除该成员（它仍可再次加入，拒绝不是封禁）。
7. **添加通知渠道。** 在“通知”中选择“添加 Webhook”（公网 HTTPS 地址和可选的签名密钥）或“添加 Telegram”（BotFather 给出的 bot token 和会话 ID），然后点“发送测试消息”。如果希望消息里带控制台链接，请设置 `PUBLIC_URL`。
8. **编辑 Network config。** 在“网络配置”中点“编辑”，例如修改 DNS 服务器或 `192.0.2.0/24` 中的 IP 池，在“检查更改”中确认差异后保存。
9. **查看审计。** 上面的批准、新建 channel 和配置修改都会列出，操作者均为 owner。

接下来：TLS 和其他设置见[配置项](#配置项)；正式使用之前请先看[备份与恢复](#备份与恢复)；Cloudflare deployment 见 [docs/cloudflare-deployment.md](docs/cloudflare-deployment.md)（英文），那里的认领还需要填写后端 origin 和 bearer。

## 配置项

所有配置项都是可选的。把需要修改的项写进 `compose.yaml` 同目录的 `.env`（`.env.example` 列出了它们）。标注 *override* 的项由容器读取，但 `compose.yaml` 不会转发，需要在 `compose.override.yaml` 的 `services.quiet-mesh.environment` 下设置。

| 配置项 | 默认值 | 含义 |
|---|---|---|
| `PUBLIC_URL` | 未设置 | 控制台的外部源地址，例如 `https://mesh.example.com`。用于日志中的 Admin Setup link 和通知消息里的链接（未设置时消息不带链接）。只能是源地址：不含路径、查询参数或凭据。 |
| `PUBLIC_DIRECTORY` | `false` | 设为 `true` 时，匿名首页列出已启用的 Network（Network ID 部分遮蔽）。关闭时首页只有登录入口，需要手动输入 Network ID。 |
| `INSECURE_HTTP` | `false` | 设为 `true` 时，会话 Cookie 去掉 `Secure` 属性和 `__Host-` 前缀，使纯 HTTP 下可以登录，并在每个页面显示警告。此时密码和会话以明文在网络上传输：只在可信网络中使用。 |
| `TRUSTED_PROXIES` | 未设置 | 反向代理的 IP 地址，逗号分隔，例如 `127.0.0.1`。只有当连接的对端是其中之一时，登录限流才按 `X-Forwarded-For` 中最右侧、且本身不在列表里的地址计数。未设置时按连接对端计数，因此在代理后面所有客户端共用一个限额。只列出会覆盖或追加 `X-Forwarded-For` 的代理。 |
| `ADMIN_PASSWORD_HASH` | 未设置 | Admin 密码的校验值；设置后取代 Admin Setup link。用 `docker run --rm -i quiet-mesh:local hash-password` 生成（输入 12 到 128 个字符的密码，再按 Ctrl-D），在 `.env` 中保留单引号，因为值里含有 `$`。 |
| `SESSION_SECRET` | 自动生成 | 会话 Cookie 签名密钥，至少 32 个字符。未设置时首次启动自动生成，保存在 `/data/session-secret`。 |
| `SESSION_TTL_SECONDS` | `28800` | 会话有效期（秒），最长 8 小时（更大或无效的值按 8 小时处理）。*override* |
| `LISTEN_HOST` | `127.0.0.1` | 控制台在宿主机上绑定的地址（host 网络）。 |
| `PORT` | `8380` | 控制台端口。 |
| `BACKEND_PORT` | `8381` | 同容器后端的 loopback 端口；宿主机已占用 8381 时修改。必须与 `PORT` 不同。 |
| `ZT_HOST` | `http://127.0.0.1:9993` | Controller 本地 API，必须是 loopback HTTP 地址。 |
| `ZT_AUTHTOKEN` | `/var/lib/zerotier-one/authtoken.secret` | Controller 的 `authtoken.secret` 在宿主机上的路径，以只读方式挂载（仅 compose 使用）。 |
| `NOTIFY_ALLOW_PRIVATE_TARGETS` | `false` | 设为 `true` 时允许 `http://` 以及内网、loopback 和链路本地的 Webhook 目标，用于局域网内的接收端（Home Assistant、ntfy）。关闭时目标必须是公网 HTTPS，解析出的每个地址都必须是公网地址，并拒绝重定向。 |
| `NOTIFY_COOLDOWN_SECONDS` | `3600` | 同一个 Node ID 在这段时间（秒）内不会被重复通知（60 到 604800）。 |
| `POLL_INTERVAL_SECONDS` | `30` | 后端轮询间隔（秒），用于发现新的待审批成员和跟踪 Online since（5 到 3600）。*override* |
| `ONLINE_WINDOW_MS` | `120000` | 直连成员最后一次收到数据包的时间在这个窗口内即视为在线（1000 到 3600000）。*override* |
| `PEER_CACHE_MS` | `5000` | Controller peer 表一次读取结果的复用时长（0 到 5000）。*override* |
| `CLOCK_SKEW_TOLERANCE_MS` | `5000` | 允许 peer 时间戳超前当前时间的幅度，超前部分按“现在”处理（0 到 60000）。*override* |
| `UPSTREAM_TIMEOUT_SECONDS` | `5` | 后端每次调用 Controller 的超时（1 到 30）。*override* |
| `CLIENT_TIMEOUT_SECONDS` | `10` | 后端入站连接的 socket 超时（1 到 60）。*override* |

Cloudflare deployment 有自己的一组配置项，包括上游白名单 `UPSTREAM_HOST_SUFFIXES`（Network 可以绑定到哪些后端主机名）、`PUBLIC_DIRECTORY`（在该部署中默认开启），以及后端的 `PUBLIC_URL` 和 `NOTIFY_ALLOW_PRIVATE_TARGETS`；`INSECURE_HTTP` 不适用。见 [docs/cloudflare-deployment.md](docs/cloudflare-deployment.md#pages-settings)。

## 备份与恢复

Quiet Mesh 的状态保存在 ZeroTier Controller 之外。丢失这些状态**不会影响 ZeroTier 网络本身**：Controller 在自己的目录（`/var/lib/zerotier-one`）中保存所有 Network、成员、授权、托管 IP、名称、路由和 DNS 设置，设备保持连接；重新配置控制台后，这些内容会原样显示出来。请单独备份 zerotier-one 的目录，那是 Controller 的状态，不属于 Quiet Mesh；其中保存着 Controller identity（Controller 的身份密钥对），丢失后无法找回。[备份 Controller identity](docs/controller-setup.md#3-backing-up-the-controller-identity)（英文）列出了要备份的文件和恢复方法。

Docker deployment 中所有状态都在 `data` 数据卷里：

| 文件 | 内容 |
|---|---|
| `registry.sqlite` | Registry：哪些 Network 已启用、Network owner 密码校验值、Public ref 和私有标签、未使用的 Setup link、Registry 的 Audit event，以及通过 Admin Setup link 设置的 Admin 密码校验值 |
| `backend/state.sqlite3` | 成员、Network config 和 Notification channel 的 Audit event（每个 Network 保留 180 天或 5000 条），Notification channel **及其 Webhook URL、HMAC 密钥和 Telegram bot token**，Online since 记录，以及哪些待审批成员已经通知过 |
| `session-secret` | 自动生成的 `SESSION_SECRET` |

丢失数据卷会丢失以上全部内容：**Registry**（所有 Network 回到“未启用”，owner 需要用新的 Setup link 重新认领；除非使用 `ADMIN_PASSWORD_HASH`，否则要通过新的 Admin Setup link 重新设置 Admin 密码）、**审计**历史、**Notification channel**（需要重新创建；届时已在等待审批的成员不会被补发通知）以及 **Online since**（它在每次启动时本来就会重新计时），并且所有人都会被登出。

在容器停止时复制数据卷即可备份。备份文件含有密钥，请妥善保管。

```bash
docker compose stop quiet-mesh
docker run --rm -v quiet-mesh_data:/data:ro -v "$PWD":/backup debian:trixie-slim \
  tar -czf /backup/quiet-mesh-data.tar.gz -C /data .
docker compose start quiet-mesh
```

`quiet-mesh_data` 的格式是 `<compose 项目名>_data`，确切名称可用 `docker volume ls` 查看。恢复时，在容器停止的状态下用备份替换数据卷内容：

```bash
docker compose stop quiet-mesh
docker run --rm -v quiet-mesh_data:/data -v "$PWD":/backup:ro debian:trixie-slim \
  sh -c 'find /data -mindepth 1 -delete && tar -xzf /backup/quiet-mesh-data.tar.gz -C /data'
docker compose start quiet-mesh
```

旧版本的备份会在启动时自动迁移；新版本的备份会被拒绝。

**认领会清除 Network 的通知配置。** 每次认领都让 Network 从空白开始：认领保存后，控制台会删除后端上该 Network 现有的全部 Notification channel（审计 `channel.deleted`，reason 为 `network_claimed`）。因此，恢复一个比后端状态更旧的 Registry，或把后端迁移到另一个控制台并在那里认领其 Network，都会删除这些 Network 已有的 channel；请在认领后重新创建。重置和重新绑定不会清除 channel。如果后端未能在 5 秒内确认清除，认领仍然成功，owner 会看到旧 channel 可能仍然存在的提示。

Cloudflare deployment 的备份见其指南中的 [Backup and restore](docs/cloudflare-deployment.md#backup-and-restore)：后端状态在 systemd unit 的 `StateDirectory` 中，Registry 在 D1 中。

## 安全模型

- **浏览器只持有会话 Cookie。** Controller 的 `authtoken.secret` 不离开主机；后端 bearer 只保存在 BFF 内（Cloudflare deployment 中加密存于 D1，Docker deployment 中每次启动随机生成）。BFF 只提供固定的路由白名单，不是通用代理，并拒绝重定向。
- **两个相互独立的角色。** Admin 管理 Registry，不能查看或修改成员和 Network config；Network owner 只管理一个 Network。两者使用不同的 Cookie，访问对方的接口都会被拒绝（`401`）。修改、重置密码或禁用 Network 后，该 Network 的 owner 会话立即失效。
- **Network 绑定。** Cloudflare deployment 中每个后端只服务一个 Network，每个响应都必须回显其 Network ID。Docker deployment 中一个后端服务同机 Controller 上的全部 Network，但每个请求仍限定在一个 Network ID 上，并在访问 Controller 之前校验（[ADR-0001](docs/adr/0001-two-deployments-different-network-binding.md)）。
- **只走 loopback。** 后端只允许绑定 loopback 地址，也只访问 loopback 上的 Controller。
- **Controller 不会把自己锁在外面。** 受保护成员（Controller 自身节点）不能被取消授权、删除或改 IP。会删除托管子网路由、让 IP 池落在所有路由之外、或让已授权成员的 IP 失去路由的 Network config 修改都会被拒绝。流规则和私有 / 公开开关不可编辑。
- **Physical IP 不外露。** 成员的传输地址只出现在详情抽屉中默认折叠的诊断区：不会出现在成员表、搜索、CSV、连通性面板、通知或 Audit event 中。
- **密钥只写不读。** Webhook URL、HMAC 密钥和 Telegram bot token 保存后不再返回。Audit event 只记录变更的字段名，不记录名称、IP、密码、token 或请求体。
- **默认防 SSRF。** 除非设置 `NOTIFY_ALLOW_PRIVATE_TARGETS=true`，Webhook 只发往公网 HTTPS 地址，连接固定到校验过的 IP，不走代理，不跟随重定向。
- **请求约束。** 所有写操作都必须同源；JSON 请求体上限 8 KiB；登录和 Setup link 接口有限速（每个调用方每分钟 10 次）。Setup link 一次性有效，只保存哈希：认领链接 24 小时，重置、重新绑定和 Admin Setup link 30 分钟。
- **容器。** 根文件系统只读，丢弃全部 capabilities，并设置 `no-new-privileges`。容器内以 root 运行，仅仅是为了读取属主为 root 的 `authtoken.secret`。

发现安全漏洞？见[报告安全漏洞](#报告安全漏洞)。

## 常见问题与排错

### 纯 HTTP 下登录后立刻掉线

会话 Cookie 带 `Secure` 属性和 `__Host-` 前缀，浏览器只在 HTTPS 或 `localhost` 下保存。可以在前面放一个 TLS 反向代理，并把 `PUBLIC_URL` 设为它的源地址；也可以开 SSH 隧道（`ssh -L 8380:127.0.0.1:8380 host`）后访问 `http://localhost:8380`。如果只通过可信的 Network 访问控制台，`INSECURE_HTTP=true`（仅 Docker deployment）可以让纯 HTTP 登录生效，但密码和会话会以明文传输，每个页面都会显示警告。

### Webhook 投递失败，原因是 `dns_failed`

这发生在 Cloudflare deployment 中：后端主机的 `/etc/resolv.conf` 直接指向一个内网 DNS 解析器（局域网路由器、云厂商 VPC 解析器）。后端的 systemd unit 用 `IPAddressDeny=` 屏蔽了内网地址段，这个解析器也被屏蔽了。用 `sudo systemctl edit zt-auth-api.service` 添加一个 drop-in，在 `[Service]` 下写 `IPAddressAllow=<解析器地址>`。systemd-resolved 的 stub 地址 `127.0.0.53` 属于 loopback，可以直接使用。内网地址上的 Webhook 接收端除了 `NOTIFY_ALLOW_PRIVATE_TARGETS=true` 之外，也需要为它的地址添加同样的 drop-in。Docker deployment 没有这层地址过滤，不受影响。详见 [docs/cloudflare-deployment.md](docs/cloudflare-deployment.md#1-backend-on-the-controller-host)（英文）。

### 中继成员断开后，几分钟内仍显示在线

直连成员在直连路径上最后一次收到数据包的时间不超过 `ONLINE_WINDOW_MS`（默认 2 分钟）时视为在线。中继成员没有可以计时的直连路径，所以只要它还在 Controller 的 peer 表里，就视为在线。ZeroTier 要等它的路径过期后才把它移出 peer 表，这可能需要几分钟。抽屉中的“直连 / 中继”一行可以看出成员适用哪条规则。

### Controller 自身节点无法取消授权

Node ID 等于 Controller 的成员（Network ID 的前 10 位十六进制，例如 `deadbeef00c0ffee` 对应 `deadbeef00`）是受保护成员（Protected member）。后端拒绝对它取消授权、删除或改 IP，以免 Controller 把自己锁在自己的 Network 之外；抽屉中这些操作显示为禁用。它仍然可以改名，并且始终显示为在线。

### 没有备份会丢失什么？

ZeroTier 网络本身不会丢，它保存在 Controller 自己的目录里。丢失 `data` 数据卷会丢失 Registry、审计历史、Notification channel 和 Online since，并让所有人登出。完整列表和命令见[备份与恢复](#备份与恢复)。

### 在反向代理后面，所有人一起触发登录限流

登录和 Setup link 接口对每个调用方限制为每分钟 10 次。在代理后面，所有请求都来自代理的地址，因此所有客户端共用一个限额。把 `TRUSTED_PROXIES` 设为代理的地址（例如 `127.0.0.1`），来自该代理的请求就会按 `X-Forwarded-For` 中最右侧、且本身不在列表里的地址计数。只列出会覆盖或追加该请求头的代理。

### 认领之后通知渠道不见了

认领 Network 时，会删除其后端上该 Network 现有的全部 Notification channel，让每次认领都从空白开始。恢复较旧的 Registry、或把后端迁移到另一个控制台时会遇到这种情况。请在认领后重新创建。重置和重新绑定不会清除 channel。见[备份与恢复](#备份与恢复)。

### Admin 密码忘了

在 Docker deployment 中，用 `docker run --rm -i quiet-mesh:local hash-password` 生成校验值，写入 `.env` 的 `ADMIN_PASSWORD_HASH`，然后执行 `docker compose up -d`。只要设置了 `ADMIN_PASSWORD_HASH`，它总是优先于通过 Admin Setup link 设置的密码。

### Network owner 忘了密码

由 Admin 为该 Network 签发重置用的 Setup link（30 分钟内有效）。owner 设置新密码后，该 Network 的所有旧会话都会失效。

## 路线图

以下是已知的待办事项，不分先后，也不承诺时间：

- **显示 Root 声明的固定地址。** 连通性面板目前显示的是每个 Root 当前的路径地址，而不是为它声明的固定地址（stable endpoint）。
- **按人记录审计身份。** 目前 Audit event 记录的是角色（owner、管理员或系统），因为一个 Network 只有一个共用的 owner 密码，一个部署只有一个 Admin。
- **在发布工作流中对 arm64 镜像做冒烟测试**，目前只运行 amd64 镜像，然后同时发布两种架构。
- **深层文档的中文版**：[docs/architecture.md](docs/architecture.md)、[docs/cloudflare-deployment.md](docs/cloudflare-deployment.md) 和 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 参与开发

欢迎提交 issue 和 pull request。[CONTRIBUTING.md](CONTRIBUTING.md)（英文）介绍仓库结构、如何用 mock 模式开发（不需要 Controller、后端或 Cloudflare 账号）以及如何运行两套测试。后端 API 契约见 [api/api-contract.md](api/api-contract.md)。

提交 pull request 之前，至少运行：

```bash
cd api && python3 -m unittest discover -s tests -v     # 后端
cd web && pnpm verify                                   # lint、类型检查、Vitest、构建
python3 -m unittest discover -s scripts/tests -v        # 发布工作流和文档
```

CI 会运行以上检查，以及 Docker 冒烟测试和真实值扫描。请使用 [GLOSSARY.md](GLOSSARY.md) 中的术语；界面文字要同时提供中文和英文（`web/src/i18n/messages.ts`）；新增配置项要写进两份 README（否则测试会失败）；代码、测试和截图中只使用 `deadbeef00c0ffee`、`192.0.2.0/24`、`example.com` 这类文档示例值。

## 报告安全漏洞

安全问题请不要提交公开 issue，而是通过 GitHub 的私密漏洞报告提交：在仓库的 **Security** 页签中选择 **Report a vulnerability**，或直接打开 [github.com/giovannizhu/quiet-mesh/security/advisories/new](https://github.com/giovannizhu/quiet-mesh/security/advisories/new)。请写明部署方式（Docker 或 Cloudflare）、版本或 commit，以及复现步骤。请用文档示例值代替真实的 Network ID、token 或地址。Quiet Mesh 要保护的内容见[安全模型](#安全模型)。

## 许可证

Quiet Mesh 以 [MIT 许可证](LICENSE)发布。ZeroTier 不属于本项目：zerotier-one 和可选的 `zerotier/zerotier` 镜像是独立的软件，适用 ZeroTier 自己的许可证。
