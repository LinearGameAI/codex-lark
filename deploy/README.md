# AWS 常驻部署

## GitHub Action 与服务范围

本仓库的 [CI and docs deployment](../.github/workflows/ci.yml) 对 PR、`main` push 和手动运行执行验证。只有 `main` 的 push / 手动运行可以进入文档服务部署；须先由管理员准备**本仓库专用** OIDC 角色和发布桶，并设置 `DOCS_DEPLOY_ROLE_ARN`、`DOCS_DEPLOY_BUCKET` 两个仓库变量。缺少配置会明确失败，而不是跳过部署后显示成功。

该工作流只发布 `us-east-1` 的 `i-024fa6ac639682ce6` 上的 `codex-lark-docs`，**不更新下文 `us-west-2` 的群机器人，也不重启旧管理 MCP 或 Caddy**。详细的权限模板、ARM 打包和发布验收见[文档服务维护手册](../docs/team-docs-mcp.md#github-actions发布文档服务)。Action 已触发或代码验证通过，不等于生产发布成功；24 小时 Token 的线上状态仍以维护手册记录和部署结果为准。

## 当前部署记录（2026-12-07）

- 区域：`us-west-2`；实例：`i-07f85f6a8ece79bd9`。
- 类型：`m7i.xlarge`（4 vCPU / 16 GiB），Amazon Linux 2023 x86_64。
- 存储：20 GiB 加密 gp3 系统盘，另有原业务使用的 8 GiB `/data`；本次未扩容、未修改 `/data`，未新增端口。
- IAM Role：`yoroll-lark-review-prod-Role-meBi5j9TOoBO`，保留原 Session Manager 权限；新增 `CodexLarkReadSimpleCodexSecret`，只允许读取 `simple-codex` Secret。
- `codex-lark` systemd 服务已 enabled / active，部署核验时重启计数为 0；AWS Secret、机器人验证成功，Lark WebSocket 已连接。机器端 Codex 执行已通过验证；如需登录或切换账号，按下述授权步骤操作。
- 这是已有业务机器，原 `yoroll-lark-review` 的两个 Docker 容器仍健康运行；本次未替换、停止原业务，未给 `codex` 用户授予 Docker 组权限。

群机器人采用已测试并校验完整性的源码快照发布。当前实现已提交并推送至 [LinearGameAI/codex-lark](https://github.com/LinearGameAI/codex-lark)，仓库从原个人账号迁入组织；群机器人线上实际版本以发布目录为准，不会因 GitHub main 更新就自动覆盖任务目录。文档 MCP 使用上述独立 Action；远端任务基线仓库保留 deployment 快照提交和原有任务分支，不能对其强制重置或覆盖。

实例、磁盘和公网 IPv4 按 AWS 价格计费。本服务使用出站 Lark 长连接和 Session Manager，不需要为机器人新增公网 HTTP 回调、域名或负载均衡器。

## 连接实例

打开 [EC2 连接页面](https://us-west-2.console.aws.amazon.com/ec2/home?region=us-west-2#ConnectToInstance:instanceId=i-07f85f6a8ece79bd9)，选择 **Session Manager → Connect**。需要先登录有权限的 AWS 账号；浏览器方式不需要本机安装插件。

如使用 Mac 本地 AWS CLI，本机尚未安装 Session Manager plugin，先安装，再连接：

```sh
brew install --cask session-manager-plugin
aws ssm start-session --target i-07f85f6a8ece79bd9 --region us-west-2
```

## 登录 ChatGPT

在 Session Manager 的默认账号终端中切换为服务用户，再执行：

```sh
sudo -iu codex
cd /opt/codex-lark
npm run login:device
```

保持终端命令运行，在浏览器打开终端显示的 OpenAI 地址，输入一次性验证码，用你自己的 ChatGPT 账号完成授权。设备码登录需要在个人账号安全设置或工作区权限中启用。不要把密码、验证码或登录缓存提交到 Git。

完成后，在同一个 `codex` 用户终端检查：

```sh
npm run login:status
npm run doctor
```

首次尚未登录时，`doctor` 的 Codex 登录检查失败是预期现象；Secret 和机器人验证成功并不代表已完成 ChatGPT 授权。通常登录后无需重启即可使用。机器使用自身的登录缓存，不复制 Mac 的 ChatGPT 登录或其他 CLI 认证缓存。

如确需重启，先确认没有活跃任务，再退出回 Session Manager 默认账号执行；不要为了登录中断活跃任务：

```sh
exit
sudo systemctl restart codex-lark
sudo systemctl status codex-lark --no-pager
```

## GitHub 与 AWS 授权

GitHub 授权也应在 `codex` 用户下完成，不复制 Mac 的 GitHub 凭据。在 Session Manager 默认账号下先切换用户：

```sh
sudo -iu codex
gh auth login --hostname github.com --git-protocol https --web
gh auth setup-git
gh auth status
```

GitHub 登录只提供该系统用户的仓库身份与权限，不是任务网络开关。必须在 `codex` 服务用户下检查 `gh auth status`；在 root 或 Session Manager 默认账号中登录，不能代表服务用户已授权。不要复制本机 CLI 认证缓存。

AWS 使用实例 IAM Role，无需复制 Mac 密钥或运行 `aws configure` 写入长期密钥；可检查当前身份：

```sh
aws sts get-caller-identity --region us-west-2
```

## 任务网络访问

`CODEX_NETWORK_ACCESS` 控制任务沙箱中的命令是否允许联网，接受 `true` / `false`，仓库默认 `false`。已登录 GitHub 但任务仍提示无法解析 `github.com` 时，应分别检查该开关、实例 DNS 与出站网络；授权成功不会自动放开 DNS 或命令出站访问。

当前实例 `i-07f85f6a8ece79bd9` 已在无运行或排队任务时部署并重启，显式启用下面的配置。已通过 73 项测试，并使用与服务相同的 Codex 执行器在文件系统沙箱内验证私有仓库 Git 访问成功、宿主机全局目录仍不可写；不是仅在宿主机终端验证联网：

```dotenv
CODEX_NETWORK_ACCESS=true
```

配置保存在 `/opt/codex-lark/.env.prod`，重启方法见上文。启用后仍保留 `CODEX_SANDBOX=workspace-write`、`never` 审批策略和普通 `codex` 系统账号；这不是 root 提权，也不授予宿主机任意文件写入、Docker 组或额外 AWS 权限。

## 目录与服务管理

- 服务入口：`/opt/codex-lark/current` → `releases/20261207-network-014a0396`；根目录的 `src`、`package.json`、`node_modules` 等为兼容软链。
- 持久配置与状态：`/opt/codex-lark/.env.prod`、`/opt/codex-lark/.data`，保留在根目录，不随版本目录切换覆盖。配置只保存区域、Secret 名称、白名单、工作目录和执行参数，不保存 Lark Secret。
- ChatGPT 登录缓存与历史：`/home/codex/.codex`。
- 已提交任务基线：`/srv/codex/workspace`；新任务修改位于 `/opt/codex-lark/.data/worktrees/<任务ID>` 的独立分支。
- 原业务数据：`/data`，不属于本服务的清理或部署范围。

在 Session Manager 默认账号下查看服务和日志：

```sh
sudo systemctl status codex-lark --no-pager
sudo journalctl -u codex-lark -n 50 --no-pager
```

服务异常退出后 systemd 会尝试重启。正常退出会释放状态锁；如果崩溃留下锁，需先确认没有任何服务进程，再按主文档处理遗留锁，部署单元不会无条件删除锁。只能由这个 systemd 单元启动，不要再手动启动第二份 `npm start`。Mac 上的同一机器人服务也应停止，避免 Lark 在多个连接间分发任务。

当前部署使用 `MAX_PARALLEL_TASKS=4`、`MAX_QUEUED_TASKS=20`（仓库默认并发为 2）。更新服务不得覆盖、重置或删除持久状态、配置、认证缓存或任务目录。服务重启会恢复排队任务，运行中的任务标记中断，需用户显式续聊；配置调整及版本切换应等待无活跃任务。重要代码应提交并备份，自动清理不能替代备份。

## 开发 CLI

Amazon Linux 2023 x86_64 的增量安装脚本为 [install-clis-al2023.sh](./install-clis-al2023.sh)，由 root 执行；它不复制凭据、不修改 `/data`、不启动新守护服务，也不改变原 Docker/AWS 配置。本次安装已完成，并以 `codex` 用户验证主要 CLI 可用，可选缺失项为 `None`。安装日志见 `/var/log/codex-lark-cli-install.log`，可选缺失项记录见 `/opt/codex-cli/missing-optional.txt`。

按用户后续要求，开发 CLI 安装清单已精简：移除 Redis/Valkey、SQLite CLI、Taro 和 CMake，脚本不会再次安装或验证这些工具。系统必需的 `sqlite-libs` 等共享库保留，不作为 SQLite CLI 一并清除。安装脚本只负责增量安装，不负责卸载机器上已有的软件。

Docker 不属于本服务的必需 CLI，安装脚本也不再验证其存在；但当前机器的原两个业务容器依赖 Docker，因此暂时保留。卸载 Docker 将中断原业务，需用户先确认范围；本记录不表示 Docker 已卸载或原业务已停止。

当前主要工具清单：

- Node.js `22.23.4` / npm、Corepack、pnpm `9.12.2`、Yarn `1.22.22`、TypeScript `tsc`、Whistle、Volta `1.1.1`。Volta 未自动接管 Node，服务继续使用 `/usr/local/bin/node`。
- Codex CLI `0.170.0`（匹配项目 SDK）、GitHub CLI `2.103.3`。
- Go `1.27.3`、`staticcheck`、`swag`、`go-md2man`；保留系统 Python `3.9`，另装 Python `3.12.16` / pip，可用 `python3.12 -m venv` 为项目创建环境；不替换 AWS CLI 依赖的系统 Python。
- Git LFS、ripgrep `rg`、`jq` 等开发工具。
- 官方 Linux VS Code CLI `code`；安装不自动开启 tunnel，远程访问需另行授权。

不同系统使用对应 Linux 版本，不复制 macOS 二进制、Homebrew 专属库或历史 Node 运行时。部分版本与 Mac 不完全一致，尤其保留现有 Docker/AWS 以免影响原业务。Codex 任务保留 `workspace-write` 沙箱，联网由上文 `CODEX_NETWORK_ACCESS` 独立控制；安装 CLI 不代表授予云账号额外权限或自动放开任务网络。

## 每日任务目录清理

当前部署已包含进程内清理，启用北京时间每日 00:00 清理及 7 天闲置保留期；不需要额外的 cron 或 systemd timer。可在 `/opt/codex-lark/.env.prod` 中覆盖配置，并在无活跃任务时重启服务：

```dotenv
TASK_CLEANUP_ENABLED=true
TASK_CLEANUP_RETENTION_DAYS=7
```

每天北京时间（`Asia/Shanghai`）00:00 执行一次，与实例系统时区无关。保留期是 `0–3650` 的整数，默认 `7` 天；`0` 表示当晚、`1` 表示隔天达到闲置条件后即可清理。设 `TASK_CLEANUP_ENABLED=false` 可禁用。服务离线时不执行，启动后不补跑；清理不停止正在运行的任务。

只处理超过闲置保留期且关联任务全部结束的托管目录；按共享 workspace 聚合保护，当前上下文、排队、运行或正在执行所需的目录均跳过。不把源代码当作产物删除；主工作目录、非托管目录、未提交修改、未合并提交、未知 ignored 文件、登录缓存、服务状态和凭据始终保留。

安全删除范围分为两层：

- **可再生产物：** 仅 `node_modules`、`dist`、`build`、`coverage`、`.next`、`.nuxt`、`.turbo`，必须被 Git 忽略、不含 tracked 文件、不是符号链接且不嵌套 Git 仓库；可能需要重新安装依赖或构建。
- **整个 worktree：** 仅工作区干净、没有需要保留的文件，且 HEAD 已被 `/srv/codex/workspace` 的 HEAD 包含时，通过不带 `--force` 的 `git worktree remove` 回收。分支、任务历史与最近结果不删除；整个目录已回收的任务不能续聊，请 `/task 描述` 新建，旧结果仍可查询。

用上面的 `journalctl` 命令查看清理数量、跳过与失败统计，日志不包含文件内容或凭据。不要人工对服务目录执行全局 `rm` 或 `git clean -fdx`；不要把清理当成备份，重要修改仍应提交并备份。

## 旧 Ubuntu 首次安装脚本

[bootstrap.sh](./bootstrap.sh) 仅适用于**专用空白 Ubuntu 22.04 EC2** 的首次 user-data 安装，不是当前 Amazon Linux 2023 业务机的部署方式。不得在当前实例或其他已有业务机器上执行；它会创建用户、克隆目录并写入服务配置，不适合原地升级或修复。

参考：[AWS Session Manager 登录](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/connect-with-systems-manager-session-manager.html)、[Codex 设备码登录](https://developers.openai.com/codex/auth/)。

群聊按 chat_id 共享上下文，同群顺序执行、不同群并行。后台需发布群消息读取权限，再将机器人加入群；只开 @权限时每条请求需 @机器人，免 @需 `im:message.group_msg` 权限。
