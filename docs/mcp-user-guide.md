# 团队 Lark 文档 MCP 使用指南

面向需要在 AI 中阅读公司 Lark 文档的团队成员。配置一次远程 MCP 连接，再用自己的公司 Lark 账号授权，即可让 AI 读取你有权访问的文档。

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
| Scope（仅在客户端要求时填写） | `docs:read` |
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

1. 首先看到本服务的只读授权页，确认客户端名称与回调地址，点击“同意并登录飞书”。
2. 跳转到 Lark，用**自己的公司 Lark 账号**登录并确认授权。页面上的应用名称可能显示 **simple's codex**，这是本服务复用的企业应用，不代表只能在 Codex 中使用。
3. 授权后回到 AI 客户端。某些客户端还需要手动启用连接器或重新打开会话。

在本机 CLI 或编辑器授权时，回调可能是 `http://127.0.0.1:<随机端口>/...`，这是正常的本机回调。浏览器应与发起登录的客户端在同一台电脑上，登录命令应保持运行；不要在另一台电脑或手机浏览器里直接完成这种本机回调流程。

每位成员、每个客户端分别授权。你在一个 AI 中登录，不会自动让其他 AI 或群机器人继承该登录。不要在多人共用的系统账号或 AI 会话中配置个人 Lark 登录，也不要分享密码、Token、验证码或带随机参数的临时授权链接。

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

## 可以读什么

- 当前服务接入的是团队的 **Lark 国际版**，支持官方 `larksuite.com` 租户链接，包括 `example.jp.larksuite.com` 这类地区域名。
- 支持新版文档 `/docx/…`，以及知识库 `/wiki/…` 中指向新版文档的节点；只读指定文档，不会递归读取整个知识库。
- 只使用你的身份和原有文档权限，不会借用管理员或同事的账号；不需要为了此服务单独把每篇文档分享给机器人。
- 当前不支持旧版文档、电子表格、多维表格、附件、图片识别或文档搜索，也没有创建、编辑、删除工具。

当前工具为 `read_document(url, maxChars?)`，默认返回最多 60,000 个正文字符，允许指定 1–100,000。若返回 `truncated: true`，说明没有拿到完整正文；可让 AI 指定更大的 `maxChars` 重新读取，仍超限时提供分章节文档。本工具没有从指定偏移继续读取的参数，不能把重复读取开头当成“读到了下一段”。

读取结果会交给你所使用的 AI 客户端处理，其会话记录按该客户端规则保存；本服务不跨成员缓存正文，也不会把一个成员的个人 Token 分配给其他成员。

## 常见问题

| 现象 | 怎么处理 |
| --- | --- |
| 要求提供“管理员平台 Token” | 检查地址，通常误填成了旧 `/mcp`；改为完整 `/lark/mcp`，认证使用 OAuth。 |
| 直接在浏览器打开 MCP 地址显示 401 或 405 | MCP 地址不是普通网页。在 AI 的 MCP/连接器设置中添加并登录，不要据此判断服务故障。 |
| 提示应用未开放、账号不允许或授权被拒绝 | 确认登录的是自己的公司 Lark 账号；联系团队管理员检查应用可用范围及账号所属团队。普通成员不需要自己创建应用。 |
| 提示 `invalid_scope` 或只读 scope 不匹配 | 如果客户端要求手填 MCP Scope，只填 `docs:read`；不要把 Lark 开发者后台的上游权限名填进这里。 |
| 连接成功，但文档返回 `forbidden` | 先确认本人能在 Lark 打开该文档；请文档所有者授予你阅读权限。仍失败时联系维护者检查接口权限或平台安全限制。重复登录不能替代文档授权。 |
| 返回 `unsupported_document` | 链接类型尚未支持；提供新版 docx 或 Wiki 中的 docx。 |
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
