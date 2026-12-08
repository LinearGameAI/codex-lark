# 执行与维护规范

- 本项目是常驻 Lark ↔ Codex 服务。保留单实例状态锁、按群串行/跨群并发、消息去重和任务独立 worktree；不得为了维护中断活跃任务或破坏任务续聊。
- 凭据、登录缓存、服务状态与源代码必须保护。不要读取或输出不必要的 Secret、`.env.prod`、认证缓存；不要在日志中记录消息正文、文件内容、命令输出或原始 SDK 错误对象。
- 禁止对主工作目录、服务数据或任务目录执行全局 `rm`、`git clean -fdx`、强制 worktree 删除、reset 或覆盖。未提交/未合并代码、未知 ignored 文件和非托管目录均不得自动删除。
- 每日清理在服务进程内按 `Asia/Shanghai` 每日 00:00 运行，离线不补跑；默认启用、闲置保留 7 天，支持 `TASK_CLEANUP_ENABLED=false` 与整数 `TASK_CLEANUP_RETENTION_DAYS=0–3650`（0 当晚、1 隔天）。不得自行添加外部 timer 或改变时间语义。
- 仅清理超过闲置期、已结束且非当前/排队/运行/执行所需的托管任务目录；共享 workspace 必须整体判断，不能只凭一个历史任务已结束就删除。
- 可再生产物白名单仅 `node_modules`、`dist`、`build`、`coverage`、`.next`、`.nuxt`、`.turbo`；删除前必须确认被 Git 忽略、无 tracked 文件、非符号链接、无嵌套 Git 仓库。其他 ignored 文件一律保留。
- 回收整个 worktree 必须确认工作区干净、无应保留文件且其 HEAD 已被主工作目录 HEAD 包含；只用不带 `--force` 的 `git worktree remove`，保留分支、任务历史和结果。已回收任务拒绝续聊并提示 `/task` 新建。
- 清理与调度必须互斥保护，检查失败时跳过而非扩大删除范围。日志仅报告清理数、跳过、失败，不记录内容。保持文档、配置示例与真实行为一致，不得将仓库修改描述为线上已部署。
- 修改清理逻辑必须运行真实临时 Git 仓库的安全测试（保护活跃/共享目录、未提交/未合并代码、tracked/unknown ignored 文件、符号链接、嵌套仓库），并通过 `npm test`、`npm run typecheck`、`npm run build`。

## 文档 MCP 与 OAuth 维护

- 文档访问必须绑定调用用户、客户端和资源，仅调用固定平台、明确白名单内的 API。默认及历史授权保持 `docs:read`；创建或编辑必须由当前用户向当前客户端显式授予 `docs:read docs:write`，不得通过刷新、配置变更或伪造客户端 scope 自动升级只读授权。无权限时不得回退为应用身份或其他人的 Token。文档服务须独立系统账号、私有加密数据库和本机 key 文件，不把成员 Token 或解密 key 配入多人共用的 Codex 账号或实例角色可读 Secret。
- 写工具只提供空文档创建、纯文本追加和带 revision 预检查的文本块更新，不提供任意 HTTP、整篇替换、删除、文档共享权限或知识库节点管理。Lark 的 `document_revision_id` 是操作基版本，预检查加基版本参数不等于原子 compare-and-swap，不得承诺与网页或其他外部客户端的并发修改原子隔离。写入请求发出后不得因超时、网络错误或上游授权错误自动重复发送；返回 `writeMayHaveApplied: true` 或结果不确定时先核对文档现状。扩展写权限、工具或输入范围时同步更新授权文案、成员文档与安全测试。
- OAuth 同意 HTML 使用 `Referrer-Policy: same-origin`；`no-referrer` 会使真实表单 POST 的 Origin 变成 `null`。其他 Token、回调及错误响应仍应禁止外发 referrer，不得为了授权兼容而放开文档数据或同意 POST 的 Origin/cookie/CSRF 检查。
- Chrome 会将 `form-action 'self'` 应用于表单后的跨源 HTTP 重定向；同意 POST 应先返回受控完成文档，再以安全 GET 导航继续，不扩大 CSP 到任意地址。修改授权页、响应安全头或跳转流程时必须运行 `npm run test:browser`，覆盖真实浏览器的跨源同意/拒绝、上游回调及反向安全用例，不能只依赖手工伪造 Origin 的 HTTP 测试。
