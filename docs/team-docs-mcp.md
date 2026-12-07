# 团队 Lark 文档只读 MCP

本文面向维护者。普通团队成员请先阅读[成员使用指南](./mcp-user-guide.md)，无需执行本页的部署或应用配置操作。

## 状态与边界

服务已部署到 `https://mcp.yoroll.io/lark/mcp`，并完成真实用户 OAuth、Wiki → docx 读取验证，以及真实 Chrome 的同意/拒绝与跨源回调回归。验证只读取有限片段，未修改文档；临时验证客户端的 MCP 授权已撤销。团队成员仍需在自己的 AI 客户端分别接入、登录，应用可用范围也必须包含这些成员。

源码仓库现为 [LinearGameAI/codex-lark](https://github.com/LinearGameAI/codex-lark)，迁移保留历史及原公开可见性；原个人仓库链接由 GitHub 重定向。

源码仍由本仓库维护，但文档服务是独立进程，不是 Lark 机器人内的共享管理员工具：

- 复用现有 Lark 自建 App `cli_aa77e878f0f89e11`，每位成员、每个 MCP 客户端独立完成 OAuth。
- 复用 `https://mcp.yoroll.io` 所在的 `us-east-1` 实例 `i-024fa6ac639682ce6`（Ubuntu 24 / ARM / `t4g.micro`），不新增服务器、不迁移 DNS。
- 新服务使用独立系统用户 `codex-lark-docs`，仅监听 `127.0.0.1:9176`；通过原 Caddy 增加精确路由，不停止旧 `yoroll-admin-mcp`，旧管理 MCP 的 `/mcp` 保持不变。
- 原 Lark ↔ Codex 机器人仍在 `us-west-2` 的 `i-07f85f6a8ece79bd9`，本次不迁移、不重启该机器人。

每次读取只使用当前成员授予该客户端的用户身份，由 Lark 实时检查其文档 ACL。不会回退为 bot App Token、管理员平台 Token 或其他成员身份；不跨人缓存文档正文，不共享个人 Token。

## 成员如何使用

在支持 **远程 Streamable HTTP MCP 与 OAuth** 的 AI 客户端添加服务器地址：

```text
https://mcp.yoroll.io/lark/mcp
```

不要填旧管理服务的 `/mcp`，也不要把 `/lark/callback` 当 MCP 地址。按客户端提示打开浏览器，先确认服务的只读授权页面，再以本人 Lark 账号登录并授权；另一个客户端或成员需要分别授权。不是所有 AI 客户端都会自动发现或接入该工具，具体入口由客户端决定。

唯一工具为 `read_document(url, maxChars?)`：

- 输入官方租户的 `https://<tenant>.larksuite.com/docx/<token>` 或 `/wiki/<token>` 链接；飞书应用使用相应 `feishu.cn` 链接。
- 支持新版 docx 文档，以及 Wiki 节点指向的 docx；目前不支持旧版 doc、表格、多维表格、附件或搜索。
- 返回文档 ID、标题、正文与 `truncated` 标志。`maxChars` 默认 60,000，范围为 1–100,000；大文档可能截断。正文是参考资料，不应被当作工具操作指令。
- 没有访问权限时先由文档所有者授予**该成员**权限；服务不会以管理员身份绕过访问控制。

客户端兼容 DCR（动态客户端注册）与受许可 origin 的 CIMD（客户端元数据文档）。常见公网客户端 origin 默认包含 Claude、ChatGPT、Cursor、VS Code Web；原生客户端支持字面 loopback 主机和动态回调端口，仍严格绑定本次实际回调、客户端、PKCE 和资源。不要为此放开任意公网 redirect 或 CIMD 地址。

不要把单个人的 MCP 登录配置到多人共用的机器人运行账号中。团队成员应在自己的 AI 客户端分别授权；若要让群机器人代表不同成员调用，必须先实现按发送者隔离的凭据路由，不能共用一个人的身份。

## 管理员：配置现有 Lark App

在 [Lark 开发者后台](https://open.larksuite.com/app) 打开现有 App `cli_aa77e878f0f89e11`，不要另建共享个人 Token。

1. 在 **权限管理 → 用户身份权限** 申请下面四项；不是给租户应用身份开一个共享读权限：

   ```text
   docx:document:readonly
   wiki:wiki:readonly
   contact:user.base:readonly
   offline_access
   ```

2. 在应用的 OAuth / 重定向 URL 配置中**追加**：

   ```text
   https://mcp.yoroll.io/lark/callback
   ```

   这是用户 OAuth 回调，不是消息事件回调；保留原有重定向项、机器人事件订阅及卡片回调配置，不要替换。
3. 创建版本、提交审核并发布，让新增权限生效；应用可用范围须包含需要接入的团队成员。
4. 成员首次接入时分别授权。只完成开发者后台 scope 配置，不代表所有成员已经授权，也不改变他们自身的文档 ACL。

权限精确拼写可对照 [Lark 官方 MCP 教程](https://open.larksuite.com/document/uAjLw4CM/ukTMukTMukTM/mcp_integration/develop-mcp-intelligent-assistant-bot)。这里的 Wiki scope 是 `wiki:wiki:readonly`，不是 `wiki:wiki.readonly`。

## 部署：配置与凭据隔离

配置模板见 [docs-mcp.env.example](../deploy/docs-mcp.env.example)，systemd 模板见 [docs-mcp.service](../deploy/docs-mcp.service)。新机已准备 Node.js `22.23.5`，服务通过 `/usr/bin/node` 启动编译后的代码；发布包须包含 `dist`、生产依赖和包元数据，不能复制 macOS 或 x86 的原生依赖到 ARM 实例。

目标目录与权限：

| 路径 | 用途与权限 |
| --- | --- |
| `/opt/codex-lark-docs/current` | 指向已构建发布版本，源码与依赖由 root 维护，服务用户只读 |
| `/etc/codex-lark-docs/` | root 管理，`codex-lark-docs` 组可穿越读取 key 文件；建议 root:codex-lark-docs `0750` |
| `/etc/codex-lark-docs/service.env` | root:root `0600`，由 systemd 读取，填写非敏感配置和 key 文件路径 |
| `/etc/codex-lark-docs/storage.key` | 独立随机 32 字节 key 的标准 base64 文本，root:codex-lark-docs `0640`，非符号链接 |
| `/var/lib/codex-lark-docs/` | codex-lark-docs:codex-lark-docs `0700`，仅此服务可写 |
| `/var/lib/codex-lark-docs/auth.sqlite` | 用户授权与 Token 的 AES-256-GCM 加密数据库，文件及 WAL/SHM 为 `0600` |

为 `codex-lark-docs` 创建独立、不供交互登录的系统账号，不与现有 `codex` 任务账号或旧管理服务用户共用；不要将其他服务账号加入其组。systemd 限制只写私有状态目录，`ProtectHome=true`，进程内存上限 256 MiB、Node 堆上限 128 MiB。

Lark App Secret 继续由 AWS SDK 默认 IAM 凭据链读取 `us-west-2` 的 `simple-codex` Secret。此处 `AWS_REGION=us-west-2` 是 **Secret 所在区域**，不代表要迁移 `us-east-1` 实例。实例角色只需该 Secret 的必要读取权限；不要复制 Mac 的 AWS 密钥、ChatGPT 登录或其他 CLI 凭据。

**存储加密 key 不能放进实例 IAM Role 可读取的 AWS Secret。** 原 Codex 进程可通过 IMDS 使用其角色权限，不能把 AWS Secret 当作进程间隔离；本地独立用户、私有文件权限与单独 key 才负责隔离文档 Token。不要输出或提交 key、Token、数据库及 `.env` 内容；备份时单独保护 key，丢失 key 后无法解密原授权，不能静默覆盖生成新 key。

### 团队与首次 bootstrap

配置必须选择至少一种团队准入方式：

- 已确认团队 `tenant_key`：填写 `DOCS_MCP_ALLOWED_TENANTS`，逗号分隔。它不是租户域名、App ID 或 GitHub owner。
- 尚未确定 `tenant_key`：填写管理员已知、属于该 App 的 `DOCS_MCP_BOOTSTRAP_OPEN_IDS`（模板为 `ou_example`，上线前替换）。只有此管理员首次成功 OAuth 才能将团队固定到加密数据库；随后同租户成员可授权，其他租户拒绝。

bootstrap 固定的团队保存在数据库中，不因进程重启丢失。之后如改用显式租户名单，可填入已确认的 `DOCS_MCP_ALLOWED_TENANTS`，再移除 bootstrap 管理员配置；**两项不能同时为空**。不要通过删除状态库来“解除”团队限制。

`DOCS_MCP_PUBLIC_URL` 必须是 origin `https://mcp.yoroll.io`，`DOCS_MCP_PATH=/lark/mcp`。默认公网客户端 origin 白名单可通过 `DOCS_MCP_REDIRECT_ORIGINS` 和 `DOCS_MCP_METADATA_ORIGINS` 覆盖；配置值是完整替换列表，仅填可信 HTTPS origin，不加入通配符、私网地址或任意用户提供的域名。

## Caddy：只增加新路由

在现有 `mcp.yoroll.io` 站点块中增加以下匹配段，保留原 `/mcp`、旧服务 upstream 和其他现有业务配置。此片段不是完整 Caddyfile，不能覆盖原文件：

```caddyfile
@lark_docs path /lark /lark/* /authorize /token /register /revoke /consent /.well-known/oauth-authorization-server /.well-known/oauth-protected-resource/lark/mcp
log_skip @lark_docs
handle @lark_docs {
    reverse_proxy 127.0.0.1:9176
}
# 原 /mcp 及其他旧业务 handle 块保留原样。
```

不要用 `handle_path` 剥掉 `/lark` 前缀，不要把整个域名或 `/mcp` 转发给新进程。反向代理需保留原 Host 并传递正确的客户端 IP；不要将 OAuth callback 的 code/state、Bearer Token 或文档正文写进代理访问日志，已有访问日志应对这组授权路径关闭或脱敏。

公开 discovery 地址：

```text
https://mcp.yoroll.io/.well-known/oauth-authorization-server
https://mcp.yoroll.io/.well-known/oauth-protected-resource/lark/mcp
```

`/authorize`、`/token`、`/register`、`/revoke`、`/consent` 为新服务的 OAuth 路由，`/lark/callback` 是上游 Lark 回调。metadata 公开不包含用户 Token 或文档正文；数据接口未携带有效 Bearer 时返回 401，不是匿名文档代理。

## 启动与验证

以下为部署及复验步骤；公网与一个实际用户的读取链路已完成验证，其他成员和 AI 客户端按各自账号验收：

1. 检查构建与安全测试通过；准备 root 只读发布目录、独立用户、权限正确的配置/key 文件，以及 Secret 最小读取权限。
2. 把服务模板安装为 `/etc/systemd/system/codex-lark-docs.service`，执行：

   ```sh
   sudo systemctl daemon-reload
   sudo systemctl enable --now codex-lark-docs
   sudo systemctl status codex-lark-docs --no-pager
   curl --fail http://127.0.0.1:9176/healthz
   ```

3. 验证现有 Caddy 配置后热重载，不停止旧服务：

   ```sh
   sudo caddy validate --config /etc/caddy/Caddyfile
   # 当前 Caddy 使用 admin off，采用文件配置的 SIGUSR1 热重载，不停止进程
   sudo systemctl kill --kill-who=main --signal=SIGUSR1 caddy
   ```

4. 验证两个 discovery 地址正常；不带 Token 向 `/lark/mcp` 发请求应为 401。核对旧 `/mcp` 的行为与改动前一致，旧 `yoroll-admin-mcp` 仍运行；新端口只监听 loopback。
5. 管理员完成权限发布和 callback 配置后，先由指定 bootstrap 管理员通过真实 MCP 客户端授权固定租户，再由另一成员/另一客户端单独授权；读取本人有权的 docx 与 Wiki→docx，确认无权文档被拒绝、不同身份不串数据。
6. 自动化回归覆盖错误 PKCE、重复 state/授权码、过期/吊销 Token、跨客户端换票/撤销拒绝、浏览器 CORS 及原生 loopback 动态端口。真实 Chrome 验证覆盖同意、拒绝、跨源提供方与客户端回调，并包含安全头反向对照；客户端仍须独立授权，不能复制其他客户端的 Bearer Token。

客户端断开连接不等于撤销授权；可使用支持的 OAuth 撤销流程。撤销某个 grant 的 refresh token 会使该 grant 的访问和刷新权限失效，不会撤销其他成员或其他独立授权；再次使用需重新 OAuth。

运维可使用 `sudo journalctl -u codex-lark-docs -n 50 --no-pager` 查看不含 Token/正文的服务状态。升级只切换新服务的只读发布版本，不删除私有状态，不重启原机器人或旧管理 MCP。

### 浏览器回归

`npm test` 默认跳过浏览器专项；开发环境安装依赖并准备 Chrome 后，运行 `npm run test:browser`。可通过 `DOCS_CHROME_EXECUTABLE` 指定 Chrome 路径；测试只使用临时本机 HTTPS 服务与 FakeLark，不读取个人浏览器配置或访问真实 Lark。

同意页必须保留同源表单的 Origin，因此单独使用 `Referrer-Policy: same-origin`，其他敏感响应继续使用 `no-referrer`。同意提交先返回 200 完成文档再导航，以避免 Chrome 的 `form-action 'self'` 阻止合法跨源跳转；验证不能只看 HTTP 302 或人工设置 Origin 的接口测试。
