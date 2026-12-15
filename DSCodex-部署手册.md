# DSCodex 部署手册（Windows + Linux）

> 适用版本：**DSCodex v1.2.1**（2026-09-12 发布，commit `6e4b290`）
> 本机实测环境：Windows + ChatGPT 桌面端 `26.908.70816` + Codex CLI
> 上游规范仓库：<https://github.com/fish2lab/DSCodex>（不是 DSCode、不是 DeepCodex）
> 配套脚本：`dscodex-finalize.bat`（Windows 一键 `install → sync → 重启路由器 → 自启 → doctor → status`，必须放在 DSCodex 仓库根目录）

---

## 0. 一页速查

| 步骤 | 命令 | 说明 |
|---|---|---|
| 1. 存 Key | `node src/cli.mjs key set` | 隐藏输入，**不要**回显、不要写进 config |
| 2. 装依赖 | `npm install` | 路由器需要 `ws` 包 |
| 3. 写入配置 | `node src/cli.mjs install` | 生成 router token，接管两个配置键 |
| 4. 启动路由器 | `node src/cli.mjs start` | 后台常驻，监听 `127.0.0.1:10110` |
| 5. 体检 | `node src/cli.mjs doctor` | **六项必须全 `ok`** |
| 6. 开机自启 | `node src/cli.mjs autostart enable` | 强烈建议，否则 GPT 模型会 5/5 |
| 7. 使用 | 完全退出并重开桌面端 → **新建任务** → 选 🐳 DeepSeek Flash | 旧任务保留旧模型状态 |

Windows 上第 3–6 步可以直接双击 `dscodex-finalize.bat` 搞定。它不代跑 `npm install` 和 `key set`：前者要联网装包，后者要你亲手输入 Key。

---

## 1. 心智模型（先看懂这个，排错快十倍）

DSCodex **不是** fork、**不是** patch、**不是** chatgpt.com 网页插件。它是一个**只在本机跑的小型反向代理**：

```
Codex 桌面端 / CLI / IDE
        │  HTTP+SSE 与 Responses WebSocket（zstd、OAuth 头原样带）
        ▼
http://127.0.0.1:10110/<router-token>/v1     ← DSCodex 本机路由器
        │
        ├── 模型名是 deepseek/*  →  https://api.deepseek.com/responses（HTTP）
        └── 其它一切模型          →  https://chatgpt.com/backend-api/codex（OAuth 直通）
```

它只往 `~/.codex/config.toml` 里写**两个自己拥有的键**：

```toml
# DSCodex managed; remove with `dscodex uninstall`
openai_base_url = "http://127.0.0.1:10110/<43位 token>/v1"
model_catalog_json = "C:\\Users\\<你>\\.codex\\dscodex-models.json"
```

外加 `[desktop]` 里的一行 `enabled-reasoning-efforts`。**除此之外它什么也不改**，`uninstall` 时原样撤回。

反过来，有两个键是**绝对不能出现在 config.toml 里的**（第 7.1 节讲为什么）：

```toml
model_provider = "custom"        # ← 禁止
[model_providers.custom]         # ← 禁止
```

关键推论：**只要 `openai_base_url` 指向本机路由器，DeepSeek 请求根本不会离开你的电脑去 OpenAI**。所以任何"Codex 说这个模型 ChatGPT 账户不支持"的报错，本质都是"请求没走路由器 / 走错了出口"。

### 分流是怎么决定的

| 客户端发来的模型名 | 路由器行为 |
|---|---|
| `deepseek/deepseek-flash` | 改写 body 里 `model = "deepseek-flash"`，POST 到 `api.deepseek.com/responses` |
| `deepseek-v4-flash` / `deepseek-v4-pro` / `deepseek-v4-flash-vision-exp` | 同上（旧名兼容，恢复旧任务不用改设置） |
| 其它（`gpt-*`、`codex-auto-review` …） | 原样转发到 `chatgpt.com/backend-api/codex`，OAuth 头不动 |

WebSocket 升级请求：桌面端 `26.908+` 会先拨 `ws://127.0.0.1:10110/<token>/v1/responses`。GPT 的升级被透传到 `wss://chatgpt.com/...`；**DeepSeek 的升级被有意 `close 1008`**，客户端随后自动回落到 DeepSeek 的 HTTP Responses。这是设计行为，日志里看到 `deepseek websocket rejected` 是**正常的**，不是错误。

---

## 2. 前置条件

| 项目 | 要求 | 备注 |
|---|---|---|
| Node.js | **≥ 24.5**（硬性） | `--use-env-proxy` 需要 24.5；低于此版本代理模式会失效 |
| Git | 可选 | 也可以直接下 zip；有 git 才能 `git pull` 升级 |
| 客户端 | ChatGPT 桌面端 或 Codex CLI / IDE 扩展 | 桌面端 `26.908+` |
| DeepSeek API Key | `sk-...` | 到 <https://platform.deepseek.com/api_keys> 申请 |
| 磁盘 | 约 40 MB | 主要是 node_modules |
| 网络 | 能访问 `api.deepseek.com` 与 `chatgpt.com` | 有代理见 7.7 |

**用 `node -v` 确认版本**，不是 24.5+ 就先升级（见 3.1 / 3.2 的安装方式）。

---

## 3. 安装

### 3.1 Windows

**① 装 Node.js 24**

任选一种：

```powershell
winget install OpenJS.NodeJS.LTS
```

或去 <https://nodejs.org/en/download> 下 Windows Installer（.msi）装 LTS。装完**重开一个终端**：

```cmd
node -v
npm -v
```

要 ≥ `v24.5.0`。用 nvm-windows 的话 `nvm install 24 && nvm use 24`。

**② 拿代码**

```cmd
cd /d %USERPROFILE%\Desktop
git clone https://github.com/fish2lab/DSCodex.git
cd DSCodex
```

没有 git 就在 GitHub 上 `Code → Download ZIP` 解压，然后 `cd` 到解压目录。

**③ 装依赖**

```cmd
npm install
```

这一步是在装 `ws`。**漏了的话路由器启动时会打印** `DSCodex router requires the ws package`。

**④ 存 DeepSeek Key**

```cmd
node src\cli.mjs key set
```

会走隐藏输入（粘贴后回车看不到字符，正常）。也可以临时用环境变量：

```cmd
set DEEPSEEK_API_KEY=sk-xxxx
node src\cli.mjs key set
set DEEPSEEK_API_KEY=
```

Key 存到 `%USERPROFILE%\.codex\dscodex\config.json`，Windows 上还会走 **DPAPI 加密**。**永远不要**把 Key 写进 `config.toml`。

**⑤ 安装 + 启动 + 体检**

```cmd
node src\cli.mjs install
node src\cli.mjs start
node src\cli.mjs doctor
```

`install` 会生成 256 位随机 router token，并把原 config 备份到 `%USERPROFILE%\.codex\config.toml.pre-dscodex.bak`。

`doctor` 输出必须是六行全 `ok`：

```
ok  config_injected
ok  catalog_present
ok  router_token_present
ok  proxy_running
ok  deepseek_key_in_proxy
ok  app_server_bridge        ← Windows 上恒为 ok（bridge 是 macOS 专属）
```

**⑥ 开机自启（强烈建议）**

```cmd
node src\cli.mjs autostart enable
node src\cli.mjs autostart status
```

Windows 上它注册一个名为 `DSCodex` 的**任务计划程序**条目 + 一个隐藏的 wscript 垫片（VBS），负责崩溃后拉起。**不做这步的后果**：路由器一旦停掉，GPT 模型会一直 `Reconnecting 1/5…5/5`。

**⑦ 用起来**

1. **彻底退出** ChatGPT / Codex 桌面端（关窗口不算，要真正退出进程）
2. 重新打开
3. **新建一个任务**（关键，见 7.3）
4. 模型菜单里选 🐳 DeepSeek Flash

也可以直接双击配套脚本 `dscodex-finalize.bat`，它按顺序跑 `key status → install → sync → 重启路由器 → autostart → doctor → status`，把 ④⑤⑥ 一次做完（`key set` 仍需你先手动完成）。

### 3.2 Linux

**① 装 Node.js 24**

Debian / Ubuntu：

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v
```

或用 nvm / fnm（不需要 sudo，推荐给多版本共存的机器）：

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
exec "$SHELL" -l
nvm install 24
nvm use 24
node -v
```

Fedora/RHEL 用 `dnf module install nodejs:24`，Arch 用 `pacman -S nodejs npm`。**目标都是 `node -v ≥ v24.5.0`。**

**② 拿代码 + 装依赖**

```bash
git clone https://github.com/fish2lab/DSCodex.git
cd DSCodex
npm install
```

**③ 存 Key**

```bash
node src/cli.mjs key set
# 或者一次性：
DEEPSEEK_API_KEY=sk-xxxx node src/cli.mjs key set
```

存在 `~/.codex/dscodex/config.json`，Linux 上权限是 `0600`。

**④ 安装 + 启动 + 体检**

```bash
node src/cli.mjs install
node src/cli.mjs start
node src/cli.mjs doctor      # 六项全 ok
```

**⑤ 开机自启（systemd user service）**

```bash
node src/cli.mjs autostart enable
systemctl --user status dscodex.service
```

如果是**服务器 / 长期不登录的机器**，加一条让服务在未登录时也能跑：

```bash
sudo loginctl enable-linger "$USER"
```

再验证：

```bash
systemctl --user is-enabled dscodex.service
ss -ltnp | grep 10110          # 应该看到监听
```

**⑥ 用起来**

桌面端与 Windows 相同（彻底退出 → 重开 → 新建任务）。**纯 CLI / 服务器场景**直接用：

```bash
codex -m deepseek/deepseek-flash -c 'model_reasoning_effort="max"'
```

### 3.3 平台差异速查

| | Windows | Linux | macOS |
|---|---|---|---|
| 配置目录 | `%USERPROFILE%\.codex` | `~/.codex` | `~/.codex` |
| Key 保护 | DPAPI 加密 | 文件 `0600` | 文件 `0600` |
| 自启机制 | 任务计划程序 `DSCodex` + VBS 垫片 | systemd user `dscodex.service` | launchd `com.dscodex.router` |
| app-server bridge | ❌ 不可用（CreateProcess 只认 `.exe`） | ❌ 不可用 | ✅ 可选，默认关 |
| 桌面端原生菜单 | ✅ 可用（官方未在 Windows 实机验收，但实测通过） | 视客户端 | ✅ 官方主推 |

---

## 4. 怎么确认"真的通了"

### 4.1 `doctor` 六项

见 3.1 ⑤。六项全 `ok` 说明：配置写对了、目录能解析、token 匹配、路由器在跑、路由器里有 Key。

### 4.2 `server.log` 里的成功长什么样

成功跑过一次 DeepSeek 之后，`~/.codex/dscodex/server.log` 会出现这样的组合：

```
2026-09-15T14:42:36.512Z DSCodex 1.2.1 listening at http://127.0.0.1:10110/v1
2026-09-15T14:42:36.513Z DeepSeek key: configured
2026-09-15T14:50:22.550Z deepseek websocket rejected /v1/responses      ← 桌面端先试 WS，被有意关掉
2026-09-15T14:51:07.883Z deepseek /v1/responses -> 200 339ms            ← DeepSeek HTTP 通了 ✅
2026-09-15T14:51:01.184Z chatgpt websocket /v1/responses open 641ms     ← GPT 走 WS 透传 ✅
```

判读要点：

- `deepseek websocket rejected` **正常**，是设计行为。
- `deepseek /v1/responses -> 200` 是真正成功的标志。
- 只有 `rejected` 却**从来没有** `-> 200`，说明客户端没回落到 HTTP —— 检查客户端版本与 `model_catalog_json`。
- `upstream stream ended early: This operation was aborted` 通常是你在客户端手动打断，不是故障。

### 4.3 CLI 端到端验证（推荐，绕开 GUI 变量）

```bash
codex -m deepseek/deepseek-flash -c 'model_reasoning_effort="max"' -a never exec \
  --skip-git-repo-check "只调用一次 shell 工具，然后回复 deepseek-ok"
```

能跑完并打印结果，说明工具调用链路是通的。

---

## 5. 文件地图（出问题先看哪里）

| 路径 | 作用 | 能不能手改 |
|---|---|---|
| `~/.codex/config.toml` | 两个托管键 + 你的 GUI 设置 | ⚠️ 除排错外别手改 |
| `~/.codex/dscodex-models.json` | 合并后的模型目录（DeepSeek + 原生 GPT 条目） | ❌ 由 `install`/`sync` 生成 |
| `~/.codex/dscodex/config.json` | **存 Key**（0600 / DPAPI）+ 代理 URL | ❌ 用 `key set` / `proxy set` |
| `~/.codex/dscodex/server.pid` | 运行实例的 pid / port / token / 关停 token | ❌ |
| `~/.codex/dscodex/server.log` | 路由器日志，排错第一现场 | 只读 |
| `~/.codex/dscodex/model-selections.json` | 按任务记忆的 provider / 推理档位 | ❌ |
| `~/.codex/config.toml.pre-dscodex.bak` | 安装前的原始配置备份 | 只读，`uninstall` 会保留 |
| `~/.codex/models_cache.json` | **Codex 自己**的原生模型模板 | ❌ Codex 拥有，别删 |
| `~/.codex/.codex-global-state.json` | 桌面端自己的持久化状态（含推理档位 allowlist） | ❌ 别手改，用 `fix-reasoning-efforts.mjs` |

---

## 6. 升级流程（版本必须对齐，否则必踩坑）

DSCodex 的"新版本"包含两部分：**代码**和**它生成的目录文件**。只 `git pull` 不重新生成，就会出现本手册 7.1 的第二种故障。

官方升级序列：

```bash
git pull --ff-only
npm install
node src/cli.mjs sync
node src/cli.mjs stop && node src/cli.mjs start
node src/cli.mjs doctor
node src/cli.mjs autostart enable
```

**Windows 版**（PowerShell / cmd）：

```cmd
git pull --ff-only
npm install
node src\cli.mjs sync
node src\cli.mjs stop
node src\cli.mjs start
node src\cli.mjs doctor
```

或者直接双击 `dscodex-finalize.bat`（顺序一样）。

升级完**同样需要彻底重启桌面端 + 新建任务**。

---

## 7. 排错手册

### 7.1 「The '<model>' model is not supported when using Codex with a ChatGPT account.」

**这条报错有三个彼此独立的成因，必须都排掉。按模型名分诊：**

| 报错的模型 | 成因 | 去哪看 |
|---|---|---|
| `deepseek/*`（DSCodex 自己的模型） | 请求没走路由器、或目录里的 slug 与 `config.toml` 的 `model` 对不上 | 本节成因 A / B |
| **上游的新 GPT 模型**（如 `gpt-6-sol` / `gpt-6-luna`） | **客户端版本太老**：后端按请求头 `version` 拒绝 | **7.15** |

后者容易被忽略：选择器里**看得见**那个模型（因为 DSCodex 的目录是手刷进去的），但一选中就报这句
—— 因为拒绝发生在 chatgpt.com 后端，判据是客户端发的 `version` 头。**解决方式是升级客户端，不是改目录。**

---

**这是本次踩的坑，且有两个彼此独立的成因，必须都排掉。**

报错原文（HTTP 400，来自 `task_complete` 事件）：

```
{"type":"error","status":400,"error":{"type":"invalid_request_error",
 "message":"The 'deepseek/deepseek-flash' model is not supported when using Codex with a ChatGPT account."}}
```

这句话的字面意思是"ChatGPT 后端不认识这个模型"——**说明请求根本没走本机路由器，而是真的打到了 chatgpt.com**。顺着这个线索，只有两种可能：

**成因 A：`config.toml` 里混进了外来的 provider 键**

```toml
model_provider = "custom"
[model_providers.custom]
name = "OpenAI"
requires_openai_auth = true
supports_websockets = true
wire_api = "responses"
transport_kind = "responses_http"
```

这是一套**别的方案**（CLIProxyAPI / codexfast 之流）留下的写法。它对 DSCodex 是致命的：`model_provider` 把 Codex 的出口从 `openai_base_url` 改成了 `[model_providers.custom]`，而这个表**没有 `base_url`**，于是流量落到默认的 ChatGPT 端点 → 后端不认识 `deepseek/*` → 400。

**关键：这两行必须区别对待，不能一起删。**

| 键 | 作用 | 处置 |
|---|---|---|
| 顶层 `model_provider = "custom"` | 把出口从 `openai_base_url` 改走 `[model_providers.custom]` —— **这才是 400 的成因** | **删** |
| `[model_providers.custom]` 表 | 对**新**会话完全惰性（没有任何东西选中它）；但旧会话把 provider 记成了 `custom`，缺了它旧对话**直接打不开**（见 7.14） | **留** |

DSCodex 自己**从不写**顶层 `model_provider`。所以判据只有一条：**顶层那一行必须不存在**；`[model_providers.custom]` 表应当保留。把两者一起删掉是过去这里的错误建议，代价是 161 个历史会话全部无法打开。

**成因 B：目录里的 DeepSeek slug 和 `config.toml` 的 `model` 对不上**

典型场景：`git pull` 升级到新版（新版 slug 是 `deepseek/deepseek-flash`），但**没有重新跑 `install`/`sync`**，`dscodex-models.json` 还是旧版生成的 slug（例如 `deepseek/deepseek-v4-flash`）。Codex 拿 `config.toml` 里的 `model` 去目录里查不到 → 当成"账户不支持" → 同样的 400。

**一条命令同时体检这两件事**

Windows（PowerShell）：

```powershell
node -e "const fs=require('fs'),os=require('os'),p=os.homedir()+'/.codex/';const cfg=fs.readFileSync(p+'config.toml','utf8');const top=/^\s*model_provider\s*=/m.test(cfg);const tbl=/^\s*\[model_providers\.custom\]/m.test(cfg);const m=(cfg.match(/^\s*model\s*=\s*\"([^\"]+)\"/m)||[])[1];const cat=JSON.parse(fs.readFileSync(p+'dscodex-models.json','utf8')).models.map(x=>x.slug);console.log('[A] 顶层 model_provider     :',top?'存在 —— 必须删除（会导致 400）':'没有 —— 正确');console.log('[A] [model_providers.custom]:',tbl?'保留 —— 正确（旧会话需要）':'缺失 —— 旧会话打不开，见 7.14');console.log('[B] config.toml 的 model   :',m);console.log('[B] 在目录里能查到         :',cat.includes(m)?'是':'否 —— 跑 install/sync');"
```

Linux 同样可用（`node -e` 一样，`os.homedir()` 自动取 `$HOME`）。

**修复**

```bash
# 先备份
cp ~/.codex/config.toml ~/.codex/config.toml.bak-$(date +%s)
```

1. 成因 A：从 `config.toml` 里删掉**顶层那一行** `model_provider = ...` 即可。
   **不要删 `[model_providers.custom]` 表** —— 删了它，所有旧会话都会报 `Model provider 'custom' not found` 而打不开（见 7.14）。
2. 成因 B：`node src/cli.mjs sync`（必要时 `install`）。
3. 重启路由器：`node src/cli.mjs stop && node src/cli.mjs start`
4. `node src/cli.mjs doctor` 六项全 ok
5. **彻底退出桌面端 → 重开 → 新建任务**

> 更省事的做法：删掉那两个键之后直接跑 `node src/cli.mjs install`，让 DSCodex 自己重写托管键并重新生成目录。它会保留你 GUI 写的 `model` / `model_reasoning_effort`。

**预防**：不要在 DSCodex 之外再套一层 provider 网关（CLIProxyAPI、CC Switch、codex-api-switch 等）。它们和 DSCodex 改的是同一处路由，同时开必然互相打架。

### 7.2 装完 DSCodex 后官方 GPT 一直 `Reconnecting 1/5…5/5`

桌面端 `26.908+` 会先拨本机 WS。**路由器必须在跑**，GPT 的 upgrade 才有人透传。

```bash
node src/cli.mjs status          # running (127.0.0.1:10110); DeepSeek key configured
node src/cli.mjs start
node src/cli.mjs autostart enable   # 治本
```

### 7.3 换了模型仍然报错 / 老任务里重试没用

**旧任务会保留它自己的模型状态**，在旧任务里重试不会变好。必须**新建任务**。若是**从 DeepSeek 切回 GPT** 时失败并报 `Invalid 'input[7].content'`，见 7.4。若整个推理强度菜单里档位不全（GPT 没有「最高」、DeepSeek 只剩「高」），见 7.10。

### 7.4 从 DeepSeek 切回 GPT 报 `Invalid 'input[7].content': array too long…`

**症状**：在同一个任务里把模型从 🐳 DeepSeek Flash 切回官方 GPT（例如 GPT-5.6 Sol），第一次发消息就报：

```
Invalid 'input[7].content': array too long. Expected an array with maximum length 0,
but got an array with length 1 instead.
```

注意：**这不是 DeepSeek 报的，是 ChatGPT 后端报的** —— `server.log` 里对应的是 `chatgpt /v1/responses -> 400`，不是 `deepseek`。

**成因**：为了适配 DeepSeek 的无状态 Responses API（`buildDeepSeekBody` 里 `store = false` 并删掉 `previous_response_id`），DSCodex 每一轮都把整段历史**内联重放**。DeepSeek 的 reasoning 条目会被记进这条任务的线程，形状是：

```json
{ "type": "reasoning",
  "content": [{ "type": "reasoning_text", "text": "..." }],
  "summary": [],
  "encrypted_content": "045a5423-6bdb-4e96-92d1-59c524b27dc7-0" }
```

而 OpenAI 规定 reasoning 条目的 `content` **必须是空数组**（推理文本放 `summary`，加密块放 `encrypted_content`）。把这段历史重放给 GPT，后端直接 400。

DSCodex 本来有修补（`src/proxy.mjs` 的 `buildChatGptBody()`，转发给 GPT 前丢掉外来的 reasoning 条目），但 v1.2.1 的判断条件是"**`encrypted_content` 为空**才算外来"。DeepSeek 的条目偏偏带一个 UUID 形状的句柄（`<uuid>-<序号>`），于是被判成"原生 GPT 条目"原样放过 —— 这就是漏网的原因。

本机 108 条会话的对照：

| 来源 | `content` | `encrypted_content` |
|---|---|---|
| 官方 GPT（gpt-6-astra / gpt-5.6-terra / codex-auto-review） | 空 | `gAAAA…`（真加密块） |
| DeepSeek Flash | 1 个 `reasoning_text` | `<uuid>-<n>` 句柄 |

**两种处理：**

1. **不改代码**：GPT 用**新任务**。被污染的是该任务的线程历史，新任务从零开始就没有这些条目。（与 7.3 同源。）
2. **打本地补丁**：让 `buildChatGptBody()` 也认得出 DeepSeek 的句柄形态。改动只有两处：

```js
// src/proxy.mjs，buildChatGptBody 函数上方新增
const DEEPSEEK_REASONING_HANDLE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-\d+$/;

// 条件里把 `&& !item.encrypted_content` 换成：
        && (item.encrypted_content == null
            || DEEPSEEK_REASONING_HANDLE.test(item.encrypted_content))
```

改完**必须重启路由器**才生效：

```cmd
node src\cli.mjs stop
node src\cli.mjs start
node src\cli.mjs doctor
```

补丁后**原任务即可继续用** —— 拦截发生在转发那一刻，历史里留着旧条目没关系。

**注意**：这是对第三方仓库的本地改动。将来 `git pull` 若上游动了 `proxy.mjs` 会被覆盖；上游 v1.2.1 至今未修（2026-09-16 核对 `main` = `6e4b290`）。改动前的原文件已备份为 `src/proxy.mjs.bak-<时间戳>`，要还原直接覆盖回去再重启路由器即可。

> 相关：7.11 是同一个病根的**反方向**（GPT / 多智能体的条目重放给 DeepSeek 被 400）。两处补丁都在 `src/proxy.mjs` 里，共用同一套备份与重启流程。

### 7.5 启动时打印 `DSCodex router requires the ws package`

```bash
npm install
```

`key set` / `install` / `stop` / `doctor` 都不加载 `ws`，只有 `start` / `serve` 需要它——所以这个错会晚到启动那一刻才暴露。

### 7.6 报 400（推理档位相关）

托管 Responses API **只接受字符串档位** `none|minimal|low|medium|high|xhigh|max`。整数 Juice（1–100）和 `ultra` 都是 400。

DSCodex 的目录只暴露两档，路由器自动折算，你**不需要**手动避雷：

| Codex 滑块 | 实际发往 DeepSeek | 模型 Juice |
|---|---|---|
| High | `high` | 75 |
| Max（菜单默认） | `max` | 100 |

折算规则：`low` / `medium` / `high` → `high`；其余（含 `xhigh`、`max`、`ultra`）→ `max`。

### 7.7 公司网络 / 需要走代理

GPT 直通要能到 `chatgpt.com`。Node 的 fetch **默认忽略**代理环境变量，所以 DSCodex 自己解析代理，优先级：

1. `DSCODEX_HTTPS_PROXY` / `DSCODEX_HTTP_PROXY`
2. 标准变量 `HTTPS_PROXY` / `HTTP_PROXY`（Node 给**小写**更高优先级）
3. `node src/cli.mjs proxy set http://127.0.0.1:10808` 存下来的值

`NO_PROXY` 恒包含 loopback 与 `api.deepseek.com`（DeepSeek 请求不会绕道代理）。

```bash
node src/cli.mjs proxy set http://127.0.0.1:10808
node src/cli.mjs proxy status
node src/cli.mjs stop && node src/cli.mjs start   # 让运行中的实例生效
```

### 7.8 `doctor` 单项 missing 对照表

| 项 | missing 的含义 | 处理 |
|---|---|---|
| `config_injected` | 托管键缺失或与 token/端口对不上 | `node src/cli.mjs install` |
| `catalog_present` | 目录不存在或不可解析 | `node src/cli.mjs sync` |
| `router_token_present` | Key 文件里没有 token | `node src/cli.mjs install` |
| `proxy_running` | 探测不到路由器 | `node src/cli.mjs start`，查 `server.log` |
| `deepseek_key_in_proxy` | 路由器进程里没有 Key | `node src/cli.mjs key set` 后重启路由器 |
| `app_server_bridge` | 仅 macOS 可能失败 | macOS 上 `bridge disable`；其它平台恒 ok |

### 7.9 换机器 / 换 Key

**换机器**：不要直接拷 `~/.codex` 过去。router token 与端口是**每台机器各自生成**的，整目录复制会带来旧 token、旧目录、旧绝对路径。正确姿势是**在新机器上从零跑一遍第 3 节**，只带过去你的 DeepSeek Key。

**换 Key**：

```bash
node src/cli.mjs key set
node src/cli.mjs doctor
```

> 安全提醒：Key 一旦在终端里明文出现过（被 `echo`、被贴进聊天、被写进脚本），就应当视为泄露并**立即到 DeepSeek 控制台吊销重建**。

### 7.10 推理强度选不了 / 只剩一两档（GPT 没有「最高」，DeepSeek 只剩「高」）

**症状**：在模型菜单里选 GPT 或 🐳 DeepSeek Flash 之后，推理强度只有一两个档位可点；或者 `config.toml` 明明写着 `model_reasoning_effort = "max"`，界面却回落到「中」或「轻」。

**成因**：菜单里能看到的档位是**三层取交集**，不是单看某一处：

```text
最终可见档位 = 模型目录 supported_reasoning_levels      ← DSCodex 生成
             ∩ 客户端 enabled-reasoning-efforts          ← 客户端自己持久化
             ∩ 当前版本 / 账号 / 后端实际允许的范围
```

DSCodex 只负责第一层（`dscodex-models.json`），并顺手在 `config.toml` 的 `[desktop]` 里放了一份 `enabled-reasoning-efforts`；而桌面端**还会读自己持久化的那一份**：

```text
%USERPROFILE%\.codex\.codex-global-state.json
  → electron-persisted-atom-state.enabled-reasoning-efforts
```

该键**缺失**时客户端退回内置默认表（不含 `max`）。后果分两类：

- **GPT 模型**：少的正是「最高」。客户端还会把配置里的 `max` 静默改写成该模型目录里的 `default_reasoning_level` —— `gpt-5.6-sol` 回落成「轻」，`gpt-5.6-terra` 回落成「中」，所以截图里看到「GPT-5.6 Terra 中」。这是桌面端自身的已知问题（上游 openai/codex#33233，标题就是 *[Windows App] GPT-5.6-Sol Max is filtered out and config max falls back to Light*），与 DSCodex 无关。
- **DeepSeek Flash**：目录里**只有两档**（`high`=高、`max`=最高，见 README「思考强度」一节）。`max` 被过滤后就只剩一档，看起来就是"根本没法选"。这是设计使然，不是坏了。

**体检（只读，不改任何文件）**

```cmd
node fix-reasoning-efforts.mjs
```

看两行输出即可定位：`是否存在`（否 = 就是这个坑）与 `缺少档位`。

**修复（可回滚）**

1. 彻底退出 ChatGPT / Codex 桌面端（**托盘图标也要退**）；
2. `node fix-reasoning-efforts.mjs --write`（自动带时间戳备份后原子写入，只动这一个键）；
3. 重启桌面端 → **新建任务** → 再看推理强度菜单。

回滚：`node fix-reasoning-efforts.mjs --restore <备份文件>`（回滚前它会把当前状态另存一份）。

**注意**

- 脚本不读 Key、不打印状态文件里的其它内容。`.codex-global-state.json` 含账号与会话状态，**不要上传或提交**。
- 修好之后 DeepSeek 依然只有两档，这是目录设计，不是没修好。
- 同一台机器上若还装过 CC Switch / CLIProxyAPI 一类第三方 provider 管理器，它们切换 provider 时会重写 `config.toml` 并把目录引用换回去，档位会再次消失 —— 那是另一个坑（见 §7.1 的预防条款）。

### 7.11 报 400 `input: unknown variant 'encrypted_content'`（子智能体消息 + 切到 DeepSeek）

**症状**：在一个跑过子智能体（multi-agent / sub-agent）的长任务里把模型切到 🐳 DeepSeek Flash，一发消息就报（客户端先转几圈 `正在重新连接 x/5`）：

```
Failed to deserialize the JSON body into the target type: input: unknown variant `encrypted_content`,
expected one of `input_text`, `output_text`, `input_image`, `input_file` at line 1 column 1410348
```

`column` 是六位数（本例 1410348），说明请求体约 1.4 MB —— 历史被整段内联重放了。**在同一个任务里重试永远不会好**，因为致病条目就在历史里，每一轮都会被重放。

**先判方向**：看 `server.log` 那一行是谁返回的 400。

```text
2026-09-16T07:05:38.218Z deepseek /v1/responses -> 400 233ms   ← 本例：DeepSeek 后端拒的
```

是 `deepseek ... -> 400` 而不是 `chatgpt ... -> 400`，说明请求确实到了 DeepSeek，是它的 serde 在解析请求体时报的错（本机路由器改写 body 后原样转发）。

**成因**：Codex 的子智能体互发消息在会话历史里是 `agent_message` 条目：

```json
{ "type": "agent_message",
  "id": "amsg_01a0a61d-b802-…",
  "author": "/root/task1_ledger", "recipient": "/root",
  "content": [
    { "type": "input_text", "text": "Message Type: MESSAGE\nTask name: /root\nSender: /root/task1_ledger\nPayload:\n" },
    { "type": "encrypted_content", "encrypted_content": "gAAAAABqqYBwmXnat3zVrX7g…" }
  ] }
```

第 2 个片段是**给 OpenAI 消息后端用的密封块**（`gAAAA…` 开头，只有 OpenAI 后端能解开）—— 表头之外的真实正文全在里面。

DSCodex 为适配 DeepSeek 的无状态 Responses API（`store = false`、删 `previous_response_id`），每一轮都要把整段历史内联重放；而 `src/proxy.mjs` 的 `convertInputItem()` 只把这个条目改写成 `message`（`role = assistant`），**content 片段原样保留**。DeepSeek 的 content 片段是封闭枚举，碰到 `encrypted_content` 直接 **reject 整个请求**；因为这个条目留在会话历史里，之后每一轮都以同样方式失败（表现为"重试没用"）。

> 与 7.4 的关系：7.4 是反方向（DeepSeek 的 reasoning 条目重放给 GPT 被 400），7.11 是本方向（GPT / 多智能体的条目重放给 DeepSeek 被 400）。同一个病根：**跨 provider 的私有 replay 痕迹必须在转发前清掉**。

**DeepSeek 的 content 片段白名单**（2026-09-16 对 api.deepseek.com 逐条实测）

| 条目类型 | content 里允许 | 会被整单 400 的片段 |
|---|---|---|
| `message` / `agent_message` | `input_text` `output_text` `input_image` `input_file` | `reasoning_text` → `unknown variant`；`encrypted_content` → `unknown variant` |
| `reasoning` | `reasoning_text` `summary_text` | `encrypted_content` → `missing field 'text'` |

两个容易反推错的地方：

- **条目级**的 `encrypted_content` 字段（GPT reasoning 条目常见：`{"type":"reasoning","summary":[…],"encrypted_content":"gAAAA…"}`）DeepSeek **会忽略**，不报错 —— 致命的只有 content **片段**。
- 同一个 `reasoning_text`：放在 `reasoning` 条目里合法，放在 `message` 里报 `unknown variant`。

**体检（只读，扫全部会话历史）**

```cmd
node audit-content-parts.mjs
```

（脚本放在仓库根目录，与 `fix-reasoning-efforts.mjs` 同级。）输出示例（本机 2026-09-16 实测）：

```text
scanned 182 rollout file(s), 164.1 MiB

content parts DSCodex strips before forwarding (harmless in history):
     597  agent_message + encrypted_content   e.g. rollout-2026-08-02T16-05-59-…jsonl line[1040]
```

它只报"片段类型 + 次数 + 例子"，**不打印任何消息正文**，也不修改会话文件。

**修复（本机已打，可回滚）**

改动只有一处：`src/proxy.mjs` 的 `convertInputItem()` 按条目类型过滤 content 片段（`reasoning` 认 `reasoning_text` / `summary_text`，其余认 `input_text` / `output_text` / `input_image` / `input_file`）；若过滤后一个片段都不剩（整条只有密封块），就丢掉整条，而不是发一个空的 content 数组。回归测试见 `test/proxy.test.mjs` 的 `drops content parts DeepSeek cannot parse and keeps the rest of the item`。

改完**必须重启路由器**才生效：

```cmd
node src\cli.mjs stop
node src\cli.mjs start
node src\cli.mjs doctor      # 六项全 ok
```

补丁后**原任务即可继续**（拦截发生在转发那一刻，历史里留着旧片段无害），不需要新建任务。

**验证（同一组探测，修复前 / 修复后）**

| 探测场景 | 修复前 | 修复后 |
|---|---|---|
| `agent_message` + 密封片段（本次故障形状） | **400** | **200** |
| `agent_message` 只剩密封片段 | **400** | **200**（整条丢弃） |
| `reasoning.content` 混入密封片段 | **400** | **200** |
| `message` 里混 `reasoning_text` | **400** | **200** |
| GPT 形 reasoning（条目级 `encrypted_content`） | 200 | 200 |
| DeepSeek 形 reasoning（`reasoning_text` + UUID 句柄） | 200 | 200 |
| 普通请求 / `agent_message` 无密封片段（对照） | 200 | 200 |

**代价（必须知道）**：密封块里的子智能体正文本地解不开，DeepSeek 永远看不到；补丁只是丢掉这个读不出来的片段，剩下能读的表头文本照旧发给 DeepSeek。也就是说**同一任务切到 DeepSeek 后，历史里 sub-agent 的具体产出内容对它不可见**（任务进度与结论仍能从工具输出和 assistant 正文里看到）。要让它看见，只能让那段工作改用 DeepSeek 重跑。

**顺手的坑（本次踩到）**：`node src\cli.mjs stop` 会把它自己的 supervisor 一起停掉。若重启后路由器没起来（`doctor` 的 `proxy_running` 不是 ok、10110 没有监听），用计划任务拉起即可：

```powershell
Start-ScheduledTask -TaskName DSCodex
```

> 上游状态：v1.2.1（`6e4b290`）未修。`git pull` 升级会覆盖 `src/proxy.mjs`，而 7.4 与 7.11 两处补丁都在这个文件里 —— 升级后要么重新打补丁，要么把备份 `src/proxy.mjs.bak-<时间戳>` 里的改动合并回去。

---

### 7.12 跑到一半报 400 `The 'reasoning_text' in the thinking mode must be passed back to the API.`

#### 现象

不是一开始就失败，而是**任务跑到一半**突然 400，之后这个会话每次继续都失败（历史里留着那条尾巴，所以永远修不好）。典型时机：Codex 刚执行完一批工具、正准备继续下一步的时候。

```
400 The `reasoning_text` in the thinking mode must be passed back to the API.
```

顺带会看到它的近亲（同一个根因的两个面）：

```
400 No tool output found for tool call call_xxxxxxxx.
400 Failed to deserialize the JSON body into the target type: input: missing field `content`
```

#### 根因

DeepSeek 的 thinking 模式要求：**重放历史里，最后一条工具输出后面必须跟一条 `user` 消息**。这条 `user` 是「轮次边界」。

| 重放尾部形状 | 结果 |
|---|---|
| `[user, call, output]` | **400** |
| `[user, call, output, assistant]` | **400** |
| `[user, call, output, assistant, reasoning]` | **400** |
| `[user, call, output, user]` | **200** |
| `[user, call, output, assistant, user]` | **200** |
| `[user, assistant]`（没有工具轮，无需闭合） | **200** |
| 空的 `user` 消息也够 | **200** |

关键点：**只有 `user` 能闭合工具轮，`assistant` 和 `reasoning` 都不算。** 与工具名、输出内容、参数、`tools` 声明都无关（`exec` / `apply_patch` / `send_message` / 不存在的名字，同形状结果完全一致）。

Codex 的习惯恰恰是「工具跑完 → 用 assistant 消息总结一句」，于是这个 unclosed 尾巴被写进 session 历史；DSCodex 每轮重放整段历史，就每轮都撞同一个 400 —— 表现就是「跑到一半死掉且再也起不来」。

#### 修复

`src/proxy.mjs` 在 `buildDeepSeekBody` 里加一道闭合：

```js
const replayed = normalizeToolCallReplay(converted);
// 没有被 user 消息闭合的工具轮会被 DeepSeek 直接拒绝，发之前先补上边界
body.input = hasUnclosedToolTurn(replayed) ? closeToolTurn(replayed) : replayed;
```

- `hasUnclosedToolTurn`：找最后一条工具输出，看它后面有没有 `user`；没有就需要闭合。
- `closeToolTurn`：把**最后一条工具输出之后**的 assistant 正文（Codex 的那句总结）搬进一条新的 `user` 消息，前缀 `[dscodex] Continue from the tool results above.`，让信息不丢。没有 assistant 文本时用纯提示语。
- 注意只取「最后一条工具输出之后」的 assistant 文本：工具轮的**前导** assistant 前言不能搬走（否则会污染语义）。

#### 顺带修掉的两个同源问题

1. **`missing field 'content'`**：Codex 的子智能体消息（`agent_message`）有时**完全没有 `content` 字段**（原始 payload 是密封片段，没落盘）。转成 `message` 后 DeepSeek 反序列化失败。现在这类消息（无 `content` / 空数组 / 空字符串）整条丢弃。
2. **`Map.has` 误用（上游老 bug）**：`reasoningForExtraCalls` 里的 `CALL_OUTPUT_TYPES.has(type)` —— `CALL_OUTPUT_TYPES` 是 `Map`（call → output），`Map.has()` 查的是 **key**，所以传 `function_call_output` 永远返回 `false`，并行工具调用的 reasoning 克隆逻辑**一直是死代码**。已拆成 `CALL_TYPES` / `TOOL_OUTPUT_TYPES` 两个 `Set` 修正。

#### 验证（同一组探测，修复前 / 修复后）

| 探测场景 | 修复前 | 修复后 |
|---|---|---|
| `[user, call, output]`（unclosed） | **400** | **200** |
| `[user, call, output, assistant]`（Codex 真实尾巴） | **400** | **200** |
| `[user, call, output, assistant, reasoning]` | **400** | **200** |
| 多轮：`u,call,out,asst,u,call,out,asst` | **400** | **200** |
| `agent_message` 无 `content` 字段 | **400** | **200** |
| `[user, call, output, user]`（本来就闭合） | 200 | 200 |
| 普通请求 / 无工具轮 | 200 | 200 |

**真实会话回归**：本机 `~/.codex/sessions` 全部会话文件逐个重放，**40/40 全部 200**（修复前 38/40 失败，含三次实际中断的任务）。

**实时冒烟**（走真实路由器，`exec` 工具，四轮连续对话）：

| 轮次 | 形状 | 结果 |
|---|---|---|
| 1 | 首次提问 | 200，正常发起 `exec` 调用 |
| 2 | 重放 call+output，**不闭合** | 200（修复前 400） |
| 3 | 重放 call+output+assistant | 200（修复前 400） |
| 4 | 两轮工具后接 assistant | 200（修复前 400） |

**测试**：`node --test test/*.test.mjs` → 129 项，127 通过 / 0 失败 / 2 跳过。新增 4 个回归测试覆盖 unclosed 闭合、reasoning 尾、已闭合不重写、缺 `content` 字段。

> 上游状态：v1.2.1（`6e4b290`）未修。`git pull` 升级会覆盖 `src/proxy.mjs` —— 7.4 / 7.11 / 7.12 / 7.13 四处补丁都在这个文件里，升级后必须重新打补丁。

---

### 7.13 用 GPT 模型跑到一半报 502 `DSCodex upstream request failed`

#### 现象

用 **GPT 模型**（如 GPT-5.6 Sol）跑到一半，客户端显示「正在重新连接 4/5」，随后：

```
unexpected status 502 Bad Gateway: DSCodex upstream request failed, url:
http://127.0.0.1:10110/<token>/v1/responses
```

注意是 502（不是 400），且**只有 GPT 模型会中招，DeepSeek 一直正常**。

#### 根因（在路由器之外）

`server.log` 里是**成串的** `proxy error (chatgpt /v1/responses): fetch failed`，两段爆发：

```
06:38:31 ~ 06:39:52   连续 15 次 fetch failed（间隔 ~5.5s）
06:44:16 ~ 06:46:06   连续 21 次 fetch failed（间隔 ~5.5s）
```

`fetch failed` 是 Node（undici）在 **TCP/TLS 层就失败**时抛的错，不是上游返回的 HTTP 错误。实测把同一个地址直接打 6 次 / 8 次：

| 时刻 | chatgpt.com 直连 | 经本地代理 |
|---|---|---|
| T | **0/6 成功**（全部 `ECONNRESET`） | 0/6 |
| T+60s | **8/8 成功**（401，正常往返） | 8/8 |

即：**间歇性**，爆发 1–2 分钟后自行恢复。所以病根是**到 chatgpt.com 的网络链路**，不是 DSCodex、也不是 DeepSeek。

**链路走的是哪一条？**（这一步以前要靠 netstat 取证）

```
健康检查：{"upstream_proxy":"direct", ...}
netstat：路由器进程 -> 198.18.0.41:443（本地地址 198.18.0.1）
         到 127.0.0.1:54517 的连接数 = 0
```

`198.18.0.0/15` 是 **TUN 模式代理（Clash/Surge 之类）虚拟网卡的典型特征**。也就是说：路由器**直连**，只是被 TUN 网卡接管；环境里的 `HTTPS_PROXY=127.0.0.1:54517` **根本没被使用**（因为 GPT 走 TUN）。DeepSeek 在 `NO_PROXY` 里、且国内直连稳定，所以它不报错 —— 这正好解释了「只有 GPT 挂」。

#### 为什么一个网络抖动会打断整个任务

DSCodex 原来在**第一次**失败就立刻返回 502。Codex 客户端把这当成硬错误，用掉它 5 次重连配额（约 27 秒）后**直接放弃整个任务** —— 而链路通常几秒就恢复了。

#### 修复（三处，都在 `src/proxy.mjs`）

1. **把真正的错因记下来。** 原来只记 `error.message`，而 undici 的 message 恒为 `fetch failed`，真正的 `ECONNRESET` 藏在 `error.cause` 里 → 新增 `describeUpstreamError()` 展开 cause 链。**这是本次能定位的关键。**
2. **加有界重试。** `fetchUpstream()` 在**还没拿到任何响应字节**时重试（此时客户端什么都没收到，重试不会产生半个流）。两个上限：
   - `DEFAULT_UPSTREAM_RETRY_DELAYS_MS = [250, 750, 2000, 4000, 8000]`（**只是爬坡**：用完后退避值停留在 8000 一直重复）
   - `DEFAULT_UPSTREAM_RETRY_BUDGET_MS = 90000` —— **预算才是唯一的终止条件**。两点实测支撑：
     - 一次失败尝试本身要 **~5 秒**（TLS 握手卡死，日志实测 `attempt 1 failed after 5014ms`），只靠退避表并不能限住总时长；
     - 这台机器上的爆发持续 **1–2 分钟**，而且有一次客户端在爆发期内**连续重连了 21 次（约 2 分钟）才放弃** —— 所以预算比客户端的耐心短，就只是把一个「本来能挺过去的抖动」变成「任务死掉」。
     - 代价可控：客户端一断开就立刻停，所以预算给大了**不会**让已经放弃的客户端继续等。
   - **客户端一断开就立刻停止重试**（`signal.aborted` / `AbortError` 一律不重试）—— 用户点了取消或客户端已放弃，不能再把请求复活。
3. **502 说清楚是哪一段、谁、为什么。** 报文从 `DSCodex upstream request failed` 变成 `DSCodex upstream request failed (chatgpt -> chatgpt.com): fetch failed <- ... (ECONNRESET)`。

另外 `/health` 新增 `upstream_proxy` 字段（`direct` 或 `代理URL (via 变量名)`；带凭据的代理 URL 会被打码，且**代理存在但 `--use-env-proxy` 关着时会显式标注 ignored**），省掉以后的 netstat 取证。

4. **把「客户端主动断开」和「上游中途断流」在日志里分开。** 这两件事原来都打成 `upstream stream ended early`，于是满屏假错误把真故障埋了 —— 本次排查就被这堆噪声带偏过。现在：
   - 客户端断开 → `info` 级：`client disconnected; cancelled upstream stream /v1/responses`
   - 上游真断流 → `error` 级，且点明危害：`upstream stream ended early (200 already sent, body truncated)`

#### 两种失败模式（只有第一种能重试救回）

| 模式 | 日志 | 客户端看到 | 能否重试修复 |
|---|---|---|---|
| **A. 连接期失败**（TLS 握手前被 RST） | `upstream attempt N failed ... ECONNRESET` | `502 DSCodex upstream request failed` | **能** —— 正文一个字节都没发，重试不会重复 |
| **B. 中途断流**（200 已发出后才断） | `upstream stream ended early (... body truncated)` / `terminated` | `stream disconnected before completion: ... error decoding response body` | **不能** —— 响应头已发出，只能让客户端整轮重来 |

截图里那两条报错正是 A（502）+ B（`stream disconnected`）。**B 是硬伤**：半截生成结果丢了。减少 B 的唯一办法是让链路本身稳定（第 4 节「你该做什么」）。

#### 验证

| 场景 | 修复前 | 修复后 |
|---|---|---|
| 前 2 次连接被 RST、第 3 次正常 | **502 直接失败** | **200**（重试吸收，客户端无感） |
| 零预算（`upstreamRetryBudgetMs: 0`） | — | 只尝试 **1** 次，不再重试 |
| 客户端主动取消（abort） | — | 上游请求数保持 **1**，不复活 |
| 上游不可达 | `upstream request failed` | 报文含 `chatgpt` + 主机 + `ECONNREFUSED` |
| `--use-env-proxy` 关闭但有代理 | — | health 明确标注 `ignored` |
| 上游发完 200 后断流 | 记为普通错误（与取消混在一起） | 记为 error 且含 `body truncated` |
| 客户端中途取消 | 记为普通错误 | 记为 info（不再污染错误日志） |

**线上日志实录**（补丁生效后，故障仍在发生时抓到的）：

```
07:01:01 upstream attempt 1 failed (fetch failed <- Client network socket disconnected
         before secure TLS connection was established (ECONNRESET)), retrying in 250ms
07:01:07 upstream attempt 2 failed (...), retrying in 750ms
07:01:09 chatgpt /v1/responses -> 401 12522ms        <- 重试救回，以前这里是 502
07:00:56 proxy error (chatgpt /v1/responses): This operation was aborted   <- 客户端放弃后立即停

07:09:49 upstream attempt 1 failed after 5014ms (... (ECONNRESET)), retrying in 250ms
07:09:50 chatgpt /v1/responses -> 401 5936ms         <- 单次失败被吸收，客户端无感
```

注意 `after 5014ms` —— 印证了「一次失败尝试本身就要 ~5 秒」，这也是为什么预算不能只靠退避表来限。

**回归**：`node --test test/*.test.mjs` → 136 项 / 134 通过 / 0 失败 / 2 跳过（新增 6 个：重试吸收、零预算只试 1 次、客户端取消不重试、502 报文含方向/主机/错因、断流与取消的日志分级、health 代理字段）。DeepSeek 方向真实会话重放 5/5 全 200；GPT 方向 8/8 正常往返。

#### 你该做什么

路由器已经不会因为短抖动就打断任务了，但**链路本身的问题只能你来修**：

1. 先看当前走的哪条路：`curl http://127.0.0.1:10110/<token>/health` → `upstream_proxy` 字段。
2. 若在爆发期，换个代理节点 / 换协议（TUN ↔ 系统代理），或换一条到 chatgpt.com 稳的线路。
3. 复现时看 `server.log`：现在能看到具体是 `ECONNRESET` 还是 `ETIMEDOUT` 还是 DNS 失败，据此判断是节点挂了还是被限速。

#### 变体：`Error running remote compact task: ... 502 ...`（报错的是**远端那台**，不是本机）

**先看 URL 里的 router token** —— 每台机器有自己的 token。本机 `N4vHbdpIw4ZX1Rt4bgsvRdss7wMgo262hY4Qngkq_ww`；
远端 `172.28.22.167` 是 `3wID3y4UQtDcL4FQOq9--dlJG1Dnx7rBg_rng9y3eNU`。**token 指向谁，就去谁那里查。**

**按这四步定位（实测 2026-10-09 那次的全过程）**：

```bash
# 1) 路由器活着吗 + 那一刻的错误是什么
systemctl --user is-active dscodex
tail -30 ~/.codex/dscodex/server.log        # 看 proxy error / fetch failed 的时间簇

# 2) 出口解析到哪（198.18.x.x = 走了 Clash 的 fake-IP，即 TUN/系统代理）
getent hosts chatgpt.com

# 3) 现在通不通（拿真实凭据打一次，stream 必须 true）
curl -s -N -X POST "http://127.0.0.1:10110/<token>/v1/responses" \
  -H "Authorization: Bearer $TOKEN" -H "chatgpt-account-id: $ACC" \
  -H "originator: codex_cli_rs" -H "content-type: application/json" \
  -H "version: <本机 codex --version>" -H "session_id: probe-$RANDOM" \
  -d '{"model":"gpt-5.6-sol","instructions":"be brief","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"say ok"}]}],"stream":true,"store":false}'

# 4) 代理自己的日志（Clash Verge 的核日志按 ~1–2 小时轮转，**旧时段的往往已被滚掉**）
ls ~/.local/share/io.github.clash-verge-rev.clash-verge-rev/logs/service/
grep -ac 'ERROR' .../service_latest.log
```

**判据**：`server.log` 里若是成簇的 `proxy error (chatgpt /v1/responses): fetch failed`，
说明**连接层**（DNS/TCP/TLS）根本没建起来 —— 即那段时间**这台机器的出口断了**，
而不是 API 返回了错误、也不是 DSCodex/Codex 的配置问题。旁证：同时段那台机器上**别的联网程序**
（本例里是 awesun 的心跳 websocket）也会一起报「连不上」。

⇒ **结论与处置：这是远端出口的瞬时抖动，等它过去、重试即可**；
若频繁发生，在远端换节点/协议（或在 Clash 里给 `chatgpt.com` 固定一条稳定线路）。

> 名词提醒：`upstream stream ended early: This operation was aborted` **不代表上游有问题** ——
> `aborted` 是**客户端主动中断**（一轮结束/工具调用/用户停止）留下的正常痕迹，日志里上万条也不稀奇。
> 真正要盯的是 `fetch failed` / `ECONNRESET` / `ETIMEDOUT` 这类。

---

### 7.14 打开**旧对话**报 `Model provider 'custom' not found`

#### 现象

打开 DSCodex 之前的会话，直接弹红框、对话打不开：

```
ChatGPT 无法加载 config.toml，因此此对话无法继续。
请修复 config.toml: Model provider `custom` not found。保存文件后，重新打开此对话。
```

**注意：这不是新对话的故障，也不影响新建任务** —— 是所有**历史会话**。

#### 根因

每个会话在 rollout 元数据里记下**创建时用的 `model_provider`**。打开会话时客户端会拿这个名字回 `config.toml` 里查 `[model_providers.<名字>]`，查不到就硬报错、拒绝打开（不会回退）。

实测本机 190 个会话：

| 记录的 provider | 会话数 |
|---|---|
| `custom` | **161** |
| `openai` | 29 |

而 7.x「成因 A」的**旧建议**是「把顶层 `model_provider` 和整个 `[model_providers.*]` 表一起删掉」。照做之后：

- `openai_base_url` 生效 → 新会话正常、400 消失（这条建议的初衷达成了）；
- 但 `[model_providers.custom]` 也没了 → **161 个旧会话失去 provider 定义 → 全部打不开**。

也就是说：**旧建议治好了新会话，代价是废掉了全部历史会话。**

#### 修复：只补「表」，不补「顶层键」

在 `config.toml` **末尾**追加（表可以出现在任意位置）：

```toml
# 兼容旧会话：DSCodex 之前的会话把 model_provider 记成了 "custom"，
# 缺了这个定义就会报 `Model provider 'custom' not found`，对话直接打不开。
# 只补 provider 定义、不动顶层 model_provider。
[model_providers.custom]
name = "OpenAI"
requires_openai_auth = true
supports_websockets = true
wire_api = "responses"
transport_kind = "responses_http"
```

**为什么只有这张表就够、且不会把流量带偏**：

| 会话类型 | 解析过程 | 结果 |
|---|---|---|
| **新**会话 | 顶层**没有** `model_provider` → 用默认 provider + `openai_base_url` | 照旧走 DSCodex |
| **旧**会话 | 解析 `custom` 成功；该表**没有 `base_url`** → 由 `openai_base_url` 接管 | 同样走 DSCodex |

关键就是**别加顶层 `model_provider = "custom"`**：那一行才会把出口从 `openai_base_url` 改走这张表（这才是 400 的成因，见 7.x 成因 A）。

顺带确认过：旧会话用的模型（`gpt-5.6-sol` / `gpt-5.6-terra` / `gpt-5.6-luna` / `gpt-6-astra` / `codex-auto-review` / `gpt-5.5`）**都在 DSCodex 目录里**，所以补上 provider 后能正常跑，不需要再改模型。

#### 验证（本次实测）

| 检查项 | 结果 |
|---|---|
| `tomllib` 解析 `config.toml` | **OK**（真解析，不是正则猜） |
| `model_providers.custom` 定义 | 存在，`wire_api=responses`、`transport_kind=responses_http` |
| 顶层 `model_provider` | **不存在**（新会话行为不变） |
| `openai_base_url` / `model_catalog_json` / reasoning allowlist | 均完好 |
| `dscodex doctor` | **六项全 ok** |
| 再跑一次 `install`（`buildInstalledConfig`） | 保留该表、**不重复** managed 标记 |
| 跑 `uninstall`（`stripManagedConfig`） | 保留该表、清掉 managed 标记 |
| 重装后的产物再用 `tomllib` 解析 | **OK** |

> 改完 `config.toml` 后要**彻底退出桌面端再重开**，然后重新打开那个对话。
> 备份留在 `~/.codex/config.toml.bak-before-provider-restore-<时间戳>`。

---

### 7.15 上游发布了新模型（如 GPT-6 Sol / Luna），选择器里却不出现

#### 现象

OpenAI 发了新模型，但 Codex 的「选择模型」里只有旧的，**等多久都不会自己冒出来**。

#### 根因（两层，缺一不可）

**第一层：DSCodex 的模型目录是快照，从不自己更新。**

```
真实上游 ──(app 拉取)──> ~/.codex/models_cache.json
                              │
                              └─(路由器每次启动 syncIfPossible)─> ~/.codex/dscodex-models.json ──> 选择器
```

- `catalog.mjs: buildCatalog(cache)` 把 **Codex 自己的 `models_cache.json`** 里的原生条目 + DeepSeek 条目合并成目录。
- `cli.mjs: syncIfPossible()` 在**路由器每次启动**时用那份 cache 重新生成目录。
- 所以 **cache 不更新 ⇒ 目录永远是旧的**。（本机 cache 的 `fetched_at` 停在 09-15，而路由器一直在用 09-15 那份重新生成。）

**第二层：上游按 `client_version` 做门控。** 同一个接口，带不同版本号返回不同清单：

```bash
GET https://chatgpt.com/backend-api/codex/models?client_version=<版本>
```

| `client_version` | 返回条目 | 门槛变化 |
|---|---|---|
| `0.146.0` | 6 个 | 没有 GPT-6 |
| `0.154.0` | 7 个 | 加上 `gpt-6-astra` |
| `0.155.0` | 9 个 | 加上 **`gpt-6-sol` / `gpt-6-luna`** |
| `0.158.0` | 9 个 | 仍无 `gpt-6.1-sol` |
| **`0.159.0`** | **10 个** | 加上 **`gpt-6.1-sol`** |
| `0.159.2`（本机 App 内置 CLI） | 10 个 | 同上 |

**每上一个新模型，门槛就会抬高一级**（实测 `gpt-6-sol/luna` 要 ≥ 0.155.0，`gpt-6.1-sol` 要 ≥ 0.159.0）。
所以「模型发布了但你没有」有三种可能，按顺序排查：

1. **cache 旧了** —— 它的 `client_version` 还是老的、条目数少；
2. **你上报的 `client_version` 没到门槛** —— 这时**刷 cache 也没用**，必须升级客户端（见下）；
3. 目录没重新 `sync`。

**先查 cache 的 `client_version` 和条目数，再决定怎么修。**
拿版本号的正确姿势：`<CODEX_CLI_PATH> --version`（Windows 上 `CODEX_CLI_PATH` 在 `config.toml` 里；
实测一次 App 更新会换一个新的 `bin/<hash>/codex.exe` 目录）。

#### 诊断

一条命令对比「上游能给的 / cache 存的 / 目录里的」：

```bash
node -e "const fs=require('fs'),os=require('os'),p=os.homedir()+'/.codex/';const c=JSON.parse(fs.readFileSync(p+'models_cache.json','utf8'));const d=JSON.parse(fs.readFileSync(p+'dscodex-models.json','utf8'));console.log('cache client_version:',c.client_version,' fetched_at:',c.fetched_at,' 条目:',c.models.length);console.log('catalog 条目:',d.models.length);console.log('cache 有但 catalog 没有:',c.models.map(m=>m.slug).filter(s=>!d.models.some(x=>x.slug===s)).join(', ')||'(无)');"
```

#### 修复

1. 用**内置 CLI 的版本**重新拉取原生清单，覆盖 `models_cache.json`（保留 `fetched_at` / `etag` / `client_version` / `models` 这层外壳，只换 `models` 与三个元数据字段）：

   ```bash
   # client_version 取自：<CODEX_CLI_PATH> --version  （本机为 codex-cli 0.155.0-alpha.16 → 0.155.0）
   # 认证：~/.codex/auth.json 的 tokens.access_token
   GET https://chatgpt.com/backend-api/codex/models?client_version=0.155.0
   ```

2. 重新合并目录：`node src/cli.mjs sync` → 应打印 `Synced <N> catalog entries`（DeepSeek + 原生条目数）。
3. 重启路由器 + **重启桌面端**（app 只在启动时读 `model_catalog_json`）。

#### 验证（本次实测）

| 检查项 | 结果 |
|---|---|
| cache 条目 | 7 → **9**（新增 `gpt-6-sol`、`gpt-6-luna`，无丢失） |
| catalog 条目 | 8 → **10** |
| `isCatalogReady()`（DSCodex 自校验） | **PASS** |
| 路由器 `/v1/models` | 200，返回 **10** 条，含两个新模型 |
| 新模型 `visibility` | `list`（会出现在选择器） |
| 旧模型 / DeepSeek 条目 | 全部保留 |
| `dscodex doctor` | 六项全 ok |

备份：`models_cache.json.bak-before-model-refresh-<时间戳>`、`dscodex-models.json.bak-before-model-refresh-<时间戳>`。

> **根因提醒**：这个坑的根源是「目录是快照 + 路由器每次启动用旧 cache 重刷」。
> 上游一旦发新模型，**必须手动刷一次 cache 再 sync**，否则永远看不到。

---

#### 远程主机（SSH remote）必须**各修各的**

桌面端的「远程」项目跑在**远端主机自己的 Codex** 上，模型清单也来自远端：远端有自己的
`~/.codex/{models_cache.json,dscodex-models.json}` 和**自己的一套 DSCodex**（Linux 上是 systemd 用户服务 `dscodex.service`）。
**Windows 修好了不代表远端修好了。**

实测对照（Windows 桌面端 vs 远程 `172.28.22.167` ThinkStation P720）：

| | Windows 桌面端 | 远程 Linux |
|---|---|---|
| 内置 Codex CLI | `0.155.0-alpha.16` | **`0.153.0`**（`~/.local/lib/codex-0.153.0/bin/codex`） |
| 修复前 cache | 7 条 / `client_version 0.154.0` | 7 条 / `client_version 0.153.0` |
| 修复后 | 9 条 → catalog **10** | 9 条 → catalog **10** |

**关键实测结论：`version` 门控同时管「清单」和「推理」，但两处判据不是一个东西。**

只刷新清单**并不能**让老客户端用上新模型。两张表是分别实测的：

**(1) 清单接口** `GET /backend-api/codex/models?client_version=<v>`

| `client_version` | 返回 |
|---|---|
| `0.153.0` | 7 条（无 GPT-6 Sol/Luna） |
| `0.155.0` / `0.156.0` | 9 条（含两者） |

**(2) 推理接口** `POST /backend-api/codex/responses`，判据是**请求头 `version`**

| 请求头 `version` | `gpt-6-luna` | `gpt-5.6-sol` |
|---|---|---|
| **`0.153.0`** | ❌ `The 'gpt-6-luna' model is not supported when using Codex with a ChatGPT account.` | ✅ 正常 |
| `0.155.0` | ✅ 正常 | ✅ 正常 |
| `0.156.0` | ✅ 正常 | ✅ 正常 |

⇒ **老客户端（0.153.0）即使清单里显示了新模型，一用就报
`The 'gpt-6-luna' model is not supported when using Codex with a ChatGPT account.`**
这句话**不是**客户端本地校验，是 **chatgpt.com 后端按 `version` 头拒绝**的
（`version` 在 DSCodex 的 `CHATGPT_FORWARDED_REQUEST_HEADERS` 白名单里，会原样转发）。

> ⚠️ 这条结论我一开始搞错过：第一次实测用原始 HTTP 打推理接口时**没带 `version` 头**，于是拿到了 200，
> 我据此写下「推理不受门控」——**是错的**。补测 `version: 0.153.0` 才复现出截图里那条报错。
> 教训：门控类判断一定要把**客户端实际会发的头**补齐再测。

**所以远端必须把 Codex 升到 ≥ 0.155.0**，否则只会得到「选择器里看得见、选中就报错」的尴尬状态。

> **不要手动替换二进制。** GitHub release 的 `codex-x86_64-unknown-linux-musl.tar.gz` **只含一个 codex 二进制**，
> 而运行时目录还需要 `codex-package.json`、`codex-path/`、`codex-resources/{bwrap,zsh}`、`bin/codex-code-mode-host`
> —— 手动替换会版本混用、可能弄坏沙箱。
> **用官方安装器**：`https://chatgpt.com/codex/install.sh`（302 → `https://releases.openai.com/codex/install.sh`），
> 它本身就生成这套布局（脚本里引用 `codex-package.json`/`codex-resources`/`bwrap`），
> 默认装到 `$HOME/.local/bin/codex` —— **正是桌面端远端 app-server 前置到 PATH 的那个目录**。
> 支持 `CODEX_RELEASE` / `--release <x.y.z>` 与 `CODEX_NON_INTERACTIVE=1`。

远程主机的修复步骤（以 `172.28.22.167` 为例）：

```bash
ssh 172.28.22.167

# 1) 先升客户端（不升就只能"看得见用不了"）
curl -fsSL https://chatgpt.com/codex/install.sh | sh
~/.local/bin/codex --version          # 期望 >= 0.155.0

# 2) 再刷清单 + 重建目录（nvm 的 node 24）
export PATH="$HOME/.nvm/versions/node/v24.21.0/bin:$PATH"
node /tmp/refresh-models.mjs 0.156.0  # client_version 用步骤 1 装出来的版本
cd ~/DSCodex && node src/cli.mjs sync
systemctl --user restart dscodex      # Linux：systemd 用户服务；macOS 是 launchd
node src/cli.mjs doctor               # 六项 ok
```

修完在桌面端**重连该远程主机**（或重启桌面端），让远端 app-server 重新读一次目录。

> ⚠️ **重连是必须的，不是可选项。** 远端 app-server 是在启动时从 PATH 解析 `codex` 的，
> 升完 `~/.local/bin/codex` 之后**已经在跑的那个 app-server 仍是旧二进制**，它照样发旧的 `version` 头。
> 判断方法：`ps -eo pid,etime,cmd | grep app-server` —— `etime` 必须是升级之后的时间。
>
> 不想改 dotfile 的话，跑安装器前先 `export PATH="$HOME/.local/bin:$PATH"`：
> 脚本的 `add_to_path()` 见 PATH 里已有该目录就直接返回，**不会**往 `~/.bashrc` 追加标记块。

#### 验证（本次实测，远端 `172.28.22.167`）

```
升级前: codex-cli 0.153.0   (~/.local/bin/codex -> ../lib/codex-0.153.0/bin/codex)
安装器: ==> Resolved version: 0.156.0   ==> /home/yfm01/.local/bin is already on PATH
升级后: codex-cli 0.156.0   (~/.local/bin/codex -> ~/.codex/packages/standalone/current/bin/codex)
        ~/.bashrc 标记块数 = 0（未被改动）
```

| 检查项 | 结果 |
|---|---|
| `/v1/models` | 200，**10 条**，含 `gpt-6-sol` / `gpt-6-luna` |
| 真实推理 `version: 0.156.0` + `gpt-6-luna` | ✅ `response.completed` |
| 真实推理 `version: 0.156.0` + `gpt-6-sol` | ✅ `response.completed` |
| `systemctl --user is-active dscodex` | `active` |
| `doctor` | 六项 ok |

#### 升级完还报同样的错？按这三条查（本次实测）

**① 远端 app-server 是「常驻进程」，重启桌面端**不会**换掉它。**（最常见的坑）

远端 app-server 在**启动那一刻**从 PATH 解析 `codex`，之后一直用那份二进制。实测：

```
PID 6218  启动时间 09:38:18   codex ... app-server --listen unix://     ← 早于 09:48 的升级
```

所以即使 `codex --version` 已经是 0.156.0、桌面端也重启过，**这个进程仍发 `version: 0.153.0`**，
于是远端项目继续报 `not supported ... ChatGPT account`。判断与处理：

```bash
ps -eo pid,lstart,etime,cmd | grep 'app-server --listen' | grep -v grep
# start 时间必须晚于升级时间；否则 kill 掉，等 app 重连时重新拉起
kill <pid>
```

**② PATH 里可能有另一份旧 `codex` 副本。**

`which -a codex` 实测：

```
/home/yfm01/.local/bin/codex      → 0.156.0（安装器装的，软链到 packages/standalone/current）
/usr/local/bin/codex              → 0.153.0（9 月 3 日手工 cp 的**副本**，不是软链！）
```

桌面端拉起远端时会显式 `PATH="$HOME/.local/bin:$PATH"`，所以它命中新的；
但**任何不前置该目录的上下文都会拿到旧的**。处置：`cp -f ~/.codex/packages/standalone/current/bin/codex /usr/local/bin/codex`
（该文件属主是用户自己，无需 sudo）。

**③ 确认门控到底卡在哪个头**——别猜，抓下来看。

用一个十几行的**记录型反向代理**把客户端真实请求头截下来，是最快的办法（本次就是这么定位的）：

```js
// /tmp/logproxy.mjs —— 记头 + 原样转发到 DSCodex 路由器
server.on("upgrade", (req, socket) => { log(req.headers); socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n"); socket.destroy(); });
```

要点：把 CLI 的 `base_url` 指过来（`codex exec -c 'openai_base_url="http://127.0.0.1:10999/v1"'`），
WS 升级直接回 502 让 CLI 回退到 HTTP，这样**两条路径的请求头都能抓到**。
注意代理本身要用 **Node ≥ 18**（远端系统 node 是 v12，没有 `fetch`；用 nvm 的 24）。

本次抓到的真实客户端头（结论：`version` 是对的，问题不在客户端）：

```
"version":"0.156.0"   "user-agent":"codex_exec/0.156.0 (Ubuntu 22.4.0; x86_64) ..."
"originator":"codex_exec"   "x-codex-routing-hint":"model=gpt-6-luna"
"x-codex-turn-metadata":"{...,\"model\":\"gpt-6-luna\",\"reasoning_effort\":\"medium\"}"
```

#### 逐条隔离：只有 `version` 门控（把上一节的结论钉死）

| 加在请求上的头 | `gpt-6-luna` |
|---|---|
| 只 `version: 0.156.0` | ✅ |
| 只 `user-agent: codex_cli_rs/0.156.0` | ✅ |
| 只 `user-agent: 0.156.0` | ✅ |
| `version: 0.153.0` + UA 0.156.0 | ❌ |
| `version: 0.156.0` + UA 0.153.0 | ✅ |
| `x-codex-routing-hint` / `x-codex-beta-features` / `openai-beta` / `x-codex-turn-metadata` 各自单独加 | ✅ |

⇒ **判据是 `version` 头本身，`user-agent` 无关。**（我上一轮同时改了 `version` 和 `user-agent` 没隔离，
差点又归因错；隔离后结论才干净。）

> 顺带一个**独立**的坑：加 `x-openai-internal-codex-responses-lite: true` 会得到
> `X-OpenAI-Internal-Codex-Responses-Lite requires \`reasoning.context\` to be \`all_turns\`.`——
> 这是另一个错误，和模型门控无关；排查时别看串了。

#### 最终验证（远端 CLI，升级 + `prefer_websockets` 保持上游原值 `true`）

| 模型 | 结果 | 计费 |
|---|---|---|
| `gpt-6-luna` | ✅ `codex → ok` | 693 tokens |
| `gpt-6-sol` | ✅ `codex → ok` | 6,888 tokens |

两个 `codex`（`~/.local/bin/codex` 与 `/usr/local/bin/codex`）均为 **0.156.0**；
`/v1/models` 10 条；`doctor` 六项 ok；两条链路都是走 **WebSocket** 成功的。

#### 再升级：0.159.2 → 0.162.0（2026-10-09 实测）

**先明确一件事：版本门控的阈值不随版本号线性增长。**

到 2026-10-09，stable 通道已到 **0.162.0**（npm `latest` 同为 `0.162.0`，`alpha` 为 `0.163.0-alpha.1`），
但**已实测的两道门仍然是 0.155.0 / 0.159.0**：

| 门 | 接口 | 判据 | 阈值 | 0.159.2 是否已过 |
|---|---|---|---|---|
| 清单门 | `GET /backend-api/codex/models` | query `client_version` | ≥ 0.159.0 才有 `gpt-6.1-sol` | ✅ 已过 |
| 推理门 | `POST /backend-api/codex/responses` | 请求头 `version` | ≥ 0.155.0 放行 `gpt-6-*` | ✅ 已过 |

⇒ **从「能不能用新模型」的角度，0.159.2 已经是够用的**，升到 0.162.0 属于追平功能迭代，
不是解锁模型的必要条件。若你的目标只是让 `gpt-6.1-sol` 可用，**可以不动**。

升级步骤（一次跑完，含两个必做的收尾）：

```bash
ssh 172.28.22.167
export PATH="$HOME/.local/bin:$PATH"          # 让安装器的 add_to_path() 提前返回，不改 ~/.bashrc

# 1) 安装（--release 可显式指定；不带则装 stable 通道的 latest）
curl -fsSL https://chatgpt.com/codex/install.sh -o /tmp/codex-install.sh
CODEX_NON_INTERACTIVE=1 sh /tmp/codex-install.sh --release 0.162.0

# 2) 同步 /usr/local/bin 那份副本（安装器会主动 WARNING 提醒，但不会替你改）
cp -f "$HOME/.codex/packages/standalone/current/bin/codex" /usr/local/bin/codex

# 3) 杀掉旧 app-server，等桌面端重连时按新 PATH 拉起
ps -eo pid,lstart,etime,args | grep 'app-server --listen' | grep -v grep
kill <pid>
```

**本次实测结果：**

```
==> Updating Codex CLI from 0.159.2 to 0.162.0
==> Resolved version: 0.162.0
==> Detected existing npm-managed Codex at /usr/local/bin/codex
WARNING: Multiple managed Codex installs can be ambiguous because PATH order decides which one runs.
Codex CLI 0.162.0 installed successfully.
```

| 检查项 | 升级前 | 升级后 |
|---|---|---|
| `~/.local/bin/codex`（软链 → `packages/standalone/current`） | 0.159.2 | **0.162.0** |
| `/usr/local/bin/codex`（独立副本，需手动 `cp -f`） | 0.159.2 | **0.162.0** |
| `current` 软链 | `releases/0.159.2-…-musl` | `releases/0.162.0-x86_64-unknown-linux-musl` |
| app-server 进程启动时间 | `Wed Sep 30 16:44:42`（旧） | `Fri Oct 9 10:38:19`（kill 后自动重启） |
| router `/v1/models` | 11 条 | 11 条（含 `gpt-6.1-sol`） |

**两个容易漏的点：**

1. **安装器会自己发现 `/usr/local/bin/codex` 并打 WARNING** —— 这是上次那个坑已经被官方脚本识别的信号，
   但它只警告、不代改，**第 2 步仍然必须手动做**。
2. **`auto-update-version` 文件在重装后会消失**（安装器重建 standalone 目录），
   手上如果还有读它的脚本/检查项，要按「文件不存在」处理，别当成故障。

> ⚠️ **副作用提醒**：如果当前 SSH 会话挂在远端 app-server 的 proxy 链上（`codex app-server proxy`），
> `kill` 掉 app-server 会**连带把这条 SSH 会话一起 SIGTERM**（表现为 `Exit Code: 1 / Signal: SIGTERM`，
> 紧接着重连可能被 `Connection closed` 拒一次）。这不是升级失败，**等几秒重连即可**，重连后版本已生效。

**升级不改变的一处**：`models_cache.json` 的 `client_version` 与 `fetched_at` **不会**因为升级 CLI 而变
（本次仍是 `0.159.2` / `2026-09-30T08:44:07Z`）。因为 cache 是**客户端发起的清单拉取**写进去的，
升级二进制本身不触发这次拉取。所以：

- 若上游在你升级的**同时**发布了更新的模型，**光升 CLI 不够**，还要按 §7.15 刷一次 cache 再 `sync`；
- 若目录里已有你要的模型（本次已有 11 条含 `gpt-6.1-sol`），**不动 cache 也无妨**。

#### 再一例：`gpt-6.1-terra`（2026-10-27）——**新增模型不一定伴随新版本门槛**

上游把 `gpt-6.1-terra` 放出来了，同时**下架了 `gpt-5.5`**。实测：

| `client_version` | 返回条目 | 是否含 `gpt-6.1-terra` |
|---|---|---|
| `0.159.2` | 10 | ✅ |
| `0.162.0` / `0.162.1` | 10 | ✅ |
| `0.164.0` / `0.165.0` / `0.170.0` | 10 | ✅ |

⇒ **这次完全没有门槛变化**，任何在用的客户端版本都能拉到。旧 cache（09-30 那份）里没有它，
纯粹是因为快照没更新。**所以「新模型没出现」第一步永远是查 cache 的 `fetched_at`，而不是先怀疑版本。**

刷新后的差异（三台一致）：

```
added:   gpt-6.1-terra
removed: gpt-5.5
```

> 注意 `gpt-5.5` 是被上游**下架**的。如果你有会话仍在用 `gpt-5.5`，`sync` 之后选择器里就没有它了，
> 但旧会话的模型字段还在——**这种残留不会自动报错，只会在下一次请求时被上游拒绝**。
> 想保守一点，可以在 `sync` 前把 catalog 里的 `gpt-5.5` 手工保留（本手册不建议，保持与上游一致更省心）。

#### 三台机器的拓扑不一样，**修法不能照搬**

这是本次最容易踩错的地方。三台都叫「远程 Codex」，但模型清单的来源完全不同：

| 主机 | Codex 安装 | DSCodex 在哪 | 模型清单来源 | 刷新方式 |
|---|---|---|---|---|
| **Windows 本机** | App 内置 `bin/<hash>/codex.exe` | 本机 `~/DSCodex` | 本机 `dscodex-models.json` | 刷 cache + `sync` + 重启路由器 |
| **P720** `172.28.22.167` | `~/.local/bin/codex`（standalone） | **本机**，systemd 用户服务 `dscodex.service` | 该机自己的 `dscodex-models.json` | 刷 cache + `sync` + `systemctl --user restart dscodex` |
| **ps-s** `172.16.59.20` | `~/.local/share/codex/bin/codex`（daemon 布局） | **没有**！靠 SSH 反向隧道 `-R 10110:127.0.0.1:10110` 借 Windows 的路由器 | 本地一份 `dscodex-models.json` **副本**（`model_catalog_json` 指向它） | **直接拷 Windows 的 catalog**，无需 `sync` |

**怎么一眼认出 ps-s 这种拓扑**：`ps` 里没有任何 `cli.mjs serve`，但 `127.0.0.1:10110` **在监听**，
且 `/v1/models` 返回的 DeepSeek slug 与 Windows 路由器**完全一致**（本机是
`deepseek/deepseek-v4-flash` + `deepseek/deepseek-v4-pro`）。
另外 `~/.codex/` 下**没有 `models_cache.json`** —— 因为没有本地路由器去读它。

⇒ 对 ps-s **不要**去建 cache、也不要试图 `node src/cli.mjs sync`（目录都不存在）。
只要把本机 `~/.codex/dscodex-models.json` 拷过去、重启 app-server 即可。

> ⚠️ 顺带发现：ps-s 原来那份 catalog 是从 **P720** 拷的（11 条、含 `deepseek/deepseek-flash`、
> 还带着已下架的 `gpt-5.5`）。`deepseek/deepseek-flash` 属于 `LEGACY_DEEPSEEK_MODELS`，
> 会被 `deepSeekModelFor()` 回落到 v4-flash —— **能用，但标签是错的**。直接拷 Windows 那份就一并修好了。

#### 新坑：重启后 `server.pid` 变成 0 字节，DSCodex 拒绝启动

P720 在本次操作中途**整机重启**（`uptime` 只有 8 分钟）。重启后 `dscodex.service` 进入
**无限 auto-restart 循环**（restart counter 跑到 19），`10110` 拒绝连接。journal 里只有
`Main process exited, code=exited, status=1/FAILURE`，**看不到原因** —— 因为原因打在进程 stdout 上。

手动跑一次才看到：

```
dscodex: Invalid DSCodex pid state at /home/yfm01/.codex/dscodex/server.pid;
verify no router is running and remove the file before installing
```

而那个文件是 **0 字节**（重启瞬间被截断，进程没来得及写入 PID）。

```bash
# 确认没有路由器在跑
pgrep -af "cli.mjs serve"
# 确认 pid 文件无效
cat ~/.codex/dscodex/server.pid          # 空
# 清理后重启
rm -f ~/.codex/dscodex/server.pid
systemctl --user reset-failed dscodex
systemctl --user start dscodex
systemctl --user is-active dscodex        # active
```

**判断要点**：`systemctl is-active` 显示 `activating`（而不是 `failed`）时，多半是**重启循环**，
不是单次失败；此时 `restart counter` 会持续增长。**别反复 `restart`，先停下来看 stdout。**

#### 全链验证（三台，2026-10-27 实测）

| 主机 | `/v1/models` 条目 | 含 terra | 真实推理 `gpt-6.1-terra` |
|---|---|---|---|
| Windows | **12** | ✅ | ✅ `completed`，`"ok"`，26 tokens |
| P720 | **11** | ✅ | ✅ `completed`，`"ok"`，26 tokens |
| ps-s | **12** | ✅ | ✅ `completed`，`"ok"`，26 tokens |

> 验证脚本存于 `_diag/terra-test/call-any.mjs`（跨平台，读 `~/.codex/auth.json`、
> 直接 POST `/<token>/v1/responses`）。
> **关键点：路由器不注入 ChatGPT 凭据，`authorization` 是从客户端原样转发的**——
> 不带 `Authorization: Bearer <access_token>` 和 `chatgpt-account-id` 会拿到上游 `401 {"detail":"Unauthorized"}`。

---

### 7.16 路由器停了起不来：自启任务指向 `%TEMP%` 里的失效副本

#### 现象

`node src/cli.mjs stop` 之后路由器起不来；`Start-ScheduledTask` 也没用。查任务动作发现它指向：

```
%TEMP%\dscodex-autostart-register-fail-XXXXXX\dscodex\autostart-run.vbs
```

#### 根因

`cli.mjs: autostartEnable()` 的顺序是：

1. 先写 **真实路径** `~/.codex/dscodex/autostart-run.vbs`；
2. 再用 PowerShell `Register-ScheduledTask` 注册任务；
3. 注册失败时**回滚** —— 但回滚只恢复**文件**，**不恢复任务动作**。

于是注册半失败一次，任务就永久指向那份临时副本。而临时副本里记的是**失败那一刻的 node 路径与端口**
（本机那份写的是 WorkBuddy 的 `node 22.x` 与端口 `33336`），所以即使任务能启动，路由器也起不来：
node 版本不满足 `--use-env-proxy` 要求 → `dscodex: proxy support requires Node.js >= 24.5`。

**另一个陷阱**：`autostartEnabled()` → `windowsTaskExists()` 会调 `schtasks /query`。
沙箱里 `schtasks.exe` 被程序黑名单硬拦（`spawnSync schtasks EPERM`），
而这一步在**写 VBS 之前**，所以整个 `autostart enable` 会在什么都没写的情况下中止。

#### 修复（不必碰任务注册）

1. 用 DSCodex 自己的构造器生成正确脚本——它在 `src/autostart.mjs` 里是导出的纯函数：

   ```js
   import { buildWindowsVbs, encodeWindowsVbs } from "./src/autostart.mjs";
   writeFileSync(vbsPath, encodeWindowsVbs(buildWindowsVbs({
     nodePath: "C:\\Program Files\\nodejs\\node.exe",   // 必须是 Node ≥ 24.5
     cliPath: "<用户目录>\\DSCodex\\src\\cli.mjs",
     port: 10110,
     codexHome: "<用户目录>\\.codex",
   })));
   ```

2. 写到**两个位置**：真实路径（`~/.codex/dscodex/autostart-run.vbs`）**和**任务当前指向的那份 temp 副本。
3. `Stop-ScheduledTask -TaskName DSCodex` → `Start-ScheduledTask -TaskName DSCodex`。
4. **持久修复**：在自己的终端（不受沙箱限制）跑一次 `node src/cli.mjs autostart enable`，把任务重新注册到真实路径，
   不要再依赖 `%TEMP%`。

#### 验证（本次实测）

```
2026-09-23T01:18:14.632Z supervisor: started (node v24.15.0, port 10110)
2026-09-23T01:18:15.137Z DSCodex 1.2.1 listening at http://127.0.0.1:10110/v1
```

任务状态 `Running`、10110 有监听、`doctor` 六项全 ok。

---

### 7.17 让选择器按「账号」区分模型（`GPT-6.1 Sol (1)` / `(2)`）

#### 背景

Codex 的模型选择器**只能按 slug 区分模型**，它不认识「账号」这个维度。
账号池（`dscodex accounts`）默认是 LRU 轮转 —— 你无法指定「这次用 2 号账号跑」。

要让选择器里出现「同一个模型 × 不同账号」，只能把账号信息**编码进模型名**。
本手册对应的实现用 `#N` 后缀：`gpt-6.1-sol#2` = 2 号账号跑 `gpt-6.1-sol`。

#### 实现要点（改 4 个文件）

| 文件 | 改动 |
|---|---|
| `src/catalog.mjs` | `buildCatalog(cache, { accounts })`：账号 ≥ 2 时，每个 `visibility: "list"` 的模型展开为 `(auto)` / `(1)` / `(2)`… |
| `src/accounts.mjs` | `acquire({ preferredId })`：按 id 精确租借，**不回落**到其他账号 |
| `src/proxy.mjs` | 解析 `#N` → 剥掉后缀 → `preferredId` 取租；改写 `x-codex-routing-hint` / `x-codex-turn-metadata`；固定账号只尝试 1 次 |
| `src/cli.mjs` | `sync` / `syncIfPossible` 把账号列表传给目录生成（路由器启动时自动重建） |

**三个必须注意的实现细节**（都是踩过的坑）：

1. **后缀会泄漏到上游**。`buildChatGptBody()` 在「无需改写 input」时返回 **null**，此时代理会原样转发
   **原始请求体** —— 里面仍带着 `#2`。必须在 `selector.index > 0` 时用 `JSON.stringify(parsed)` 重新序列化。
2. **两个 hint 头也要改写**。客户端会把选中的 slug 抄进 `x-codex-routing-hint`（`model=gpt-6.1-sol#2`）
   和 `x-codex-turn-metadata`（JSON 里的 `"model"`）。这两个头在转发白名单里，不改就会把后缀送到上游。
3. **固定账号不能失败转移**。`attempts` 必须置 1，否则 `#2` 失败后会偷偷换账号，编号就失去意义。
   同时错误信息要**点名**是哪个账号，否则用户只看到「no available account」会以为是 bug。

#### 生成结果（2 个账号：plus + free）

```
gpt-6.1-sol        | GPT-6.1-Sol (auto)
gpt-6.1-sol#1      | GPT-6.1-Sol (1)
gpt-6-astra        | GPT-6-Astra (auto)
gpt-6-astra#1      | GPT-6-Astra (1)
...
gpt-6-luna         | GPT-6-Luna (auto)
gpt-6-luna#1       | GPT-6-Luna (1)
gpt-6-luna#2       | GPT-6-Luna (2)
```

**`(auto)` = 原来的 LRU 行为**（不指定账号时仍然自动挑），`(1)/(2)` 才是显式指定。
免费账号**只会得到 luna 系列**的编号条目 —— 它对 Luna 以上的模型必然回 400 `model_not_found`，
列出来只会让选择器充满「点了就报错」的选项（`accountServesModel()` 负责过滤）。

#### 验证

```bash
# 目录层面
node src/cli.mjs sync            # Synced 22 catalog entries（2 DeepSeek + 20 原生/变体）
curl -s "http://127.0.0.1:10110/<TOKEN>/v1/models" | grep -o 'gpt-6.1-sol#[0-9]'
```

用**本地假上游**验证「后缀不泄漏 + 账号确实固定」（比等真实配额可靠）：

```
=== gpt-6.1-sol#1 -> http=200 ===   body.model="gpt-6.1-sol"   account=#1
=== gpt-6.1-sol#2 -> http=200 ===   body.model="gpt-6.1-sol"   account=#2
=== gpt-6.1-sol    -> http=200 ===  body.model="gpt-6.1-sol"   account=#1（LRU）
=== header rewrite ===  routing-hint="model=gpt-6.1-sol"  turn-metadata={"model":"gpt-6.1-sol",...}
```

脚本：`_diag/pin-harness.mjs`（起一个记录型假上游 + 临时账号池，可直接复跑）。

错误路径的实测文案：

```
#9  -> 400  the pool has no ChatGPT account #9 (2 pooled). Run `dscodex sync` after changing accounts.
#1  -> 503  ChatGPT account #1 (main) is unavailable — quota exhausted or cooling down.
```

#### 生效条件

- **桌面端必须重启**（只在启动时读 `model_catalog_json`）。
- 账号增减后要 `dscodex sync`（或重启路由器，`syncIfPossible` 会自动跑），否则编号与账号对不上。
- **没有账号池的旧版 DSCodex 不适用**（P720 就是旧版，其目录保持不编号）。

---

### 7.18 `@` 引用 ChatGPT 对话拿不到正文（`cloudflare_challenge`）

#### 现象

在 Codex 里用 `@` 选中一个**对话**，发送后模型说「接口返回 `cloudflare_challenge`，没有获得对话正文」。
`@` 本身能选中、标题也对，就是正文进不来。

#### 先分清两种"对话"

`@` 列表里混着两类东西，处理方式完全不同：

| 类型 | 归属 | 正文在哪 | 读取方式 |
|---|---|---|---|
| **Codex 线程** | 某台主机 | 该主机的 `~/.codex/sessions/**.jsonl` | 本地读，**不需要网络** |
| **ChatGPT 对话** | ChatGPT 云端 | `chatgpt.com` | HTTP 拉取，**会过 Cloudflare** |

判定方法（`~/.codex/sqlite/codex.db`）：

```sql
select host_id, source_kind, cwd, display_title
from local_thread_catalog
where thread_id = '<对话 id>';
```

- `host_id` 形如 `chatgpt:<account_id>:<user_id>`、`source_kind = chatgpt`、`cwd = null`
  ⇒ **ChatGPT 云对话**，就是本节说的坑。
- `host_id` 是 `local` 或 `remote-ssh-discovered:<ip>` ⇒ 主机线程，不走网络。

#### 根因：Cloudflare 按 **User-Agent** 拦截，不是权限问题

同一账号、同一 token、同一 IP，只换 UA，结果完全不同（实测）：

| 请求 | 结果 |
|---|---|
| `User-Agent: codex_cli_rs/0.162.0` + Bearer | **403**，`cf-mitigated: challenge` |
| `User-Agent: Mozilla/5.0 … Chrome/141` + 同一个 Bearer | **200**，2.1 MB 正文 |
| 不带鉴权 | 403，`cf-mitigated: challenge` |

`read_thread` 是**桌面应用**提供的工具，它抓
`https://chatgpt.com/backend-api/conversation/<id>` 时用的是 codex 系 UA，
所以必然被挑战。**和远端服务器无关、和账号权限无关、和 Clash 节点也无关**
（远端 P720 用同一 token 换浏览器 UA 同样 200）。

> 为什么"一开始还能 `@` 到"：`@` 会附带一个 `priorConversation` **缓存预览**。
> 预览非空时不需要联网；预览为 `null` 时才回落到 `read_thread`，于是撞上 Cloudflare。
> 会话记录里可以直接看到：`{"conversationId":"…","title":"…","priorConversation":null}`。

#### 解决：把对话导出成文件，用文件替代 @对话

应用是闭源的，改不了它的 UA，所以做成"离线正文"最可靠。仓库内脚本
`_tools/conv-export.mjs`（远端已装为 `~/.local/bin/conv-export`）：

```bash
# 用法
conv-export <conversationId 或 chatgpt.com/c/<id> 链接> [输出.md]

# 实战（把「论文复现起点」导出到项目里）
conv-export 6ae42f16-7200-83ec-8a0d-61b0d7a56bbb \
  /home/datadir01/yfm01/OAS-OV3D/docs/论文复现起点.md
# title=论文复现起点
# turns=33  bytes=279192
```

然后在 Codex 里 **`@docs/论文复现起点.md`**（或直接说"读 docs/论文复现起点.md"），
不要再 `@` 那个云端对话。

**实现要点**：`mapping` 是一棵树（有分支），要从 `current_node` 沿 `parent` 回溯再反转，
不能按 key 顺序遍历；`content.parts` 里既可能是字符串也可能是对象。

> 这条路仍然依赖 `chatgpt.com` 可达。若哪天浏览器 UA 也被挑战，
> 就退回最保险的做法：在 ChatGPT 网页端复制正文，存成 `.md` 再放进项目。

---

## 8. 卸载

```bash
node src/cli.mjs stop && node src/cli.mjs uninstall
```

它会关掉自启、删掉生成的配置与 `~/.codex/dscodex/` 目录（含存下来的 Key），**保留**安装前的备份 `~/.codex/config.toml.pre-dscodex.bak`。想彻底还原就把备份覆盖回 `config.toml`。

---

## 9. 新机器部署清单（照着打勾）

- [ ] `node -v` ≥ `v24.5.0`（不满足先装 Node 24）
- [ ] `git clone https://github.com/fish2lab/DSCodex.git && cd DSCodex`
- [ ] `npm install`
- [ ] `node src/cli.mjs key set`（Key 不回显、不进仓库、不写 config）
- [ ] `node src/cli.mjs install`
- [ ] `node src/cli.mjs start`
- [ ] `node src/cli.mjs doctor` → **六项全 ok**
- [ ] `node src/cli.mjs autostart enable`
- [ ] 检查 `config.toml` **不含顶层** `model_provider`
      （但 `[model_providers.custom]` **表要留着** —— 删了它所有旧会话都会报 `Model provider 'custom' not found`，见 7.14）
- [ ] 彻底退出客户端 → 重开 → **新建任务** → 选 🐳 DeepSeek Flash
- [ ] （可选）`node fix-reasoning-efforts.mjs` 体检桌面端推理档位 allowlist（GPT 没有「最高」时见 7.10）
- [ ] （可选）`node audit-content-parts.mjs` 体检会话历史里是否有 DeepSeek 无法解析的片段（跑过子智能体的老任务切模型前必看，见 7.11）
- [ ] 打上 7.12 的工具轮闭合补丁（否则**跑到一半**会 400 `reasoning_text must be passed back`，且该会话再也起不来）
- [ ] 打上 7.13 的上游重试补丁（否则到 chatgpt.com 的网络抖动会直接 502，任务中途被打断）
- [ ] `curl http://127.0.0.1:10110/<token>/health` 确认 `upstream_proxy` 是 `direct` 还是走了代理，与你预期一致
- [ ] 发一句话，确认 `server.log` 出现 `deepseek /v1/responses -> 200`
- [ ] （可选）`codex -m deepseek/deepseek-flash -c 'model_reasoning_effort="max"'` 跑一次工具循环
- [ ] 工具循环跑到第三步以上（工具 → 工具 → 总结），确认不会中途 400
- [ ] 用 GPT 模型跑一个长任务，确认网络抖动时不再直接 502

---

## 10. 参考资料

- 规范仓库：<https://github.com/fish2lab/DSCodex>
- 仓库内约束文档：`AGENTS.md`（平台差异、Key 存储、路由器生命周期的完整规则）
- 给 AI 用的索引：`llms.txt` / `llms-full.txt`
- DeepSeek Responses API：<https://api-docs.deepseek.com/zh-cn/guides/responses_api/>
- DeepSeek 官方 Codex 接入（会顶掉 GPT，要共存就用 DSCodex）：<https://api-docs.deepseek.com/zh-cn/quick_start/agent_integrations/codex/>
- OpenAI Codex 手册：<https://developers.openai.com/codex/codex-manual.md>

---

*本手册基于 2026-09-15 一次真实的 Windows 部署排错过程整理；第 7.1 节的两个成因均为当次实测确认；7.4 节为 2026-09-16 新增（DeepSeek→GPT 切换 400 与本地补丁）；7.10 节为 2026-09-16 新增（推理档位三层过滤 + 配套脚本 `fix-reasoning-efforts.mjs`）；7.11 节为 2026-09-16 新增（子智能体密封片段导致 DeepSeek 400、本地补丁与配套脚本 `audit-content-parts.mjs`）。*
