# Reviewable Sites

给个人私有 ChatGPT Sites 加上划线批注、语音留言和逐条回复。多个独立网站共用一个 Review Desk 评审中心和一个 MCP 插件，各网站自行设计界面。

## 使用方式

- 在正文中选中文字，或对整个段落留言。文字和语音都可以用来追问。
- 勾选「希望立即得到回复」后，Mac 上的监听器将请求交给来源会话下的原生侧聊。来源或归属无法核实时会报错。
- 正式评审时，Codex 逐条复查所有未关闭的讨论。每条答复都可以单独点赞、点踩或撤销评价。回复和评价都不会自动关闭讨论。

## 项目结构

| 目录 | 用途 |
| --- | --- |
| [skills/reviewable-sites](skills/reviewable-sites/SKILL.md) | Codex Skill、浏览器交互逻辑、同源转发和评审规范 |
| [hub](hub/worker/index.js) | 共享评审服务、MCP 工具和 D1 数据库迁移 |
| [listener](listener/side_chat.mjs) | macOS 用户级 launchd 监听器和侧聊归属核验 |

## 接入与测试

当前实现适用于同一所有者的私有站点。公开仓库中的站点域名、Sites 项目 ID 和插件 ID 均为示例值。部署前请替换为自己的配置，并按[站点接入说明](skills/reviewable-sites/references/site_setup.md)配置服务端密钥。即时回复还依赖本地 Codex 桌面端和 macOS 钥匙串，详见[维护说明](AGENTS.md)。

本地测试使用模拟数据。已在 Node.js 26 上验证，可在仓库根目录运行以下命令。

```sh
node --test *.mjs listener/*_test.mjs
```
