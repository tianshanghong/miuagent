# miuAgent — DeepSeek Harness 网页版（免安装，浏览器本地运行）

[English](./README.md) | 简体中文

[miuAgent](https://miuagent.com/zh) 是一个免安装、浏览器本地运行、可在线直接体验的 DeepSeek Harness **网页版**工作台：完整的 DeepSeek Harness（`dsh`）Agent 运行时运行在独立的浏览器 Web Worker 中，无需账号、无需安装 Node.js，也无需远程工作区服务器。打开网址即可使用内置每日免费体验额度，重度使用时也可随时填入自有 DeepSeek API Key（BYOK）。

https://github.com/user-attachments/assets/74942a48-f204-4a47-a654-15b230ade262

- **产品主页：** [DeepSeek Harness 网页版主页](https://miuagent.com/zh) · [English Overview](https://miuagent.com/)
- **直接打开工作台：** [立即在线打开工作台（miuagent.com/app）→](https://miuagent.com/app)
- **一键运行 GitHub Skill：** [了解 GitHub Skill 工作流](#一键运行-github-skill) · [试跑 invoice-pdf-extractor →](https://miuagent.com/app?skill=tianshanghong/miuagent/main/skills/invoice-pdf-extractor)
- **25 秒中文演示（YouTube 镜像）：** [观看实机演示（youtu.be/LfG_lfEl8xc）→](https://youtu.be/LfG_lfEl8xc)
- **伴生扩展：** [Chrome 应用商店一键安装](https://chromewebstore.google.com/detail/miuagent-companion-mcp-br/ohhndoojkohppcbicnhpbdapkpcdagea) · [离线包（.zip）](https://miuagent.com/downloads/miuagent-companion-v0.1.2.zip)
- **源码与协议：** [GitHub（tianshanghong/miuagent）](https://github.com/tianshanghong/miuagent) · MIT

<details>
<summary>静态工作台预览图</summary>

[![miuAgent — DeepSeek Harness 网页版在线工作台](./public/workspace-preview.png)](https://miuagent.com/app)

</details>

> miuAgent 是独立开源项目，与 DeepSeek 不存在隶属、背书或运营关系。

## 为什么选择 miuAgent

- **打开网址即可开始：** 不需要安装器、不需要账号，也不需要单独启动 Agent 后端进程；可直接使用每日免费体验额度，也可接入自有 DeepSeek API Key。
- **工作区留在本机：** OPFS 保存会话、工作区与设置，Local backup 可通过 `.tar.gz` 导出与恢复，更换浏览器或设备时也能迁移数据。
- **浏览器里的完整 Shell 与终端：** 懒加载 Worker 运行 `just-bash`，支持 heredoc、循环与常用 Unix 工具；右侧栏交互式终端共享同一工作区，支持持久 cwd、环境变量、历史与补全。
- **离线 Python 数据与文档能力：** 双层沙盒 Pyodide 提供 numpy、pandas、matplotlib、scipy、scikit-learn、PyMuPDF、openpyxl、python-docx、python-pptx、reportlab 等科学计算、数据与文档包，并提供七款按需加载的 SIL OFL 中日韩 CJK 静态 TTF 字体，离线生成中文、日文、韩文 PDF 与图表。
- **浏览器原生 PDF 渲染：** `document_render` 通过同源懒加载 PDF.js 与虚拟 `pdfinfo` / `pdftoppm` 命令渲染多页及 CJK PDF，无外部 CDN，也无需原生 Poppler 二进制。
- **一键运行 GitHub Skill 与远端 MCP：** 可从 GitHub 加载标准纯文本 `SKILL.md` 技能包并经过安全审查卡预填会话，也可直连无认证、Bearer 令牌或浏览器原生 OAuth 2.1 + PKCE 的 Streamable HTTP MCP 服务器，或安装可选伴生扩展。

## 三种运行 DeepSeek Harness 的方式

| 能力 | miuAgent (Browser-Local) | `npx @deepseek-ai/dsh web`（本地 Node.js） | Cloud VM / VPS |
| --- | --- | --- | --- |
| 安装与启动 | 打开网址即可使用，免安装免登录 | 需要 Node.js 与终端 | 需要购买服务器、SSH 与反向代理 |
| 存储与隐私 | 浏览器本机 OPFS（仅当前设备） | 本机磁盘 | 远程服务商磁盘 |
| API Key 隔离 | 私有 IndexedDB Vault，VFS 只有哨兵值 | 本机配置文件 | 保存于远程服务器 |
| Bash 与终端 | 完整 Bash Shell（just-bash）+ 右侧栏交互式终端 | 原生系统 Shell | 远程 SSH Shell |
| Python | 双层沙盒离线 Python（Pyodide） | 原生系统 Python | 远程容器或系统 |
| PDF 渲染 | 浏览器原生 PDF.js（虚拟 `pdfinfo` / `pdftoppm`，多页、CJK） | 原生 Poppler | 远端 Poppler / 工具 |
| GitHub Skills | 一键 GitHub `SKILL.md` 运行器与安全审查卡 | 手动下载与配置 | 需要自行准备工具 |
| 本地目录挂载（`/dsh/local`） | 桌面 Chromium 通过 File System Access API 挂载 | 原生文件系统 | 需要额外同步或挂载 |
| 远端 MCP | Streamable HTTP（无认证、Bearer、OAuth 2.1 + PKCE）直连，无 CORS 时配合 MV3 伴生扩展 | 原生 HTTP / stdio | 远程 HTTP / stdio |

## 一键运行 GitHub Skill

把 GitHub Skill 路径或链接粘贴到 `/app?skill=...`，即可直接从 GitHub 拉取纯文本 `SKILL.md` 技能包。miuAgent 会在写入前展示完整安全审查启动卡，确认后安装到 `/dsh/home/skills/<name>/`，并自动预填一个本地会话供运行。

| Skill | 功能简述 | Live Demo |
| --- | --- | --- |
| `invoice-pdf-extractor` | 离线生成示例发票 PDF 并提取发票号、日期与金额等字段 | [试跑 invoice-pdf-extractor →](https://miuagent.com/app?skill=tianshanghong/miuagent/main/skills/invoice-pdf-extractor) |
| `csv-reconcile` | 用标准库 Python 对比银行流水与账本 CSV，输出匹配与差异摘要 | [试跑 csv-reconcile →](https://miuagent.com/app?skill=tianshanghong/miuagent/main/skills/csv-reconcile) |
| `workspace-organizer` | 只读扫描目录，按文件类型输出整理计划 | [试跑 workspace-organizer →](https://miuagent.com/app?skill=tianshanghong/miuagent/main/skills/workspace-organizer) |

[![Run in miuAgent](./public/badge-run-skill.svg)](https://miuagent.com/app?skill=tianshanghong/miuagent/main/skills/invoice-pdf-extractor)

复制下面的 Markdown 徽章到任意 Skill 仓库：

```markdown
[![Run in miuAgent](https://miuagent.com/badge-run-skill.svg)](https://miuagent.com/app?skill=owner/repo/main/skills/my-skill)
```

## 隐私保护、沙盒与 API Key 隔离

miuAgent 将用户数据保存在浏览器存储中，把凭据放入独立的私有 Vault，Agent 可见文件系统绝不包含真实密钥。

- **私有 IndexedDB 密钥保险库与哨兵：** BYOK DeepSeek API Key 与远端 MCP 密钥保存在独立私有 IndexedDB Vault 中；虚拟文件系统中的凭据文档只包含哨兵值，Agent 文件工具、Shell 命令、搜索和 Python 都无法读到真实密钥字节。
- **Origin 绑定 MCP 且 SSRF = 0：** 每个 MCP 凭据绑定到配置的服务器 Origin；网关只代理 DeepSeek 原生端点，绝不代用户抓取任意第三方 URL。
- **双层沙盒离线 Python：** Pyodide 运行在严格 `sandbox="allow-scripts"` iframe 内的 WASM Worker 中，具备路径授权与容量配额，并且完全断网。核心包包括 `numpy`、`pandas`、`matplotlib`、`scipy`、`scikit-learn`、`PyMuPDF`、`openpyxl`、`python-docx`、`python-pptx`、`reportlab`；所有包由同源静态托管并强制 SHA-256 校验。七款 SIL OFL 1.1 CJK TTF 字体（`NotoSansSC`、`NotoSerifSC`、`LXGWWenKaiLite`、`NotoSansJP`、`NotoSansKR`）按需懒加载到 `/usr/share/fonts/cjk/`，供 `reportlab`、`fpdf2`、`Pillow` 与 `matplotlib` 直接引用。

  <details><summary>完整离线 Python 包清单</summary>

  numpy、pandas、matplotlib、scipy、scikit-learn、statsmodels、sympy、seaborn、networkx、pyarrow、PyMuPDF/fitz、reportlab、fpdf2、python-calamine、pydantic、Pillow、pypdf、openpyxl、xlrd、XlsxWriter、python-docx、python-pptx、lxml、beautifulsoup4、PyYAML、Jinja2、python-dateutil、pytz、tzdata、sqlite3、lzma、regex、orjson、tqdm、msgpack、charset-normalizer、tabulate、markdown 及其锁定依赖。

  </details>
- **无状态零日志网关与安全备份：** 可选网关只转发模型流量，不记录提示词、请求体或 API Key。Settings → General → Data management 的 Local backup 导出与恢复自动排除 API Key、MCP 密钥、平台配置和已挂载的 `/dsh/local` 目录。

**25 秒密钥隔离实证**（[YouTube 镜像](https://youtu.be/6p6nefIu_SQ)）：实测 bash 仅见 `__DSH_VAULT_MANAGED__` 哨兵、Python 沙盒读取被拦截、`.tar.gz` 备份不含任何凭据。

https://github.com/user-attachments/assets/d214e360-f2ed-4b1a-8522-682384f8b4a9

## 浏览器支持与能力边界

- **桌面 Chromium（Chrome、Edge、Arc、Brave）：** 完整体验，包括通过 `showDirectoryPicker()` 挂载本机目录（`/dsh/local`）以及可选的伴生扩展。
- **Safari / iOS / iPadOS（WebKit）与 Firefox：** 支持会话、OPFS 工作区、Worker Shell、离线 Python 沙盒、远端 MCP（支持 CORS 或可用扩展时）与 `.tar.gz` 备份迁移；移动端使用内置 OPFS 工作区和上传附件，不支持 `/dsh/local`。
- **浏览器运行时不可用的能力：** stdio MCP 服务器、原生桌面进程、需要 LibreOffice 的 Office 转换或重算、按行终端中的全屏交互 TUI 程序（`vim`、`vi`、`nano`、`less`、`more`、`top`、`htop`）以及裸 Python REPL。
- **移动端使用建议：** 在手机与平板上使用内置 OPFS 工作区、附件上传按钮，以及 Local backup 的 `.tar.gz` 导出/导入，而不是挂载桌面目录。

## 伴生扩展（解决无 CORS 远端 MCP）

大多数正确返回 CORS 头的远端 MCP 服务器（包括通过浏览器回调标签页完成 OAuth 2.1 + PKCE 授权的服务器）可直接使用，无需扩展。只有远端 MCP 阻止浏览器 CORS 请求（包括阻止 CORS 的 OAuth 服务器），或位于无 CORS 头的 localhost / 内网时，才需要安装可选的 **miuAgent Companion MCP Bridge**（MV3、不新增安装警告、源码可审查）。

<a href="https://chromewebstore.google.com/detail/miuagent-companion-mcp-br/ohhndoojkohppcbicnhpbdapkpcdagea"><img src="./public/chrome-web-store-badge.png" alt="Available in the Chrome Web Store" width="206" height="58" /></a>

- **Chrome 应用商店（推荐）：** https://chromewebstore.google.com/detail/miuagent-companion-mcp-br/ohhndoojkohppcbicnhpbdapkpcdagea
- **手动/离线下载（.zip）：** https://miuagent.com/downloads/miuagent-companion-v0.1.2.zip
- **源码审查：** [`extension/`](./extension)
- **生产打包：** `npm run pack:extension -- --origin=https://<your-domain>`

生产扩展会把开发环境的回环白名单替换为单一明确的 HTTPS Origin，同时不携带 Cookie、阻止跨源重定向并拒绝非 HTTP(S) 协议。请勿发布允许 `http://*/*` 或 `https://*/*` 的通用 content script 白名单。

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
skills/              内置纯文本 SKILL.md 技能示例
tests/               Vitest 单测与 Playwright 端到端测试
```

## 开发与测试

```bash
npm test
npm run test:e2e
npx tsc --noEmit
```

`npm test` 运行 **15 个 Vitest 测试文件 / 374 条单测**（网关、PDF 渲染器、OPFS、持久化、Shell/just-bash/zlib、浏览器终端/xterm 加载器、Pyodide 沙盒、MCP 桥接、品牌插件、Skill Runner 与运行时 polyfill）。`npm run test:e2e` 会在本地 Mock 上游上运行 **24 条 Playwright 端到端场景**，覆盖 Browser Skill Runner 的单 Skill 与 GitHub Skill 合集流程（同源 `/_skill/tree` 发现面 Mock、raw 数据面 Mock、合集审查与顺序批量安装、原生 VFS 技能注入、覆盖确认、错误态与临时模式）、浏览器原生 OAuth 2.1 + PKCE MCP 授权与刷新、右侧栏终端完整流程、完整 Bash Shell、离线 Python 包加载以及真实多页 PDF `document_render` 流程。

提交改动前请确保以上三项检查全部通过。端到端套件使用隔离浏览器配置，覆盖真实 OPFS 持久化、落地页与重定向、零外链的离线包加载、PDF.js 懒加载与坏 PDF 处理、备份导出/恢复与伴生扩展桥接，并驱动 Browser Skill Runner 的离线 Mock 流程与浏览器零 `api.github.com` 请求。

## 常见问题

### 需要账号登录吗？数据存在哪里？

不需要账号或登录。会话、工作区与设置保存在本机浏览器 OPFS 中，并可随时在 Settings → General → Data management（Local backup）导出或恢复 `.tar.gz` 备份。

### 我的 DeepSeek API Key 会被 Agent、Shell 或 Python 读到吗？

不会。API Key 保存在与 VFS、OPFS 物理隔离的私有 IndexedDB Vault 中；Agent 工具、Shell 命令、搜索与 Python 只能看到哨兵文本，无法读取真实密钥字节。

### 从 GitHub 运行第三方 `SKILL.md` 安全吗？

miuAgent 只拉取纯文本文件，并校验路径、文件数量、大小、UTF-8 文本与 frontmatter，在写入 `/dsh/home/skills/<name>/` 前展示完整安全审查卡。`?skill=` 链接指向文件夹时，也可以审查并勾选合集内的多个 Skill 后逐个安装。Skill 属于说明性指令而非原生代码，其建议的 Python 或 Shell 命令同样运行在浏览器沙盒中；安装前仍建议先审查技能源码。

### miuAgent 与 DeepSeek 官方是什么关系？

没有隶属关系。miuAgent 是基于 MIT 许可的开源 DeepSeek Harness 构建的独立 Web 部署，与 DeepSeek 不存在隶属、背书或运营关系。

## 开源协议与致谢

欢迎通过 GitHub issues 与 pull requests 提交问题、文档改进或代码贡献。安全相关问题请勿在公开 issue 中粘贴真实 API Key 或私人工作区内容。

miuAgent 采用 **MIT License** 开源（见 [`LICENSE`](./LICENSE)）。

感谢并基于以下开源项目构建：**DeepSeek Harness**（MIT License）、**Newsreader** 与 **Inter**（SIL Open Font License）、**Pyodide**、**SQLite WASM**。
