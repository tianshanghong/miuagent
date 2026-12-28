# miuAgent — DeepSeek Harness 网页版（免安装，浏览器本地运行）

[English](./README.md) | 简体中文

miuAgent 是一个免安装、浏览器本地运行、可在线直接体验的 DeepSeek Harness **网页版**工作台：完整的 DeepSeek Harness（`dsh`）Agent 运行时运行在独立的浏览器 Web Worker 中，无需账号、无需安装 Node.js，也无需远程工作区服务器。打开网址即可使用内置每日免费体验额度（无需登录或先填 API Key），重度使用时也可随时填入自有 DeepSeek API Key（BYOK）。

https://github.com/user-attachments/assets/74942a48-f204-4a47-a654-15b230ade262

- **立即体验：** [立即在线打开工作台（miuagent.com/app）→](https://miuagent.com/app)
- **25 秒中文演示（YouTube 镜像）：** [观看实机演示（youtu.be/LfG_lfEl8xc）→](https://youtu.be/LfG_lfEl8xc)
- **产品主页：** [DeepSeek Harness 网页版主页](https://miuagent.com/zh) · [English Overview](https://miuagent.com/)
- **伴生扩展：** [Chrome 应用商店一键安装](https://chromewebstore.google.com/detail/miuagent-companion-mcp-br/ohhndoojkohppcbicnhpbdapkpcdagea) · [离线包（.zip）](https://miuagent.com/downloads/miuagent-companion-v0.1.0.zip)
- **源码与协议：** [GitHub（tianshanghong/miuagent）](https://github.com/tianshanghong/miuagent) · MIT

<details>
<summary>静态工作台预览图</summary>

[![miuAgent — DeepSeek Harness 网页版在线工作台](./public/workspace-preview.png)](https://miuagent.com/app)

</details>

> miuAgent 是独立开源项目，与 DeepSeek 不存在隶属、背书或运营关系。

## 为什么选择 miuAgent

miuAgent 去掉了本地 Agent 运行时的安装与部署门槛，同时保留本地文件访问和凭据隔离能力：

- **打开网址即可开始：** 不需要安装器、不需要账号，也不需要单独启动 Agent 后端进程。
- **工作区留在本机：** 会话、工作区与设置都保存在 OPFS 中，备份通过显式的 `.tar.gz` 文件完成。
- **浏览器里的真实工具链：** Worker Shell、双层沙盒 Python 3.13（59 个锁定离线 wheel 按 import 需求懒加载）、图片读取能力以及浏览器侧管理的 MCP 连接。
- **浏览器完整 Bash Shell（V2.6）：** 独立的懒加载 shell-child Worker 内联打包 `just-bash` 3.6.5，支持 heredoc、条件/循环/case、数组/函数以及 `awk`、`jq`、`sed`、`find`、`xargs`、`gzip`、`stat` 等 Unix 工具，并配套流式 fflate `node:zlib` shim、二进制安全的 8 原语 Landlock 文件系统 RPC，以及保留的 `python3`/`python` 双层沙盒通道。
- **Pyodide 59 包目录与动态重放（V2.8）：** 59 个锁定的离线科学计算、文档与数据 wheel；沿用静态 AST 导入预检快路径，并增加只读 `sys.meta_path` 缺失 wheel 探针，在动态/隐式导入时仅加载所需 wheel 并重放纯 Python 调用方。Host Worker 与 Page 的轮子缓存均为 32 MiB 字节 LRU，淘汰后回退到浏览器不可变 HTTP 磁盘缓存；全部 59 个 wheel 继续同源托管并通过 SHA-256 校验。
- **Browser Skill Runner（V2.9 / V2.9.1）：** 打开 `/app?gh=<owner>/<repo>[/<ref>[/<dir>]]`（或 GitHub tree/blob/raw 链接）即可在页面启动时懒加载 Skill Runner。发现面走同源极薄端点 `GET /_skill/tree`（受限 BFS 文件/目录/请求预算、60 秒新鲜缓存、1 小时 stale ETag/`If-None-Match` 304 零配额重验证、每 IP 限流，以及可选的服务端只读 `GITHUB_TOKEN` 与单次匿名重试），所有文件正文仍由浏览器直连 `raw.githubusercontent.com` 拉取——服务端绝不代理文件内容、不做 YAML 解析，浏览器零请求 `api.github.com`。安全启动卡展示第三方代码、`/dsh/local`、临时态、限流回退与跳过文件提示，并在覆盖冲突确认后由 Host Worker 原子写入 `/dsh/home/skills/<name>/`（自动同步 OPFS 并被上游原生 VFS watcher 发现，不伪造事件），随后预填 `/<name> ` 会话。仓库 `skills/` 提供 3 个纯文本狗粮 Skill（`invoice-pdf-extractor`、`csv-reconcile`、`workspace-organizer`），配自托管 SVG 徽章与零 `<script>` 落地页表单；早期预约探针使用正式双语 Tally 表单。README 徽章模板：`[![Run in miuAgent](https://miuagent.com/badge-run-skill.svg)](https://miuagent.com/app?gh=owner/repo/main/skills/my-skill)`。
- **右侧栏交互式终端（V2.7）：** 启用上游终端 UI 并懒加载 headless xterm，提供按行交互的 bash 兼容 Shell（支持的网页快捷键为 `Ctrl` + `` ` ``），与文件工具/Shell 共享同一 VFS、OPFS、`python3` Pyodide 桥接与 `/dsh/local` 挂载；支持持久 cwd/env、历史、Tab 补全、粘贴、诚实的 TUI/REPL 边界提示，并沿用凭据/平台配置写入防护。
- **浏览器原生 PDF 渲染（V2.5）：** `document_render` 通过虚拟 `pdfinfo` / `pdftoppm` 桥接同源懒加载的 PDF.js，可直接视觉渲染多页与 CJK PDF——无外部 CDN、无原生 Poppler 二进制、首屏不加载任何 PDF.js 代码。
- **跨浏览器与设备可迁移：** 通过 Local backup 导出/恢复即可在更换浏览器或设备时迁移会话与文件。

| 能力 | miuAgent (Browser-Local) | `npx @deepseek-ai/dsh web`（本地 Node.js） | Cloud VM / VPS |
| --- | --- | --- | --- |
| 安装与启动 | 打开网址即可使用，免安装免登录 | 需要 Node.js 与终端 | 需要购买服务器、SSH 与反向代理 |
| 存储与隐私 | 浏览器本机 OPFS（仅当前设备） | 本机磁盘 | 远程服务商磁盘 |
| API Key 隔离 | 私有 IndexedDB Vault，VFS 只有哨兵值 | 本机配置文件 | 保存于远程服务器 |
| Python 与 Shell | 双层沙盒 Pyodide 3.13 + Worker Shell | 原生系统 Python 与 Shell | 远程容器或系统 |
| 本地目录挂载（`/dsh/local`） | 桌面 Chromium 通过 File System Access API 挂载 | 原生文件系统 | 需要额外同步或挂载 |
| 远端 MCP | Streamable HTTP 直连，无 CORS 时配合 MV3 伴生扩展 | 原生 HTTP / stdio | 远程 HTTP / stdio |

## 隐私与安全模型

miuAgent 将信任边界明确分开：用户数据以浏览器本地存储为唯一事实来源，凭据则由独立浏览器存储机制管理，绝不进入 Agent 可见的文件系统。

- **私有 IndexedDB 密钥保险库与哨兵：** BYOK DeepSeek API Key 与远端 MCP 密钥保存在独立私有 IndexedDB Vault 中；虚拟文件系统中的凭据文档只包含哨兵值，Agent 文件工具、Shell 命令、搜索和 Python 都无法读到真实密钥字节。
- **Origin 绑定 MCP 且 SSRF = 0：** 每个 MCP 凭据都绑定到配置的服务器 Origin；网关只代理 DeepSeek 原生端点，绝不代用户抓取任意第三方 URL。
- **Python 3.13 双层沙盒：** Pyodide 运行在严格 `sandbox="allow-scripts"` iframe 内的 WASM Worker 中，具备 Landlock 风格路径授权、文件与容量配额，并且完全断网。59 个锁定核心 wheel（numpy、pandas、matplotlib、scipy、scikit-learn、statsmodels、sympy、seaborn、networkx、pyarrow（Parquet/Feather）、PyMuPDF/fitz、reportlab、fpdf2、python-calamine、pydantic、Pillow、pypdf、openpyxl、xlrd、XlsxWriter、python-docx、python-pptx、lxml、beautifulsoup4、PyYAML、Jinja2、python-dateutil、pytz、tzdata、sqlite3、lzma、regex、orjson、tqdm、msgpack、charset-normalizer、tabulate、markdown 及其依赖）由同源静态托管并强制 SHA-256 校验。常规脚本走极简静态 AST 导入预检快路径；动态/隐式导入由只读 `sys.meta_path` 缺失探针记录，仅按需加载被请求的 wheel 后重放纯 Python 调用方。纯标准库运行和未运行的探测脚本不会下载任何 wheel；Host Worker 与 Page 常驻轮子缓存均限制为 32 MiB 字节 LRU。
- **无状态零日志网关与安全备份：** 网关只转发模型流量，不记录提示词、请求体或 API Key。Settings → General → Data management 的 Local backup 导出与恢复自动排除 API Key、MCP 密钥、平台配置和已挂载的 `/dsh/local` 目录。

**25 秒密钥隔离实证（英文）**（[YouTube 镜像](https://youtu.be/6p6nefIu_SQ)）——实测 bash 仅见 `__DSH_VAULT_MANAGED__` 哨兵、Python 沙盒读取被拦截、`.tar.gz` 备份不含任何凭据：

https://github.com/user-attachments/assets/d214e360-f2ed-4b1a-8522-682384f8b4a9

可选网关代理只负责模型请求转发与匿名使用配额控制，不保存会话、工作区文件或提示词；你可以使用自己的凭据自托管，或通过 BYOK 直接使用。

## 浏览器支持与能力边界

- **运行时模型：** dsh 插件树运行在独立的浏览器 Host Worker 中，Shell 命令按需拉起隔离的懒加载 shell-child Worker；持久化由浏览器存储 API 完成，而不是 Node.js 文件系统。
- **桌面 Chromium（Chrome、Edge、Arc、Brave）：** 完整体验，包括通过 `showDirectoryPicker()` 挂载本机目录（`/dsh/local`）以及可选的伴生扩展。
- **Safari / iOS / iPadOS（WebKit）与 Firefox：** 支持会话、OPFS 工作区、Worker Shell、Python 3.13 沙盒、远端 MCP（支持 CORS 或可用扩展时）与 `.tar.gz` 备份迁移；移动端使用内置 OPFS 工作区和上传附件，不支持 `/dsh/local`。
- **浏览器运行时不可用的能力：** stdio MCP 服务器、原生桌面进程、需要 LibreOffice 的 Office 转换/重算（`document_convert` / `document_recalculate`）、LibreOffice 等原生二进制桌面工具，以及按行终端中的全屏交互 TUI 程序（`vim`、`vi`、`nano`、`less`、`more`、`top`、`htop`）和裸 Python REPL。PDF `document_render` 已通过浏览器原生 Poppler 兼容桥接可用（懒加载 PDF.js worker、CJK cmaps 与标准字体均为同源静态资源）。
- **移动端使用建议：** 在手机与平板上使用内置 OPFS 工作区、附件上传按钮，以及 Local backup 的 `.tar.gz` 导出/导入，而不是挂载桌面目录。

## 伴生扩展（可选）

大多数正确返回 CORS 头的远端 MCP 服务器可直接使用，无需扩展。只有远端 MCP 阻止浏览器 CORS 请求，或位于无 CORS 头的 localhost / 内网时，才需要安装可选的 **miuAgent Companion MCP Bridge**（MV3、无额外权限、源码可审查）。

<a href="https://chromewebstore.google.com/detail/miuagent-companion-mcp-br/ohhndoojkohppcbicnhpbdapkpcdagea"><img src="./public/chrome-web-store-badge.png" alt="Available in the Chrome Web Store" width="206" height="58" /></a>

- **Chrome 应用商店（推荐）：** https://chromewebstore.google.com/detail/miuagent-companion-mcp-br/ohhndoojkohppcbicnhpbdapkpcdagea
- **手动/离线下载（.zip）：** https://miuagent.com/downloads/miuagent-companion-v0.1.0.zip
- **源码审查：** [`extension/`](./extension)
- **生产打包：** `npm run pack:extension -- --origin=https://<your-domain>`

生产扩展会把开发环境的回环白名单替换为单一明确的 HTTPS Origin，同时不携带 Cookie、阻止重定向并拒绝非 HTTP(S) 协议。请勿发布允许 `http://*/*` 或 `https://*/*` 的通用 content script 白名单。

下载 ZIP 与 `dist/extension-prod/` 内的七个运行时文件一致，其生产版 `manifest.json` 的 content script 匹配规则与 `ALLOWED_APP_ORIGINS` 都指向单一 HTTPS Origin。

## 快速开始与自托管

### 使用 Mock 上游本地运行

```bash
npm install
npm run pack:vfs
npm run pack:extension
npm run build
UPSTREAM_MODE=mock npm run dev
```

打开 http://localhost:8787/ 查看产品主页，打开 http://localhost:8787/app 进入工作台。Mock 上游无需 API Key，可驱动真实工具调用（例如 `write hello.txt ...`）。

以上五步覆盖完整本地闭环：VFS 镜像打包、生产版扩展 ZIP 生成、落地页与工作台构建，以及提供静态资源的 Node 网关。

### 接入真实 DeepSeek API

```bash
UPSTREAM_MODE=deepseek \
DEEPSEEK_API_KEY=sk-... \
QUOTA_HMAC_SECRET="$(openssl rand -hex 32)" \
npm start
```

这三个环境变量是运行所需的最小配置；可选并发、预算与限流配置请直接查阅 [`src/gateway/app.ts`](./src/gateway/app.ts)。

浏览器本地工作区本身不需要额外的数据库服务：用户数据保存在各自浏览器中，自托管部署如需统计或访问控制可在反向代理层自行接入。

### 部署到 Cloudflare Workers

```bash
cp wrangler.jsonc wrangler.prod.jsonc
# 在 wrangler.prod.jsonc 中填入你的自定义域名与配额参数
npx wrangler login
npx wrangler secret put DEEPSEEK_API_KEY
npx wrangler secret put QUOTA_HMAC_SECRET
npm run deploy:cf:prod
```

[`wrangler.jsonc`](./wrangler.jsonc) 是通用安全的公开模板，使用占位域名与保守的配额默认值。正式部署时推荐将其复制为已被 `.gitignore` 忽略的 `wrangler.prod.jsonc`，填入自有域名与配额参数后运行 `npm run deploy:cf:prod`；也可以直接修改 `wrangler.jsonc` 后运行 `npm run deploy:cf`。两个命令都会依次打包 VFS 镜像、生成生产版扩展 ZIP、构建落地页与工作台，并通过 Wrangler 部署。

如需将生产 Skill 发现面额度从 GitHub 匿名 60 req/hr 提升到 5,000 req/hr 并叠加 Cloudflare 边缘缓存，可一次性配置零写入权限的公开只读 token：`npx wrangler secret put GITHUB_TOKEN --config wrangler.prod.jsonc`（仅 Public Repositories 只读的 Fine-grained PAT 或 0-scope Classic PAT）。未配置时网关自动匿名运行；严禁将任何真实 Token 写入 `wrangler.jsonc`、`wrangler.prod.jsonc` 或任何仓库文件。

## 项目结构

仓库保持精简，将浏览器运行时、落地页、伴生扩展与部署入口放在同一项目中：

```text
src/                 网关 + Worker 宿主 + 浏览器桥接源码
packages/            本地 miuAgent 品牌插件
extension/           Companion MV3 伴生扩展源码
public/              落地页、共享样式、字体、预览图与爬虫文件
scripts/             VFS 镜像与生产版扩展打包脚本
tests/               Vitest 单测与 Playwright 端到端测试
```

## 开发与测试

```bash
npm test
npm run test:e2e
npx tsc --noEmit
```

`npm test` 运行 **15 个 Vitest 测试文件 / 280 条单测**（网关、PDF 渲染器、OPFS、持久化、Shell/just-bash/zlib、浏览器终端/xterm 加载器、Pyodide 沙盒、MCP 桥接、品牌插件、Skill Runner 与运行时 polyfill）。`npm run test:e2e` 会在本地 Mock 上游上运行 **21 条 Playwright 端到端场景**，包括 V2.9 Browser Skill Runner（GitHub 离线 Mock 直连、原生 VFS 技能注入、覆盖确认、错误态与临时模式）、V2.7 右侧栏终端完整流程、V2.6 完整 Bash Shell 以及 V2.5/V2.8 的 59 个 wheel 离线按需加载和真实多页 PDF `document_render` 流程。

提交改动前请确保以上三项检查全部通过。端到端套件使用隔离浏览器配置，覆盖真实 OPFS 持久化、落地页与重定向、零外链的离线 wheel 加载、PDF.js 懒加载与坏 PDF 处理、备份导出/恢复与伴生扩展桥接，并驱动 Browser Skill Runner 的同源 `/_skill/tree` 发现面 Mock、raw 数据面 Mock 与浏览器零 `api.github.com` 请求流程。

## 开源协议与致谢

欢迎通过 GitHub issues 与 pull requests 提交问题、文档改进或代码贡献。安全相关问题请勿在公开 issue 中粘贴真实 API Key 或私人工作区内容。

miuAgent 采用 **MIT License** 开源（见 [`LICENSE`](./LICENSE)）。

感谢并基于以下开源项目构建：**DeepSeek Harness**（MIT License）、**Newsreader** 与 **Inter**（SIL Open Font License）、**Pyodide**、**SQLite WASM**。
