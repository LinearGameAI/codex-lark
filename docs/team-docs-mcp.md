# 团队 Lark 文档 MCP

本文面向维护者。普通团队成员请先阅读[成员使用指南](./mcp-user-guide.md)，无需执行本页的部署或应用配置操作。

## 状态与边界

### 当前已验证状态（2026-12-08）

- 文档 MCP 的 24 小时访问 Token 版本已上线；新签发和刷新换发使用最长 86,400 秒，refresh 仍为 30 天，历史 access token 不被追溯延长。
- [GitHub Action 第 3 次运行](https://github.com/LinearGameAI/codex-lark/actions/runs/48008962321/attempts/3)的验证与 ARM 部署任务均成功。运行中的发布目录为 `docs-a2427639a02c357c80466913765a5bc2a2172aea-48008962321-3`，源码提交为 `a2427639a02c357c80466913765a5bc2a2172aea`；已独立核对进程 cwd、发行包 manifest、私有状态权限及公网入口。
- 文档服务器 `i-024fa6ac639682ce6` 的加密 gp3 根卷 `vol-0875f5535b3718ca1` 已获批准由 8 GiB 在线扩至 20 GiB；根 ext4 文件系统约 18.33 GiB，部署后可用约 11.11 GiB。EFI 与 boot 分区保留，未重启整台实例、旧管理 MCP 或 Caddy。
- 本次根分区曾达到 100%，SSM 命令失败且无执行输出；恢复空间后，SSM 检查命令已返回 `Success / 0`，无需重启 SSM 代理。`PingStatus=Online` 不能单独证明 Run Command 能执行。
- 发布桶变量已配置，专用 OIDC 部署角色为 `arn:aws:iam::875891936489:role/simple-codex`，仅信任本仓库 immutable main subject。原有成员数据库、加密 key、登录状态、旧 release 和失败的 partial 目录均保留。
- 修复期间新增的单用户临时 IAM 恢复组/策略、SSH 入站规则及临时加密快照均已清理；未删除或改写原有 IAM 策略。
- 公网文档健康检查为 200，匿名文档访问为 401；旧管理 MCP 的认证行为保持不变。群机器人仍在另一台 `us-west-2` 实例，不受本次扩盘影响。

### 前序发布与故障记录

服务已部署到 `https://mcp.yoroll.io/lark/mcp`，并完成真实用户 OAuth、Wiki → docx 读取验证，以及真实 Chrome 的同意/拒绝与跨源回调回归。验证只读取有限片段，未修改文档；临时验证客户端的 MCP 授权已撤销。团队成员仍需在自己的 AI 客户端分别接入、登录，应用可用范围也必须包含这些成员。

2026-12-08 已将写版本部署到原地址，发布目录为 `docs-20261208-write-v1`。本地自动化测试 142 项通过（常规入口跳过浏览器专项 1 项）、真实 Chrome 回归 7 项通过，类型检查与构建通过；线上 discovery 已公布 `docs:write`，健康检查与匿名 401 校验通过，旧管理 MCP 和 Caddy 主进程保持不变。

真实用户已完成新增 OAuth，并用专门新建的测试文档完成“创建 → 追加 → 按 revision 修改文本块 → 回读”全链路验证，未修改现有业务文档、未记录正文。测试文档保留在该成员个人空间，标题含“MCP 写入功能验证（测试文档，可删除）”，可由本人删除；验证客户端已发起临时 grant 撤销，不作为任何成员的长期共享登录。

同日追加 VS Code CIMD 兼容修复，当时发布目录为 `docs-20261208-cimd-vscode`。145 项常规测试、7 项真实 Chrome 测试、类型检查与构建通过；实例上验证官方 VS Code 元数据获取与校验成功，公网以该客户端 ID 请求 `docs:read docs:write` 返回读写同意页（200），不再因客户端额外声明 device-code 能力返回 `invalid_client`。这项探测不签发用户 grant；实际连接仍需成员本人完成 OAuth。

MCP 访问 Token 从 1 小时调整为 24 小时的源码已完成，146 项常规测试、类型检查与构建通过。发布包已上传；部署请求遇到 SSM document-worker IPC 异常，后续管理命令也未能返回有效结果，因此**当时尚未核实线上 24 小时策略生效**；后续恢复和成功发布结果见上方当前状态。公网文档健康检查仍为 200；不因管理通道异常重启实例或清除成员授权。该调整不改变上游 Lark Token 或其他授权流程的期限，恢复管理通道后需核对实际发布目录并验证新签发及刷新换发的 `expires_in`。

现已提供本仓库的 push 触发 Action 配置，见下文[GitHub Actions 发布文档服务](#github-actions发布文档服务)。截至本次配置准备，仓库还没有专用的 AWS 部署角色变量；其他仓库的角色不信任 `codex-lark`，不得借用。Action 配置、触发和代码验证均不代表 24 小时策略已在线生效，仍须以实际部署任务的结果为准。

源码仓库现为 [LinearGameAI/codex-lark](https://github.com/LinearGameAI/codex-lark)，迁移保留历史及原公开可见性；原个人仓库链接由 GitHub 重定向。

源码仍由本仓库维护，但文档服务是独立进程，不是 Lark 机器人内的共享管理员工具：

- 复用现有 Lark 自建 App `cli_aa77e878f0f89e11`，每位成员、每个 MCP 客户端独立完成 OAuth。
- 复用 `https://mcp.yoroll.io` 所在的 `us-east-1` 实例 `i-024fa6ac639682ce6`（Ubuntu 24 / ARM / `t4g.micro`），不新增服务器、不迁移 DNS。
- 新服务使用独立系统用户 `codex-lark-docs`，仅监听 `127.0.0.1:9176`；通过原 Caddy 增加精确路由，不停止旧 `yoroll-admin-mcp`，旧管理 MCP 的 `/mcp` 保持不变。
- 原 Lark ↔ Codex 机器人仍在 `us-west-2` 的 `i-07f85f6a8ece79bd9`，本次不迁移、不重启该机器人。

每次访问只使用当前成员授予该客户端的用户身份，由 Lark 实时检查其文档 ACL。默认与历史授权保持 `docs:read`；创建、编辑还需成员向该客户端明确授予 `docs:read docs:write`。不会回退为 bot App Token、管理员平台 Token 或其他成员身份；不跨人缓存文档正文，不共享个人 Token。

## Token 生命周期

当前线上新签发 MCP access token 的有效期为**最长 24 小时**，仍受其绑定 grant 的剩余有效期限制。MCP refresh token 保持 **30 天**；每次成功刷新先消费旧 refresh token，再轮换签发新的 access/refresh token，并把 grant 及新 refresh token 的到期时间设为该次刷新后 30 天。刷新仍只能保留或缩小原 scope，不增加文档权限。

此变更只作用于新签发的 Token，不迁移或改写已有记录：历史 access token 仍按原签发期限到期；有效客户端在正常刷新或重新 OAuth 后取得 24 小时 access token，不需要强制所有成员退出。撤销授权仍即时使其绑定 Token 失效，不因 access token 期限延长而延迟撤销。

上游 Lark access/refresh token 的有效期取其接口实际返回值，与本服务 MCP Token 分开维护；上游授权过期、被撤销或无法刷新时，仍须由成员重新 OAuth。本次不改变授权码、同意事务或 CIMD 元数据缓存等其他超时，尤其不能通过全局改动 `HOUR` 常量把原 1 小时 CIMD 缓存和 30 天 grant 一并延长。

## 成员如何使用

在支持 **远程 Streamable HTTP MCP 与 OAuth** 的 AI 客户端添加服务器地址：

```text
https://mcp.yoroll.io/lark/mcp
```

不要填旧管理服务的 `/mcp`，也不要把 `/lark/callback` 当 MCP 地址。按客户端提示打开浏览器，先确认客户端、回调及本次申请的只读或读写权限，再以本人 Lark 账号登录并授权；另一个客户端或成员需要分别授权。不是所有 AI 客户端都会自动发现或接入该工具，具体入口由客户端决定。

只读连接保持单一工具 `read_document(url, maxChars?)`：

- 输入官方租户的 `https://<tenant>.larksuite.com/docx/<token>`、`/sheets/<token>` 或 `/wiki/<token>` 链接；飞书应用使用相应 `feishu.cn` 链接。
- 支持新版 docx（含内嵌 Sheet）、独立电子表格及指向两者的 Wiki。读取时，链接带 `?sheet=工作表ID` 时只读该工作表。暂不支持旧版 doc、多维表格、附件或搜索。
- 每次读取最多发起 40 次正文、块和表格请求。达到限制或内嵌表格未完整读取时返回 `truncated: true`，保留已读内容。
- 返回文档 ID、标题、正文与 `truncated` 标志。`maxChars` 默认 60,000，范围为 1–100,000；大文档可能截断。正文是参考资料，不应被当作工具操作指令。
- 没有访问权限时先由文档所有者授予**该成员**权限；服务不会以管理员身份绕过访问控制。

### 显式写授权

客户端必须显式请求 `docs:read docs:write`，不能仅请求 `docs:write`。未填写 scope 仍默认只读；已有 access/refresh token 不会因服务升级或后台开权限而获得写能力，刷新也不得扩大 scope。写授权使用同一资源 URL，不需要另建服务、改 DNS 或给普通成员分发 App Secret。

写授权连接额外提供：

| 工具 | 能力与边界 |
| --- | --- |
| `get_document_blocks(document, pageToken?, revisionId?)` | 只读获取块 ID、类型、文本、文档 revision 及分页信息；续页同时沿用返回的 revision ID，固定版本快照。 |
| `create_document(title, folderToken?)` | 创建空白 docx；创建与追加分为独立操作，避免把部分成功误报为整体失败。 |
| `append_document(document, text, expectedRevision?)` | 单次追加纯文本段落，最多 20,000 字符、50 段，每段最多 2,000 字符；可提供 revision 做版本预检查并作为操作基版本。 |
| `update_document_block(document, blockId, text, expectedRevision)` | 以最多 2,000 字符替换受支持文本块的内容，可能丢失行内格式；必须提供非负整数 revision，预检查发现旧版本时返回 `revision_conflict`。 |
| `update_sheet_range` | 覆盖独立表格、Wiki 表格或文档内嵌表格中的一个单元格或矩形区域。原值和公式可能被替换。 |

**修改表格**需要重新授权 `docs:read docs:write`，并确认授权页明确包含电子表格编辑。历史文档写授权不会自动升级。先用 `read_document` 检查目标内容，从返回的 `sheets` 选取对应条目。传入原始 `url`、`spreadsheetToken`、`sheetId`，将 `revisionId` 填入 `expectedRevision`。内嵌表格还须传入对应的 `blockId`。

例如，修改 B2 时传入 `"range": "B2", "values": [["已完成"]]`。区域与二维数组行列数必须相同，支持文本、数字和布尔值。每次最多 1,000 个单元格、100 列，每格文本最多 2,000 字符。写前核对版本，无法保证与外部编辑原子隔离。遇到 `revision_conflict` 或结果不确定时先重读核对，避免直接重试。

`document` 支持严格校验的官方 docx / Wiki URL 或文档 ID。Wiki 链接只解析为底层 docx 后读写正文，不管理知识库节点。不提供删除、整篇替换、任意 HTTP、任意富文本或共享权限管理。

字符上限按 Unicode 字符计算，且保留 MCP 请求体 64 KiB 上限；JSON 转义及多字节文本可能提前触发体积限制。超限拒绝，不静默截断、不拆分为多次写入。

`expectedRevision` 用于版本预检查，并以 Lark 的 `document_revision_id` 传递操作基版本。该参数不是平台承诺的原子 compare-and-swap：检查与写入之间，网页或其他外部客户端仍可能修改文档。不得将预检查描述为原子锁或保证不会发生并发覆盖；多人协作时应核对写入结果。

实际写操作必须再次验证 access token 的用户、客户端、资源及 `docs:write`，不能信任客户端传入的 scope 或借用同 grant 的更高权限。只有目标成员原本有编辑权限才可修改；只读授权继续可用。写请求发出后不因超时、网络或上游授权错误自动重试；返回 `writeMayHaveApplied: true` 表示写入可能已成功，须先核对文档或创建位置，不能把该错误误判成确定未写、直接重试。

本机已验证支持 `--scopes` 的 Codex CLI 可用：

```sh
codex mcp logout yoroll-lark-docs
codex mcp login yoroll-lark-docs --scopes docs:read,docs:write
```

其他客户端需能请求上述 MCP scopes，可由客户端自动发现，也可在其提供的 Scope 字段配置；以授权页显示的实际权限为准。若重新连接仍只能申请只读，则继续只读，不能通过手工篡改临时授权/回调链接绕过同意流程。成员操作说明见[使用指南](./mcp-user-guide.md#需要-ai-新建或编辑文档)。

客户端兼容 DCR（动态客户端注册）与受许可 origin 的 CIMD（客户端元数据文档）。常见公网客户端 origin 默认包含 Claude、ChatGPT、Cursor、VS Code Web；原生客户端支持字面 loopback 主机和动态回调端口，仍严格绑定本次实际回调、客户端、PKCE 和资源。不要为此放开任意公网 redirect 或 CIMD 地址。

VS Code 的公开 CIMD 文档为 `https://vscode.dev/oauth/client-metadata.json`，其 `grant_types` 还声明 device-code 能力。CIMD 描述的是客户端的能力集合：服务要求支持 `authorization_code`，仅保留自身支持的 `authorization_code` / `refresh_token`，再严格校验并缓存；不会因此开放 device-code 登录或换票。DCR 仍拒绝申请不支持的 grant。不要为了兼容而跳过客户端 ID、公开域名、响应大小、回调来源、认证方式或 PKCE 校验。

不要把单个人的 MCP 登录配置到多人共用的机器人运行账号中。团队成员应在自己的 AI 客户端分别授权；若要让群机器人代表不同成员调用，必须先实现按发送者隔离的凭据路由，不能共用一个人的身份。

## 管理员：配置现有 Lark App

在 [Lark 开发者后台](https://open.larksuite.com/app) 打开现有 App `cli_aa77e878f0f89e11`，不要另建共享个人 Token。

1. 在 **权限管理 → 用户身份权限** 保留下面五项基础权限；不是给租户应用身份开共享权限：

   ```text
   docx:document:readonly
   sheets:spreadsheet:readonly
   wiki:wiki:readonly
   contact:user.base:readonly
   offline_access
   ```

   发布电子表格只读权限后，已有成员需重新登录授权才能获取新权限。

   需要文档写入时，在同一**用户身份**分类另外申请：

   ```text
   docx:document:write_only
   docx:document:create
   sheets:spreadsheet:write_only
   ```

   这三项权限分别用于编辑 docx、创建 docx 和写入电子表格。无需为了编辑 Wiki 中的 docx 正文无条件开放整套 Wiki 管理或文档共享管理权限。

2. 在应用的 OAuth / 重定向 URL 配置中**追加**：

   ```text
   https://mcp.yoroll.io/lark/callback
   ```

   这是用户 OAuth 回调，不是消息事件回调；保留原有重定向项、机器人事件订阅及卡片回调配置，不要替换。
3. 创建版本、提交审核并发布，让新增权限生效；应用可用范围须包含需要接入的团队成员。
4. 成员首次接入时分别授权；已有只读成员仅在需要写入时重新请求 `docs:read docs:write` 并 OAuth。只完成开发者后台 scope 配置，不代表所有成员已经授权，也不改变他们自身的文档 ACL。

权限精确拼写可对照 [Lark 官方 MCP 教程](https://open.larksuite.com/document/uAjLw4CM/ukTMukTMukTM/mcp_integration/develop-mcp-intelligent-assistant-bot)。这里的 Wiki scope 是 `wiki:wiki:readonly`，不是 `wiki:wiki.readonly`。

Lark 上游权限名与本服务 MCP scope 是两层：`docx:document:write_only` / `docx:document:create` 由服务在显式写授权时向 Lark 请求；客户端只填写 `docs:read docs:write`。刷新用户 Token 不得绕过原有授权，平台拒绝时不得改用应用身份。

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

## GitHub Actions：发布文档服务

[工作流](../.github/workflows/ci.yml) 使用 GitHub-hosted runner，不在业务实例注册公共仓库的 self-hosted runner：

- PR、`main` push 和 `workflow_dispatch` 都运行单元/集成测试、类型检查、构建、部署安全测试及真实 Chrome 授权回归。验证任务仅有 `contents: read`，不申请 AWS 凭据。
- 部署任务只接受 `main` 的 push 或手动运行，具有 `contents: read` 和 `id-token: write`，通过 OIDC 换取短期 AWS 凭据。PR 不执行部署，不配置长期 AWS Access Key 或个人 CLI 登录缓存。
- x64 验证产生纯 JavaScript `dist`，ARM runner 为同一个提交安装 ARM 生产依赖、运行不使用真实成员 Token 的发行包 smoke，再打包；这些步骤在请求 AWS 凭据之前完成。不会把 macOS/x64 的 `node_modules` 复制到 ARM 业务机，也不在小内存业务机执行完整 `npm ci`。
- 部署只面向 `us-east-1` 的 `i-024fa6ac639682ce6`。工作流串行发布且不取消进行中的部署；远端发布锁防止重叠切换。仅切换 `codex-lark-docs` 的独立发布版本，保留私有数据库、key、环境文件及旧发布目录，不更新群机器人、旧管理 MCP 或 Caddy。

### 管理员准备专用 OIDC 角色

已有 `yoroll-admin-mcp-github-deploy` 的信任范围属于 `yoroll-admin-mcp`，不能用于本仓库。由 AWS 管理员为 `codex-lark` 创建或选择专用部署角色，参考：

- [信任策略模板](../deploy/github-docs-trust-policy.json)：绑定本仓库不可变 ID 与 `main`，受众为 `sts.amazonaws.com`。本仓库当前启用不可变 subject，精确值为 `repo:LinearGameAI@239332208/codex-lark@1462462939:ref:refs/heads/main`；不能套用不含 ID 的旧 subject 或改成组织通配符。
- [权限策略模板](../deploy/github-docs-permissions-policy.json)：先将 `<DOCS_DEPLOY_BUCKET>` 替换为管理员指定的发布桶名，只允许写入 `releases/codex-lark-docs/*`、向这一台实例发送 `AWS-RunShellScript`，以及读取命令执行状态。模板不授予 Secrets Manager、IAM 修改或直接数据库读取权限；部署脚本也不读取成员 Token 或 key 内容。

角色的 `ssm:SendCommand` 允许在指定实例上运行系统级发布脚本，因此只应信任本仓库受控的 `main`，不能给任意 PR 或其他仓库复用。角色信任采用分支 subject；若日后增加 GitHub Environment，需先核对实际 OIDC subject 并对应调整信任，不能直接沿用本模板。相关原理见 [GitHub 官方 OIDC 文档](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws)。

发布桶必须保持私有、支持工作流使用的 SSE-S3（AES256）加密，并且**实例自己的 IAM Role**另有 `s3:GetObject` 权限读取该桶的 `releases/codex-lark-docs/*`。这是实例下载发行包所需的权限，不要把实例的应用 Secret 或文档存储 key 放进发布桶。加密 key 仍只存于既有的本机私有文件。

### 配置仓库变量并触发

在仓库 **Settings → Secrets and variables → Actions → Variables** 配置两个非敏感变量：

| 变量 | 内容 |
| --- | --- |
| `DOCS_DEPLOY_ROLE_ARN` | 上述专用 OIDC 部署角色 ARN，账号为 `875891936489`。 |
| `DOCS_DEPLOY_BUCKET` | 管理员授权的发布桶名，不填完整 S3 URL。 |

本次只提交工作流和策略模板，不自动创建角色、修改其他角色信任或填入个人 AWS 凭据。未设置这两个变量时，部署任务会在第一步明确报错并退出；验证任务仍可独立证明代码检查结果，不能把它当作部署成功。

正常 push 到 `main` 即触发整个工作流；重试或人工发布时，可在 Actions 中选择 **CI and docs deployment → Run workflow → main**。Action 构建、ARM 打包与部署都使用同一个提交；任意第三方 Action 均固定完整提交 SHA。工作流会临时把公开 npm 镜像地址替换为官方 registry，并禁止依赖 lifecycle scripts，不把此构建时替换写回仓库。

### 发布结果与失败处理

发行包通过 [ARM 打包器](../deploy/package-docs-release.py) 白名单打包，由 [Action 部署驱动](../deploy/docs-mcp-action-deploy.py) 上传到发布桶并提交 SSM 命令。远端 [发布脚本](../deploy/docs-mcp-remote-deploy.sh) 先验证包、平台、空间及 [Token smoke](../deploy/docs-mcp-smoke.mjs)，再原子切换；新启动失败或健康验证失败时触发回滚，尝试恢复物理旧 release，不清除状态。编译模块 smoke 验证新签发和刷新后的 `expires_in` 约为 86,400 秒、refresh 仍为 30 天，不使用真实用户授权，也不修改真实文档。

Action 不输出 SSM 原始命令正文或执行输出，不记录成员文档或 Token。成功发布还须验证文档服务 PID 的实际工作目录对应新 release、服务健康、匿名 MCP 请求为 401，以及旧管理 MCP / Caddy PID 未变化。**SSM worker 的 IPC 故障不会因为改用 GitHub 身份自动恢复**：失败或超时必须如实报告，先核对实例实际状态，不盲目重复切换，也不把 Action 已触发或健康页 200 当成完整发布成功。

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

以下为部署及复验步骤；公网与一个实际用户的读取链路已完成验证。新增写版本须另做以下读写回归与真实验收，其他成员和 AI 客户端按各自账号验收：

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
5. 管理员完成权限发布和 callback 配置后，先由指定 bootstrap 管理员通过真实 MCP 客户端授权固定租户，再由另一成员/另一客户端单独授权；读取本人有权的 docx、内嵌 Sheet、独立电子表格及对应 Wiki 节点，确认无权文档被拒绝、不同身份不串数据。
6. 自动化回归覆盖错误 PKCE、重复 state/授权码、过期/吊销 Token、跨客户端换票/撤销拒绝、浏览器 CORS 及原生 loopback 动态端口。真实 Chrome 验证覆盖同意、拒绝、跨源提供方与客户端回调，并包含安全头反向对照；客户端仍须独立授权，不能复制其他客户端的 Bearer Token。
7. 写版本回归必须证明历史只读 token 不展示、也不能调用写工具；refresh 不能增权；显式写同意页和上游 scope 正确；不同用户/客户端不串身份；无权及冲突不改用管理员身份、不自动重试写请求。运行 `npm test`、`npm run typecheck`、`npm run build` 和 `npm run test:browser`。
8. 管理员完成写权限发布后，由本人在独立客户端新建专门测试文档，验证创建、追加、按 revision 更新与只读连接拒写。不要在生产业务文档上做破坏性测试，也不要把 FakeLark 或健康检查结果写成真实写入成功。记录测试文档和授权的处置情况，不输出正文、Token 或完整回调 URL。

客户端断开连接不等于撤销授权；可使用支持的 OAuth 撤销流程。撤销某个 grant 的 refresh token 会使该 grant 的访问和刷新权限失效，不会撤销其他成员或其他独立授权；再次使用需重新 OAuth。

运维可使用 `sudo journalctl -u codex-lark-docs -n 50 --no-pager` 查看不含 Token/正文的服务状态。升级只切换新服务的只读发布版本，不删除私有状态，不重启原机器人或旧管理 MCP。

### 浏览器回归

`npm test` 默认跳过浏览器专项；开发环境安装依赖并准备 Chrome 后，运行 `npm run test:browser`。可通过 `DOCS_CHROME_EXECUTABLE` 指定 Chrome 路径；测试只使用临时本机 HTTPS 服务与 FakeLark，不读取个人浏览器配置或访问真实 Lark。

同意页必须保留同源表单的 Origin，因此单独使用 `Referrer-Policy: same-origin`，其他敏感响应继续使用 `no-referrer`。同意提交先返回 200 完成文档再导航，以避免 Chrome 的 `form-action 'self'` 阻止合法跨源跳转；验证不能只看 HTTP 302 或人工设置 Origin 的接口测试。
