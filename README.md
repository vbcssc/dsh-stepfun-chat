# dsh-stepfun-chat

把阶跃星辰网页版 **AI Studio**（studio.stepfun.com）接进 DeepSeek Harness：让 agent 把任务交给 **Step 5** 执行，拿回成品。

## 窗口形态

拉起 Chrome 时用 `--app=<siteUrl>`，窗口没有地址栏、没有标签页，看起来就是一个
阶跃客户端。想换回普通浏览器窗口就把配置里的 `appMode` 设成 `false`。

`--app` 窗口可能不在前台，CDP 的输入会被丢掉，所以发送前会先把页面提到前台并
打开焦点仿真；第一次输入没进输入框时还会重试一次。

## 为什么封的是网页，不是那个 exe

桌面版 StepCode 走 Step Plan 套餐配额。实测同账号在桌面端发一条消息直接失败：

```
处理失败 / 模型请求失败 402
You exceeded your current quota, please check your plan and billing details
```

而同一个账号在网页版有独立的免费额度池（界面上写「免费：剩余 100%」），同样的任务能正常跑完。
所以这个插件驱动的是网页，不是 `StepCode.exe`。

## 它怎么工作

不逆向接口、不要 API Key。插件用 Chrome DevTools Protocol 驱动一个**专用** Chrome 实例：

1. 用 `--remote-debugging-port` + 独立 `--user-data-dir` 拉起 Chrome（不碰你日常那个浏览器，它开着也没关系）
2. 打开 studio.stepfun.com，认 composer 输入框
3. 写入指令 → 点「发送」→ 等消息区出现「已完成：Xs」
4. 取回正文与 conversation id

登录态存在那个 profile 里：第一次用之前，人要在窗口里登录一次，之后 cookie 复用。

## 三个工具

| 工具 | 做什么 |
|---|---|
| `stepfun_chat` | 把任务交给 Step 5，返回产出正文、状态、会话 id 与可直接打开的 URL |
| `stepfun_sessions` | 列出侧边栏会话（标题 + 路径 + 当前是否打开），拿标题或 id 给 `stepfun_chat` 续跑 |
| `stepfun_status` | 诊断：调试端口、Chrome 路径、专用 profile、页面是否打开、是否已登录 |

`stepfun_chat` 的参数：`prompt`（必填）、`files`（本地绝对路径，随任务上传）、`session`（续跑已有会话）、`timeout_ms`（默认 300000）。

## 命令行（也就是那个「客户端」）

插件本身是薄壳，真正干活的是一个独立 node 进程，所以同一套东西也能直接在终端里跑：

```bash
cd D:/docker_and_big_models/开源仓库-分析区/dsh-stepfun-chat

# 跑一个任务
node tools/task.mjs "把这段话改成公文风格：……"

# 带文件
node tools/task.mjs "总结这份报告的要点" --file "C:\path\report.pdf"

# 续跑已有会话（标题或 conversation id）
node tools/task.mjs "继续展开第三点" --session "RK3562烧录面试复习"

# 列会话 / 看状态
node tools/sessions.mjs
node tools/task.mjs "" --json        # 空 prompt 会被拒绝，用来确认参数校验
```

机器可读输出用 `--json`；插件调用走 `--stdin-json --json`（stdin 进、stdout 出，免去命令行转义）。

## 配置

`cordis.patch.yml` 里有默认值，也可以在自己的 profile overlay 里覆盖：

| 键 | 默认 | 说明 |
|---|---|---|
| `cdpPort` | `9333` | Chrome 调试端口；与豆包的 9225、千问办公的 9444 错开 |
| `chromeExe` | `C:\Program Files\Google\Chrome\Application\chrome.exe` | 装到别处就改这里 |
| `profileDir` | `%LOCALAPPDATA%\dsh\chrome-profile` | 专用浏览器 profile；空串走默认 |
| `siteUrl` | `https://studio.stepfun.com/` | 站点入口 |
| `timeoutMs` | `300000` | 单次任务等待上限 |
| `newTaskPerCall` | `true` | 每次调用新建任务；已在首页时不会重复点击 |

## 安装

本机已经接到 `desktop` profile 了（`package.json` 的 `dependencies` + `dsh.profile.bundles`，
外加 `node_modules/dsh-stepfun-chat` 一个目录联接）。**重启 DSH 后生效。**

装到别的机器：

```bash
dsh plugin --profile desktop add "link:D:\path\to\dsh-stepfun-chat"
# 再把 dsh-stepfun-chat 加进该 profile 的 dsh.profile.bundles
```

## 已知限制

1. **页面改版会失效。** 选择器集中在 `lib/bridge.mjs` 的 `SEL` 和 `lib/step-client.mjs` 的 `READ_*` 常量里，改这一处即可。
2. **单窗口串行。** 和豆包一样，同一个浏览器只有一套输入框；并发调用会互相抢。
3. **要登录。** 未登录时 `stepfun_status` 报 `loggedIn:false`，界面停在登录墙。
4. **额度由账号决定。** 插件只负责把任务交出去，余额用完是平台行为。
5. **长任务按分钟计。** Step 5 是 agent，会自己规划步骤；`timeout_ms` 默认给到 5 分钟。

## 排障

| 现象 | 先看 | 处理 |
|---|---|---|
| `找不到输入框（composer）` | `stepfun_status` 的 `loggedIn` / `url` | 在专用 Chrome 窗口里登录一次 |
| `连上了 CDP，但没找到 studio.stepfun.com 的页面` | `stepfun_status` 的 `pageFound` | 插件会自动开页签；若端口被别的程序占用就换 `cdpPort` |
| 端口通但页面一直空 | 专用 profile 里已有的 Chrome | 先完全退出那个 Chrome（同 profile 不能双开），再重试 |
| 任务跑完但 `text` 为空 | 页面本身 | 用返回的 `url` 打开看，通常是任务在界面上仍在收尾 |

## 测试

```bash
node --test tests/plugin.test.mjs   # 装配级：注册、schema、参数校验
node tools/task.mjs "只回复两个字：通了" --json   # 真实链路
```

实测一次真实任务（「只回复一个字：快」）端到端 7.3 秒，页面状态「已完成：3秒」。
