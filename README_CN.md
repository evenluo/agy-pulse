<div align="center">
  <img src="assets/logo.svg" width="96" height="96" alt="agy-pulse logo" />
  <h1>agy-pulse</h1>
  <p><strong>在 Google Antigravity 侧栏里查看 Context 窗口、Prompt Cache、费用和延迟。</strong></p>
  <p>
    <a href="https://github.com/evenluo/agy-pulse/actions/workflows/ci.yml"><img src="https://github.com/evenluo/agy-pulse/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg" alt="Node.js >= 20" />
    <img src="https://img.shields.io/badge/dependencies-0-brightgreen.svg" alt="Zero dependencies" />
  </p>
  <p><a href="README.md">English</a></p>
</div>

agy-pulse 是一个原生 [Antigravity Sidecar](#工作原理)。它针对当前对话显示三类信息：

- **离自动压缩还有多远。** Antigravity 传统上在约 256k Token 时触发上下文压缩（来自[社区实测](https://github.com/google-antigravity/antigravity-cli/issues/878)），远低于模型的 1M 窗口；较新的模型可能通过 RPC 返回更高阈值（例如 Gemini 4 Neon 为 512k），Antigravity CLI `v1.5.15+` 也支持通过 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 覆盖。RPC 提供阈值时，agy-pulse 以宿主的值为准，同时显示这两条线；对按提示词长度分档计价的模型，还显示开始按长上下文价格计费的 200k 线。
- **按 API 标价折算的会话费用。** 按模型分别计算，包含长上下文阶梯价和按日期生效的调价，并显示 Prompt Cache 节省的金额。
- **时间花在哪里。** 首字延迟（TTFT）、端到端 TPS 和纯解码 TPS，并把 Thinking Token 与可见输出分开。

它运行在 Antigravity 右侧辅助栏中，除 Node.js 外没有任何依赖，只读取本机数据。

<p align="center"><img src="docs/screenshot-zh.png" width="640" alt="agy-pulse 面板：距自动压缩的 Context 用量、速度、缓存命中率、分模型费用、趋势图和每轮明细" /></p>

<sub>截图由 <code>test/fixtures/demo</code> 中的合成数据渲染。</sub>

## 安装

需要 `PATH` 中有 Node.js 20 或更高版本。

```bash
git clone https://github.com/evenluo/agy-pulse.git
node agy-pulse/install.mjs
```

安装脚本把 Sidecar 复制到 `~/.gemini/config/sidecars/context-monitor/`，在 `~/.gemini/config/config.json` 中设置 `sidecars["context-monitor"].enabled = true`，并在已安装 Antigravity CLI 时把 `~/.gemini/antigravity-cli/settings.json` 中的 `statusLine` 指向 `statusline.mjs`（显示模型与推理强度、Git 分支、轮次与压缩次数、Context 进度条、Prompt Cache 命中率、会话累计 Token/费用及会话平均 TPS）。你自己配置的 `statusLine` 会保留。这两个文件中的其他设置保持不变。如果任一文件不是合法 JSON，安装脚本停止运行，不修改任何文件。

其他安装方式：

| 方式 | 命令 | 结果 |
| :--- | :--- | :--- |
| 插件包（Sidecar + Agent Skill） | `node agy-pulse/install.mjs --plugin` | 把仓库复制到 `~/.gemini/config/plugins/context-monitor/` 并启用。 |
| Antigravity CLI | `agy plugin install https://github.com/evenluo/agy-pulse`，然后运行 `node ~/.gemini/config/plugins/<插件目录>/install.mjs` | 第二条命令启用已安装插件中的 Sidecar 与 CLI `statusLine`。 |
| 按工作区 | 把仓库复制到项目的 `.agents/plugins/context-monitor/` | 打开该工作区的所有成员都会加载插件。 |

安装脚本命令：

```bash
node install.mjs --status      # 查看安装和启用状态
node install.mjs --uninstall   # 在 config.json / settings.json 中关闭并删除已安装文件
node install.mjs --help
```

## 使用

1. 首次安装后重启 Antigravity（或打开新窗口），使其发现 Sidecar。
2. 打开辅助栏，选择 **Context & TPS**。在 Antigravity 内运行时，面板会通过 `window.sidecar` 自动绑定当前对话并跟随宿主的浅色/深色主题。也可以让 Agent “打开 Context & TPS 监控面板”（生成 `[Context & TPS](sidecar://...)` 按钮），或直接运行 `node sidecars/context-monitor/metrics.mjs --transcript <path>` 读取当前对话指标。
3. 用顶部控件跟随最新对话或选择其他对话、切换计价方案、切换中英文。
4. 在 Antigravity CLI 中，`statusline.mjs` 支持按 `terminal_width` 自适应折叠（并显示配额与子 Agent 状态），也可通过 `/title node <path>/statusline.mjs --title`（将 `<path>` 替换为已安装的 `sidecars/context-monitor` 目录）设置终端窗口标题。

## 工作原理

Antigravity 按 `sidecar.json` 启动 `sidecars/context-monitor/server.mjs`。在 Antigravity 内通过 `sidecar_sdk` 启动时，服务以原生 `SidecarApp` 模式运行并复用宿主注入的 `/preload.js` 桥接脚本；独立启动（`npm start` 或 `npm run dev`）时则自动回退到内置的零依赖 `127.0.0.1` HTTP 服务并挂载兜底版 `ui/preload.js`。面板可见时每 2 秒带 `etag` 轮询 `/api/metrics`，数据未变化时跳过界面重绘。

指标来自两个数据源：

| 数据源 | 条件 | 提供 |
| :--- | :--- | :--- |
| Language Server RPC `GetCascadeTrajectoryGeneratorMetadata` | Antigravity 注入 `ANTIGRAVITY_LS_ADDRESS` 和 `ANTIGRAVITY_CSRF_TOKEN` | 毫秒级 TTFT 和流式耗时、Thinking 与正文 Token、缓存写入 Token、宿主的压缩阈值。徽标显示 **RPC**。 |
| `~/.gemini/antigravity*/brain/<id>/.system_generated/logs/transcript.jsonl` | 始终可用 | 每轮 Token 用量、模型切换、`CHECKPOINT`（压缩）事件。耗时由步骤时间戳估算。徽标显示 **Transcript**。 |

两个数据源都可用时，以 RPC 为准，Transcript 补充缺失字段。

### 指标定义

| 指标 | 定义 |
| :--- | :--- |
| Context 占用 | 最新一轮的输入 Token（缓存 + 未缓存 + 缓存写入）。 |
| 自动压缩阈值 | Context 占用 ÷ 压缩阈值（优先使用 RPC 值，并在同模型或同系列后续未返回该字段的轮次中沿用最近一次宿主回报值，否则回退到 256,000）。回退到 256,000 时（Transcript 模式或 RPC 未提供 `maxContextTokens`），面板会标注 `估算` 并悬浮提示原因（CLI 摘要显示 `~`）。低于 60% 为绿色，60%–85% 为黄色，高于 85% 为红色。200k 刻度标记长上下文计价的起点，只在当前模型有该阶梯时显示（Gemini 3.1 Pro、Gemini 2.5 Pro）。 |
| 模型窗口 | Context 占用 ÷ 1,048,576 Token，即模型的完整窗口。 |
| 缓存命中率 | 缓存输入 ÷ 总输入，分最新一轮和整个会话。 |
| E2E TPS | 输出 Token ÷（TTFT + 流式耗时），即体感速度。 |
| Decode TPS | 输出 Token ÷ 流式耗时。流式耗时低于 0.15 秒的轮次视为整包缓冲，不参与计算。 |
| 会话均值 | 有效轮次的总 Token ÷ 总秒数，避免短轮次拉偏结果。中断轮次（后接 `ERROR_MESSAGE`）不参与计算。 |
| 费用 | 按每轮实际模型，分别以标价计算未缓存输入、缓存输入、缓存写入和输出。Gemini 3.1 Pro 和 2.5 Pro 单轮输入超过 200k 时使用高阶梯价。Gemini 4（Argon / Carbon / Neon / Hydrogen）和 Claude 4.6 及以后的模型没有该阶梯；Argon / Carbon 从 2026-12-01 起、Gemini 3.6–3.8 Flash 从 2027-01-01 起的轮次按翻倍后的价格计算。“缓存节省”以实际净费用与全部输入按未缓存计价的结果比较。 |

价格表位于 [`sidecars/context-monitor/pricing.mjs`](sidecars/context-monitor/pricing.mjs)。模型名按系列和版本映射到价格方案（例如 `Claude Sonnet 5.5 (Thinking)`、`claude-opus-4-6`、`gemini-3.8-flash`）。未知的 Claude 版本使用 Sonnet 4.6 或 Opus 4.6–5 方案，未知的 Flash 版本使用 Gemini 2.5 Flash 方案，其他名称按 Gemini 3.1 Pro 计价。可以在计价下拉框中手动指定。

## 配置

| 变量 | 默认值 | 用途 |
| :--- | :--- | :--- |
| `ANTIGRAVITY_SIDECAR_WEB_PORT` | `18990` | 面板服务端口。Antigravity 为 Sidecar 设置该值。 |
| `AGY_GEMINI_ROOT` | `~/.gemini` | Transcript 查找目录。 |
| `AGY_CONFIG_DIR` | `~/.gemini/config` | 安装目标目录。`--config-dir <path>` 作用相同。 |
| `AGY_CLI_SETTINGS_PATH` | `~/.gemini/antigravity-cli/settings.json` | CLI `statusLine` 的目标配置文件。`--cli-settings <path>` 作用相同。 |

## 隐私与安全

- 服务只绑定 `127.0.0.1`，不向外发送数据。
- 唯一的出站请求发往本机 Antigravity Language Server，使用 Antigravity 注入的 CSRF Token。安装脚本发送同类请求，使配置立即生效。
- 面板把对话首条提示的前 80 个字符作为标题。能访问该端口的本机进程可以从 `/api/metrics` 读取相同数据。服务只响应 `Host` 为 `127.0.0.1`、`localhost` 或 `[::1]` 的请求，因此网页无法通过 DNS rebinding 读取这些数据。
- 页面不加载任何外部脚本、样式或字体。

请私下报告漏洞，方式见 [SECURITY.md](SECURITY.md)。

## 限制

- 费用是按公开标价的估算，不反映你的 Antigravity 套餐、配额或协议价（不过在 Antigravity App `v2.38.0+` 的 BYOK 个人 Gemini API Key 模式下，按 API 标价估算的费用会非常接近实际账单），厂商调价后会过时。
- 没有 RPC 时，TTFT 和 Thinking/正文拆分不可用，耗时由 Transcript 步骤时间戳估算。
- Transcript 格式和 RPC 属于 Antigravity 内部实现，宿主更新可能改变它们。
- 256k 压缩回退值来自早期 Gemini 模型实测。较新模型可能回报更高的 RPC 阈值（例如 Gemini 4 Neon 为 512k），Antigravity CLI `v1.5.15+` 支持 `AGY_CLI_AUTO_COMPACT_OVERRIDE`；没有 RPC 数据时，非 Gemini 模型也使用该 256k 回退值。
- CI 覆盖 Linux、macOS 和 Windows。CI 只运行测试，不包含真实的 Antigravity 环境。

## 排障

| 现象 | 检查 |
| :--- | :--- |
| 没有 **Context & TPS** 标签 | 运行 `node install.mjs --status`。首次安装后重启 Antigravity。 |
| 在 Antigravity 内徽标显示 **Transcript** | Language Server 没有响应。指标仍可用，精度较低。 |
| 面板为空 | `~/.gemini/antigravity*/brain/` 下还没有 Transcript。先发送一条消息。 |
| 面板显示 `Forbidden host` | 请求使用了 `127.0.0.1`、`localhost`、`[::1]` 以外的主机名。Sidecar 日志会记录被拒绝的 `Host`，请附上该值[提交 Issue](https://github.com/evenluo/agy-pulse/issues)。 |
| 出现两个面板 | 独立安装和插件安装同时启用。按需要的方式重新运行安装脚本，它会关闭另一项。 |

## 开发

```bash
npm test                                         # node:test，无需安装依赖
agy plugin validate .                            # 校验 plugin.json 与插件结构
AGY_GEMINI_ROOT=test/fixtures/demo npm start     # 用示例数据启动面板：http://127.0.0.1:18990
```

代码结构和价格更新方法见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可证

[MIT](LICENSE) © 2026 evenluo
