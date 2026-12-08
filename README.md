# simple's codex · Lark ↔ Codex

通过 Lark 私聊或群聊驱动 Codex 执行任务，使用 Lark 官方 Node SDK 的 WebSocket 长连接、Codex 官方 TypeScript SDK 和 AWS Secrets Manager。机器人消息事件不需要公网 HTTP 回调；文档 MCP 的 HTTPS/OAuth 入口独立部署。

另提供独立运行的[团队文档 MCP 服务](./docs/team-docs-mcp.md)：各 AI 客户端通过成员自己的 Lark OAuth 访问其有权使用的文档，入口为 `https://mcp.yoroll.io/lark/mcp`，不共享个人 Token，也不覆盖原管理 MCP。默认和历史授权保持只读；新增文档创建、纯文本追加及文本块修改能力须显式写授权，发布与验证状态见维护手册。

**给同事接入使用：**[团队 Lark 文档 MCP 成员使用指南](./docs/mcp-user-guide.md)（含 Codex、Cursor、Claude 和 ChatGPT 的配置、授权与常见问题）。

本仓库提供 [GitHub Action](./.github/workflows/ci.yml)：PR 和 `main` push 验证代码，`main` push / 手动运行可发布独立文档 MCP。生产部署须先配置本仓库专用的 AWS OIDC 角色与发布桶；缺配置会明确失败，不会借用其他仓库角色。当前线上状态与配置步骤见[维护手册](./docs/team-docs-mcp.md#github-actions发布文档服务)。该 Action 不部署或重启群机器人。

AWS 当前部署在 `us-west-2` 的 `i-07f85f6a8ece79bd9`（Amazon Linux 2023 / `m7i.xlarge`），服务、Lark 长连接和机器端 Codex 执行已验证；当前实例已启用任务联网。登录、CLI 与服务管理见 [部署说明](./deploy/README.md)。
仓库执行与安全维护约定见 [AGENTS.md](./AGENTS.md)。

## 安装与配置

需要 Node.js >= 22.18、AWS 凭据，以及有 Codex 使用权限的 ChatGPT 账号。

```sh
npm ci
cp .env.example .env.prod
npm run login
```

`npm run login` 启动 Codex 官方浏览器登录。已有 Codex ChatGPT 登录可直接复用。无浏览器的机器可运行 `npm run login:device`，按终端提示在浏览器完成验证；需要账号或工作区启用设备码登录。登录属于服务运行机器上的 Codex，Lark 用户共用该账号的额度；不会给每个 Lark 用户创建独立的 ChatGPT 登录。

修改 [.env.prod](./.env.prod)：

```dotenv
AWS_REGION=us-west-2
AWS_SECRET_ID=simple-codex
LARK_DOMAIN=lark
ALLOWED_OPEN_IDS=ou_你的ID
CODEX_WORKSPACE=/absolute/path/to/your/project
CODEX_SANDBOX=workspace-write
CODEX_NETWORK_ACCESS=false
```

Secret 必须是 JSON，包含 `simple-codex-app-id` 和 `simple-codex-app-secret`。服务使用 AWS SDK 默认凭据链，支持本地 AWS 登录、环境变量、`AWS_PROFILE` 或 IAM role。角色需要对该 Secret 的 `secretsmanager:GetSecretValue`，使用客户管理 KMS 密钥时还需对应的 `kms:Decrypt`。不要把密钥复制到项目配置。

## Lark 应用后台

在 [Lark 开发者后台](https://open.larksuite.com/app) 打开 **simple's codex**：

1. 启用应用的「机器人」能力。
2. 在「权限管理」添加 `im:message.p2p_msg:readonly`（读取用户发给机器人的单聊消息）和 `im:message:send_as_bot`（以应用身份发送消息）。
   群聊另需添加 `im:message.group_at_msg:readonly`（接收 @机器人的群消息）。如果希望群里无需 @ 就能直接下任务，申请 `im:message.group_msg`（获取群组中所有消息，敏感权限），审批发布后生效。机器人必须已加入对应群。
3. 在「事件与回调」选择「使用长连接接收事件」，订阅 `im.message.receive_v1`。
4. 创建并发布版本，将自己加入应用可用范围；如组织要求审批，等待审批后生效。
5. 本机运行 `npm start` 建立连接。首次配置时可先启动连接，再保存后台长连接设置。
6. 在 Lark 中找到机器人并发送 `/whoami`，把返回的 `ou_...` 填入 `ALLOWED_OPEN_IDS`，重启服务。

如果应用实际在中国版飞书后台创建，设置 `LARK_DOMAIN=feishu` 并使用 [飞书开发者后台](https://open.feishu.cn/app)。两套平台的凭据不可混用。

## 使用

```sh
npm run doctor       # 检查 AWS Secret、Lark 应用和 Codex 登录，不显示密钥
npm start            # 前台启动；保持此进程和机器在线
```

在 Lark 私聊发送「检查这个项目的测试失败原因并修复」，机器人创建一张 JSON 2.0 Markdown 任务卡片，后台执行时持续更新同一条消息。卡片展示当前步骤、任务计划、命令的近期输出、阶段性回复和耗时；进度更新合并并限速为最多每 2 秒一次，没有新事件时每分钟刷新耗时。完成、失败、超时或取消均写回原卡片。

进度来自 Codex SDK 实际提供的事件，不保证每个工具都有逐字输出。只展示最近的有限输出，不展示 reasoning 项。最终结果通常保存在同一张卡片；超过卡片容量时，主卡片保留首段并追加补充卡片，避免丢失结果。若最终更新失败，另外发送完整结果；普通命令回复的卡片被明确拒绝时仍可回退纯文本。更新接口使用应用自己发送的共享卡片（`update_multi: true`）。

| 消息 | 功能 |
| --- | --- |
| 普通文本 | 群聊持续使用本群上下文，忙时顺序排队；私聊空闲时续聊、忙时创建独立任务 |
| `/task 描述` | 显式创建独立任务，可连续提交多条 |
| `/tasks` | 查看本群的最近任务及 ID；私聊查看自己的任务 |
| `/continue 任务ID 描述` | 继续指定任务，复用其目录与 Codex 线程 |
| `/result 任务ID` | 查看任务的最近结果 |
| `/whoami` | 查询 Lark open_id，无需事先授权 |
| `/help` | 命令说明 |
| `/status [任务ID]` | 查看任务列表或指定任务状态 |
| `/new [描述]` | 切换新会话；附带描述时立即创建新任务，不取消现有任务 |
| `/cancel [任务ID]` | 取消自己正在执行或排队的任务；多任务时需指定 ID |
| `/login` | 查看本机 ChatGPT 登录说明 |

### 引用消息并回复

在 Lark 中对一条消息选择「回复」，然后 @机器人即可；也可附加“解释一下”“按这个需求实现”等要求。仅 @机器人而没有正文时，默认请求读取并回复被引用的消息。服务通过 `parent_id` 获取直接引用的原消息，仅在没有父消息 ID 时使用 `root_id`，不会把整条回复树或历史群聊读入。

支持引用文本、富文本和消息卡片的可读正文（最多 12,000 字符，超长会标注截断），暂不下载图片、文件或识别图片内容。原文读取失败或类型不支持时，进度卡片会明确提示，不会让 Codex 猜测原文。消息读取在白名单验证之后执行，并校验原消息属于同一聊天；命令回复不额外读取引用。排队和重启会保留引用消息 ID，实际执行时读取当时可见的内容。

在 Lark 后台确认应用拥有 `im:message:readonly`（获取单聊、群组消息）或相应消息读取权限；读取群内原文还需 `im:message.group_msg`，新增权限需审批并发布版本。只有接收 @事件的权限不代表能主动获取原消息。参考 [获取指定消息内容](https://open.larksuite.com/document/server-docs/im-v1/message/get)。

### 用群区分上下文

新建不同的 Lark 群并分别拉入机器人，直接发需求即可，无需 `/session`。群 A、群 B 各自保留 Codex 线程、工作目录和文件修改，可以同时执行。每个群的新消息形成一个新的任务记录和进度卡片，自动衔接上一轮上下文；同群执行期间收到的新消息依次排队，待上一轮完成后复用最新线程和目录。回复旧卡片仍延续本群当前上下文。`/new` 可显式重开本群上下文，`/task 描述` 可显式新建独立上下文，同群仍顺序执行。

多个授权用户用逗号分隔。空白白名单禁止执行任务。只处理授权真人的文本消息，忽略机器人消息和附件。**同群的授权成员共享上下文，也能查询、续聊和取消本群任务；结果会发到群内，所有群成员都可能看到。** 未授权成员不能操作；不同群和私聊相互隔离，私聊仍按发送者隔离。群里只有 @消息权限时，每条请求（含命令）都需 @机器人；只有实际推送到服务的消息会进入上下文，不会自动读取历史群聊。正文开头的结构化 @提及会被去除。

默认同时运行 2 个任务，额外最多排队 20 个；队列满时明确拒绝，取消或完成后自动补位。`MAX_PARALLEL_TASKS` 可设为 1–8，`MAX_QUEUED_TASKS` 可设为 0–100。当前 AWS m7i.xlarge（4 vCPU / 16 GiB）部署设为 4 个并发名额；仓库默认仍为 2。提高并发需评估 CPU、内存和 ChatGPT 额度。`TASK_TIMEOUT_MS` 默认 30 分钟，从任务开始执行时计时，不包括排队。消息 ID 持久化去重一天。

每个新任务使用独立 Git worktree 和 `codex/task-txxxxxxxx` 分支。`CODEX_WORKSPACE` 必须指向已有提交的 Git 仓库根目录。新任务基于该仓库的已提交 HEAD 创建，不会复制原目录里的未提交或未跟踪文件，也不会自动复制 node_modules、密钥或环境配置。需要依赖的项目应在各自目录安装/准备依赖；若需拉取仓库或在线安装依赖，需配置 `CODEX_NETWORK_ACCESS=true`，并确保实例本身的 DNS 与出站网络可用。目录默认保存在 [.data/worktrees/](./.data/worktrees/)，可以通过 `TASK_WORKTREE_ROOT` 更改。

任务卡片会显示 ID、分支及目录，修改保留在对应 worktree，不自动合并回主目录。需要合并时应先检查并提交该任务分支上的修改，再按正常 Git 流程 merge/cherry-pick。完成、取消和失败时不立即删除目录；符合下述安全条件的闲置目录会在每日清理时回收。已有旧版本会话会复用原工作目录和线程，保留原有未提交修改；同一个目录或任务不会被同时执行两次。

### 每日安全清理

服务进程内按北京时间（`Asia/Shanghai`）**每日 00:00** 执行一次，不依赖系统时区或外部 timer。`TASK_CLEANUP_ENABLED` 默认 `true`，设为 `false` 可禁用；`TASK_CLEANUP_RETENTION_DAYS` 默认 `7`，可设为 `0–3650` 的整数，`0` 表示当晚、`1` 表示隔天达到闲置条件后即可清理。服务不在线时不执行，启动后也不补跑错过的清理；不会为清理中断正在运行的任务。

- 只评估服务管理的任务目录，且关联任务均已结束、超过闲置保留期。共享同一 workspace 的任务合并评估；任一关联任务仍是当前上下文、排队中、运行中或正在执行，该目录都保留。主工作目录和非托管目录不清理。
- 可再生产物仅限 `node_modules`、`dist`、`build`、`coverage`、`.next`、`.nuxt`、`.turbo` 目录；同时满足被 Git 忽略、不含 tracked 文件、不是符号链接且不嵌套 Git 仓库时才允许删除。不把源代码当作产物删除；未提交修改、未合并提交和未知 ignored 文件始终保留。产物清掉后，续聊前可能需要重新安装依赖或构建。
- 整个 worktree 仅在工作区干净、无需要保留的文件，且其 HEAD 已被主工作目录 HEAD 包含时，用不带 `--force` 的 `git worktree remove` 移除。任务分支、历史与最近结果保留；已回收整个目录的任务不能 `/continue`，请用 `/task 描述` 创建新任务，旧结果仍可 `/result 任务ID` 查询。
- 日志仅记录清理数量、跳过与失败统计，不记录文件内容或凭据。不要用全局 `rm` 或 `git clean -fdx` 代替这些检查。

当前实例已部署上述清理逻辑，启用北京时间每日 00:00 清理及 7 天闲置保留期。后续配置修改需在没有活跃任务时重启服务；服务正常运行不代表 ChatGPT 已完成登录。

## 执行与凭据边界

默认 `workspace-write` 沙箱，超出文件写入沙箱的操作直接失败；也可以设置 `CODEX_SANDBOX=read-only`。任务命令联网由 `CODEX_NETWORK_ACCESS` 独立控制，仅接受 `true` / `false`，仓库默认 `false`；需要拉取仓库或在线安装依赖时可设为 `true`，配置修改需在无活跃任务时重启服务。它不是服务 AWS/Lark 通信的总开关，也不改变文件写入沙箱、`never` 审批策略或服务用户权限；开启联网不等于 root 权限或宿主机任意写入权限。

GitHub 登录只解决仓库身份与授权，不会开启任务网络。访问私有仓库应在服务运行机器上以 `codex` 用户执行 `gh auth login`、`gh auth setup-git`，并用 `gh auth status` 检查；其他账号登录不能代表 `codex` 用户已授权。已登录仍出现 GitHub DNS 解析失败时，应先检查任务网络开关、实例 DNS 和出站网络，而不是重复登录。具体命令见 [部署说明](./deploy/README.md)。

服务没有聊天端提权命令；执行审批策略是 `never`，不会卡在无人可见的审批提示。SDK 执行时只把必要环境变量传给子进程，不传 AWS/Lark 凭据或 API key。但这不是操作系统级的凭据隔离：Codex 仍可能读取当前系统用户能访问的文件，部署给多人使用时应使用专门系统账号与工作目录。

[.env.prod](./.env.prod)、[.data/](./.data/) 和日志均被 Git 忽略。AWS Secret 只读入服务内存；不记录原始 SDK 错误对象、消息正文或命令输出。任务结果会作为机器人回复发送至 Lark，Codex 自身仍会按本机配置保存历史。ChatGPT 登录缓存由 Codex 管理，切勿上传认证缓存。

状态保存在 [.data/state.json](./.data/state.json)，包含任务提示词、最近结果、目录、线程与消息绑定。一个状态目录只允许运行一个服务实例。正常退出会中止正在执行的任务并保存排队任务；下次启动恢复排队任务，已中断的任务不会自动重跑，可用 `/continue` 继续。若机器崩溃留下锁，确认进程已停止后删除 [.data/state.json.lock](./.data/state.json.lock)。不同机器或不同状态目录无法共享任务调度，不要同时使用相同的工作目录和 worktree 根目录。

去重在执行前落盘，防止重复修改文件。如果进程中途崩溃，旧消息不会自动重新执行；确认文件现状后发送新消息继续。会话重开只切换上下文，不回滚文件。

## 开发验证

```sh
npm test
npm run typecheck
npm run build
```

测试覆盖权限拒绝、群聊隔离与共享上下文、同群排队、四群并行、重启续聊、去重、真实 worktree 同文件并行写入、调度限额与排队、指定任务续聊/取消、重启恢复、旧会话迁移、超时、进度卡片、Secret 校验和中文长消息切分。真实 Lark 端到端验证需要发布应用、配置事件权限并发送一条私聊消息。

官方文档：[Codex SDK](https://developers.openai.com/codex/sdk/)、[Codex ChatGPT 登录](https://developers.openai.com/codex/auth/)、[Lark Node SDK](https://github.com/larksuite/node-sdk)。

团队多用户文档读写的独立服务见 [团队文档 MCP](./docs/team-docs-mcp.md)。
