# 团队 Lark 文档 MCP 使用指南

面向需要在 AI 中阅读或编辑公司 Lark 文档的团队成员。配置远程 MCP 连接，再用自己的公司 Lark 账号授权，即可让 AI 访问你有权使用的文档。**默认只读；写入必须单独请求并确认授权，不会自动升级已有连接。**

普通成员不需要创建 Lark 应用、登录服务器、安装 Lark CLI，也不需要 App Secret、AWS 凭据或管理后台 Token。

## 一分钟了解怎么用

1. 在你使用的 AI 客户端中添加下面的远程 MCP 地址，认证选择 **OAuth**。
2. 按提示打开浏览器，确认只读授权，用自己的公司 Lark 账号登录。
3. 回到 AI 对话，启用该工具，并发送一篇你有权访问的文档链接及阅读要求。

**固定服务地址：**

```text
https://mcp.yoroll.io/lark/mcp
```

| 配置项 | 填写内容 |
| --- | --- |
| 显示名称 | `Yoroll Lark Docs`，也可以自行命名 |
| 传输类型 | HTTP / Streamable HTTP |
| 服务器 URL | `https://mcp.yoroll.io/lark/mcp` |
| 认证方式 | OAuth；使用客户端支持的自动注册 DCR 或 CIMD |
| Scope（仅在客户端要求时填写） | 默认只读：`docs:read`；需要写入：`docs:read docs:write` |
| API Key / 共享 Bearer Token | 不填写 |
| Client ID / Client Secret | 使用自动配置，不填写 Lark 应用的 ID 或 Secret |

注意保留完整路径 `/lark/mcp`。`https://mcp.yoroll.io/mcp` 是另外的管理后台服务，不是本文的文档服务；`/lark/callback` 是浏览器自动使用的授权回调，也不是 MCP 连接地址。

## 选择你的 AI 客户端

只需完成自己所用客户端对应的一节。客户端必须支持远程 MCP 和 OAuth；账户套餐、软件版本和工作区策略可能影响入口是否可用。

### Codex CLI

在**你自己的电脑和系统账号**下执行：

```sh
codex mcp add yoroll-lark-docs --url https://mcp.yoroll.io/lark/mcp
```

如果添加时已自动打开浏览器并完成授权，可以跳过下一条；否则执行：

```sh
codex mcp login yoroll-lark-docs
```

完成浏览器授权后检查配置：

```sh
codex mcp list
```

重新打开或新建 Codex 会话，确认服务及 `read_document` 工具可用，再发送文档链接。

参考：[Codex MCP 官方说明](https://developers.openai.com/codex/mcp/)。

如果你是在自己的独立远程系统账号中运行 Codex，普通本机回调不便使用时，支持该选项的 CLI 可执行：

```sh
codex mcp login yoroll-lark-docs --no-browser
```

按登录命令的交互提示在浏览器授权，并将回调交回**自己正在运行的登录命令**；不要粘贴到 AI 聊天、群或发给同事。不要在团队共用的机器人系统账号下登录个人 Lark。

### Cursor

在个人配置 `~/.cursor/mcp.json`，或项目配置 `.cursor/mcp.json` 的 `mcpServers` 中添加：

```json
{
  "mcpServers": {
    "yoroll-lark-docs": {
      "url": "https://mcp.yoroll.io/lark/mcp"
    }
  }
}
```

如果文件里已有其他 MCP 服务，只添加 `yoroll-lark-docs` 这一项，不要覆盖原配置。

保存后，在客户端的 MCP 管理界面找到此服务，按连接或认证提示完成个人 OAuth；再在 AI 对话中启用工具。配置中不需要添加 `Authorization` 请求头或复制别人的 Token。

参考：[Cursor MCP 文档入口](https://cursor.com/docs/context/mcp)。

### Claude Code

在你自己的系统账号下添加个人配置：

```sh
claude mcp add --transport http yoroll-lark-docs --scope user https://mcp.yoroll.io/lark/mcp
```

打开 Claude Code，在会话中输入：

```text
/mcp
```

选择 `yoroll-lark-docs`，按提示认证，在浏览器完成 Lark 授权。`--scope user` 指本机配置对当前系统用户生效，不是让整个团队共用一个 Lark 登录。

参考：[Claude Code MCP 官方说明](https://code.claude.com/docs/en/mcp)。

### Claude 网页版或远程连接器

如果你的账号支持自定义连接器，进入 **Customize → Connectors → + Add → Add custom connector**，输入本指南的完整服务器 URL。认证选择 **OAuth**，使用自动配置的 CIMD 或 DCR，然后完成个人 Lark 授权。

团队工作区可能需要 Owner 先添加连接器；添加到团队后，每位成员仍需自己点击 **Connect** 并授权。不要选择用全团队共用的 API Key 代替个人登录，也不要把远程 HTTP 服务填成 Desktop 本地 stdio 命令。

参考：[Claude 远程 MCP 连接器官方说明](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)。

### ChatGPT

在具备自定义 MCP 权限的 ChatGPT 网页账号或工作区中，进入 **Plugins → ＋ → Add custom MCP server**，填写服务名称和完整服务器 URL，认证选择 **OAuth**，按提示创建并启用插件，然后完成个人 Lark 授权。

工作区可能要求管理员或获授权的开发者先创建连接，由管理员发布后供成员使用。若没有此入口，先联系 AI 工作区管理员确认账户及权限，不是让 AI 在普通聊天里打开网址就能完成接入。

参考：[ChatGPT 自定义 MCP 官方说明](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)。

## 浏览器授权时会看到什么

1. 首先看到本服务的授权页，确认客户端名称、回调地址和实际申请的权限。只读连接应显示 `docs:read`；写入连接应同时说明 `docs:read docs:write` 及创建、编辑能力。确认后点击“同意并登录飞书”。
2. 跳转到 Lark，用**自己的公司 Lark 账号**登录并确认授权。页面上的应用名称可能显示 **simple's codex**，这是本服务复用的企业应用，不代表只能在 Codex 中使用。
3. 授权后回到 AI 客户端。某些客户端还需要手动启用连接器或重新打开会话。

在本机 CLI 或编辑器授权时，回调可能是 `http://127.0.0.1:<随机端口>/...`，这是正常的本机回调。浏览器应与发起登录的客户端在同一台电脑上，登录命令应保持运行；不要在另一台电脑或手机浏览器里直接完成这种本机回调流程。

每位成员、每个客户端分别授权。你在一个 AI 中登录，不会自动让其他 AI 或群机器人继承该登录。不要在多人共用的系统账号或 AI 会话中配置个人 Lark 登录，也不要分享密码、Token、验证码或带随机参数的临时授权链接。

## 登录有效期

当前策略（24 小时版本已于 2026-12-08 部署并验证，记录见[维护手册](./team-docs-mcp.md#状态与边界)）：

- MCP 访问 Token 最长有效 **24 小时**；支持 OAuth 刷新的客户端可自动续期，不代表每 24 小时都要扫码。
- MCP 刷新 Token 有效 **30 天**。每次成功刷新会轮换 Token，并从该次刷新重新计算 30 天；连续 30 天未刷新则需重新登录。
- 已签发 Token 不会被追溯延长。旧访问 Token 按原期限到期，客户端成功刷新或重新 OAuth 后取得的新 Token 才使用 24 小时策略；无需仅为这次时长调整强制退出原连接。
- 上游 Lark Token 有效期独立，由 Lark 实际返回的期限决定。服务会按需刷新；Lark 授权失效、被撤销或无法刷新时，仍需重新授权。

## 第一次阅读验证

从 Lark 复制一篇你本人能打开的文档链接，直接把**原链接**发给 AI，不需要手动提取文档 ID 或删除地区域名，例如 `example.jp.larksuite.com` 中的 `.jp` 应保留。

可以直接这样提问：

```text
请使用团队 Lark 文档工具读取下面链接。
先确认是否成功读到正文，再总结主要需求、待办事项和需要确认的问题。
如果没有权限或正文未读完整，请明确说明，不要根据标题猜测内容。

【粘贴自己的文档链接】
```

成功时，AI 应实际调用 `read_document`，拿到标题、正文及是否截断的结果。仅看到“已连接”，不代表已经读取了某篇文档。

## 需要 AI 新建或编辑文档

写功能的线上发布状态见[维护手册的状态说明](./team-docs-mcp.md#状态与边界)。服务地址不变，但需要满足以下条件：

1. 团队管理员已为应用开通用户身份的 `docx:document:write_only`、`docx:document:create`、`sheets:spreadsheet:readonly` 和 `sheets:spreadsheet:write_only`，完成版本发布及必要审批，应用可用范围包含你。
2. AI 客户端显式请求 **`docs:read docs:write`**，并由你重新完成 OAuth。旧只读登录、普通刷新或管理员在后台勾选权限都不会自动赋予写能力。
3. 你本人对目标文档或创建位置有对应权限；只能阅读的文档仍不能编辑。

Codex CLI 可在自己的系统账号下重新授权：

```sh
codex mcp logout yoroll-lark-docs
codex mcp login yoroll-lark-docs --scopes docs:read,docs:write
```

这里的 `--scopes` 是 MCP 服务权限，不是 Lark 后台的上游权限名。退出本机登录不等于撤销原服务端授权；授权页应明确显示本次申请写能力。完成后重新打开会话，检查工具列表。

其他客户端若支持配置 OAuth Scope，填写 `docs:read docs:write` 并重新连接；有些客户端会自动发现并请求服务支持的权限，无需手填，以授权页是否明确显示创建、编辑能力为准。若重新连接仍只能请求只读权限，则继续只读，不要自行拼接或修改临时授权/回调 URL。不要为获取写能力复制同事的 Token 或改用共享应用身份。

写授权连接提供以下工具；历史只读连接仍只有 `read_document`：

| 工具 | 用途 |
| --- | --- |
| `get_document_blocks(document, pageToken?, revisionId?)` | 读取块 ID、类型、文本和文档 revision；分页时同时沿用返回的 page token 与 revision ID，读取同一版本快照。 |
| `create_document(title, folderToken?)` | 在本人有权使用的位置创建空白新版文档；未指定文件夹时使用个人默认位置，返回文档 ID。 |
| `append_document(document, text, expectedRevision?)` | 以普通文本段落追加内容；可提供 revision 做写前版本预检查，并携带该操作基版本。 |
| `update_document_block(document, blockId, text, expectedRevision)` | 更新指定文本块；先读取块和 revision，再用该 revision 预检查并作为操作基版本，不替换整篇文档。 |
| `update_sheet_range` | 覆盖独立表格、Wiki 表格或文档内嵌表格中的一个单元格或矩形区域。原值和公式可能被替换。 |

**修改表格**需要重新授权 `docs:read docs:write`，并确认授权页明确包含电子表格编辑。历史文档写授权不会自动升级。先用 `read_document` 检查目标内容，从返回的 `sheets` 选取对应条目。传入原始 `url`、`spreadsheetToken`、`sheetId`，将 `revisionId` 填入 `expectedRevision`。内嵌表格还须传入对应的 `blockId`。

例如，修改 B2 时传入 `"range": "B2", "values": [["已完成"]]`。区域与二维数组行列数必须相同，支持文本、数字和布尔值。每次最多 1,000 个单元格、100 列，每格文本最多 2,000 字符。写前核对版本，无法保证与外部编辑原子隔离。遇到 `revision_conflict` 或结果不确定时先重读核对，避免直接重试。

上述 `document` 可填写所属平台的 docx / Wiki 原始链接，或新建结果中的文档 ID；创建结果不承诺返回可点击链接。追加单次最多 20,000 个字符、50 个段落，每段最多 2,000 个字符；块更新文本最多 2,000 个字符。字符数按 Unicode 字符计算；整个 MCP 请求还受 64 KiB 大小限制，某些文本或 JSON 编码可能更早达到请求上限。超限会拒绝，不会静默截断。

块更新仅支持文本类型，会替换该块文本，可能丢失原来的行内格式；不要用它覆盖需要保留格式的内容，也不会把表格、图片等当作普通文本覆盖。不支持整篇删除或替换、任意富文本、知识库节点管理或修改共享权限。

版本预检查会拒绝已观察到的旧版本，但**不是原子锁**：Lark 的 revision 参数表示操作基版本，不能保证与网页或其他客户端的同时修改原子隔离。对正在多人编辑的内容，修改后仍应核对实际结果。

可以让 AI 这样操作：

```text
请在下面文档末尾追加以下文字，不修改已有内容：
【文档链接】
【需要追加的文字】
```

```text
请先读取下面文档的块与最新 revision，找到“交付日期”所在文本块，
把日期改成我指定的日期，再使用读取到的 revision 更新该块。
若文档版本已变化，请重新读取确认，不要覆盖其他人的修改。
【文档链接与目标日期】
```

写请求不会在超时、网络错误或授权错误后自动重复发送。**返回 `writeMayHaveApplied: true` 表示写入可能已经生效**，不应被当成“确定没写”。若收到此标志或未收到明确成功结果，先核对文档或创建位置，确认是否已经生效，避免重复追加或重复建文档。

## 可以访问什么

- 当前服务接入的是团队的 **Lark 国际版**，支持官方 `larksuite.com` 租户链接，包括 `example.jp.larksuite.com` 这类地区域名。
- 支持新版文档 `/docx/…`，独立电子表格 `/sheets/…` 和指向这两类内容的知识库节点 `/wiki/…`。文档中的内嵌电子表格按出现顺序附在正文后。
- 表格链接带 `?sheet=工作表ID` 时只读该工作表，去掉该参数会依次读取各工作表。每行开头是原始行号，列之间用制表符分隔，省略空行。修改单元格需要新版写授权。若原有授权缺少表格权限，请在管理员发布权限后重新登录授权。
- 只使用你的身份和原有文档权限，不会借用管理员或同事的账号；不需要为了此服务单独把每篇文档分享给机器人。
- 当前不支持旧版文档、多维表格、附件、图片识别或文档搜索。写工具仅在单独写授权后提供上述能力，不提供删除工具。

正文读取工具为 `read_document(url, maxChars?)`，默认返回最多 60,000 个正文字符，允许指定 1–100,000。若返回 `truncated: true`，说明未读取全部内容。请先检查内嵌表格的错误提示。大表可单独提供具体工作表链接。如果是字符数超限，可让 AI 指定更大的 `maxChars` 重新读取，仍超限时提供分章节文档。本工具没有从指定偏移继续读取的参数，不能把重复读取开头当成“读到了下一段”。

读取结果会交给你所使用的 AI 客户端处理，其会话记录按该客户端规则保存；本服务不跨成员缓存正文，也不会把一个成员的个人 Token 分配给其他成员。

## 常见问题

| 现象 | 怎么处理 |
| --- | --- |
| 要求提供“管理员平台 Token” | 检查地址，通常误填成了旧 `/mcp`；改为完整 `/lark/mcp`，认证使用 OAuth。 |
| 直接在浏览器打开 MCP 地址显示 401 或 405 | MCP 地址不是普通网页。在 AI 的 MCP/连接器设置中添加并登录，不要据此判断服务故障。 |
| 提示应用未开放、账号不允许或授权被拒绝 | 确认登录的是自己的公司 Lark 账号；联系团队管理员检查应用可用范围及账号所属团队。普通成员不需要自己创建应用。 |
| 提示 `invalid_scope` 或 scope 不匹配 | 只读连接填 `docs:read`；写连接同时填 `docs:read docs:write`，不能只填 `docs:write`。不要把 Lark 开发者后台的上游权限名填进这里。 |
| VS Code 提示 `invalid_client` / `Client metadata could not be verified` | 先联系维护者检查 CIMD 客户端元数据兼容性；这发生在 Lark 登录前，不是文档权限问题。修复后从客户端重新发起连接，不要修改回调地址或分发共享 Token。 |
| 连接成功，但文档返回 `forbidden` | 先确认本人能在 Lark 阅读或编辑该文档；请文档所有者授予相应权限。仍失败时联系维护者检查接口权限或平台安全限制。重复登录不能替代文档授权。 |
| 后台已加写权限，但没有写工具 | 当前连接可能仍是只读授权；确认服务已发布写版本，让客户端显式请求 `docs:read docs:write` 并重新 OAuth。 |
| 更新返回 `revision_conflict` | 重新读取目标块和最新 revision，确认其他人的修改后再生成新更新；不要强制覆盖。 |
| 返回 `writeMayHaveApplied: true`，或写请求超时/没有明确成功 | 写入可能已经生效。先核对文档或创建位置，再决定是否重新发起；不要盲目重试。 |
| 返回 `unsupported_document` | 链接类型尚未支持；提供新版文档、电子表格或对应 Wiki 链接。 |
| 返回 `invalid_request` 或 `not_found` | 重新复制公司 Lark 的原始文档链接，确认没有截断且文档未被删除；不要手工替换地区域名或文档 token。 |
| 返回 `response_too_large` 或正文被截断 | 使用较短或分章节文档。增加 `maxChars` 不会解除上游响应大小限制；不要让 AI 声称已经读完未返回的内容。 |
| `127.0.0.1` 回调无法连接 | 确认登录命令仍在运行，且浏览器与发起登录的客户端在同一台电脑。重新从客户端触发授权，不要复用别人或旧会话的回调链接。 |
| 出现 `invalid_origin`，或停在旧授权报错页 | 从 AI 客户端重新触发授权，打开新的授权页，不要在旧 `/consent` 页面反复刷新。仍失败请把客户端版本和错误文本发维护者，不要关闭安全校验或粘贴 Token。 |
| AI 没有调用工具，仍说无法打开链接 | 确认连接器已启用、授权完成，必要时重新连接或新建对话；明确要求调用 `read_document`。把网址直接发进聊天不等于已配置 MCP。 |
| 已经拉了 Lark 群或加入机器人，仍不会读取 | 群聊消息通道与个人 MCP 连接是两回事；本文面向各成员自己的 AI 客户端，不会自动把一个人的登录共享给群里的所有人。 |

## 换账号或停止使用

先在客户端断开或移除对应 MCP 连接；需要换账号时，重新触发 OAuth 并选择正确的 Lark 账号。Codex CLI 可先执行：

```sh
codex mcp logout yoroll-lark-docs
```

移除配置或退出本机登录，不应被当作一定已经撤销服务端授权。希望确认撤销时，使用客户端支持的撤销功能或联系维护者协助；不要发送个人 Token 给同事处理。

## 需要帮助时提供哪些信息

告诉服务维护者：你使用的 AI 客户端和版本、发生时间、服务地址，以及不含凭据的错误文本即可。不要发送密码、Token、完整 OAuth 回调 URL，或把私有文档正文贴到公开问题中。

维护者的权限、部署与验证步骤见[团队文档 MCP 维护手册](./team-docs-mcp.md)。
