/**
 * dsh-stepfun-chat —— 把阶跃星辰网页版 AI Studio（studio.stepfun.com）接进 DSH。
 *
 * 为什么封装网页而不是桌面客户端：StepCode 桌面版走 Step Plan 套餐配额，普通账号直接
 * 402；同一个账号在网页版有独立的免费额度，能直接跑。所以驱动对象是那个页面。
 *
 * 架构与 dsh-doubao-painter 同源：插件只是薄壳，真正干活的是 tools/task.mjs（独立 node
 * 子进程），这样不会被宿主主进程的 Node 能力限制，也不会卡住主进程。
 *
 * @module dsh-stepfun-chat
 */
import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { resolveRuntime } from "./resolve-node.mjs"
import { DEFAULT_CDP_PORT, DEFAULT_CHROME_EXE, DEFAULT_SITE_URL, defaultProfileDir } from "./bridge.mjs"

export const name = "dsh-stepfun-chat"

/** 需要 DSH 的工具注册表与会话工作目录。 */
export const inject = ["tools", "workingDirectory"]

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TASK_MJS = path.join(HERE, "..", "tools", "task.mjs")
const SESSIONS_MJS = path.join(HERE, "..", "tools", "sessions.mjs")

const DEFAULTS = {
  enabled: true,
  cdpPort: DEFAULT_CDP_PORT,
  chromeExe: DEFAULT_CHROME_EXE,
  profileDir: "",
  siteUrl: DEFAULT_SITE_URL,
  timeoutMs: 300000,
  appMode: true,
  newTaskPerCall: true,
  formatHint: "",
}

/** 合并配置。
 * @param {unknown} raw
 */
export function resolveConfig(raw) {
  const c = raw && typeof raw === "object" ? raw : {}
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)
  return {
    enabled: c.enabled === undefined ? DEFAULTS.enabled : Boolean(c.enabled),
    cdpPort: num(c.cdpPort, DEFAULTS.cdpPort),
    chromeExe: typeof c.chromeExe === "string" && c.chromeExe.trim() ? c.chromeExe.trim() : DEFAULTS.chromeExe,
    profileDir: typeof c.profileDir === "string" && c.profileDir.trim() ? c.profileDir.trim() : defaultProfileDir(),
    siteUrl: typeof c.siteUrl === "string" && c.siteUrl.trim() ? c.siteUrl.trim() : DEFAULTS.siteUrl,
    timeoutMs: num(c.timeoutMs, DEFAULTS.timeoutMs),
    appMode: c.appMode === undefined ? DEFAULTS.appMode : Boolean(c.appMode),
    newTaskPerCall: c.newTaskPerCall === undefined ? DEFAULTS.newTaskPerCall : Boolean(c.newTaskPerCall),
    formatHint: typeof c.formatHint === "string" ? c.formatHint : DEFAULTS.formatHint,
  }
}

/**
 * 跑一次子进程，返回它打印的 JSON。
 * @param {{file: string, env: object}} runtime
 * @param {string} script
 * @param {object} payload
 * @param {{signal?: AbortSignal, timeoutMs: number, timeoutMessage?: string, failLabel?: string}} opts
 */
function runScript(runtime, script, payload, opts) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
    let child
    try {
      child = spawn(runtime.file, [script, "--stdin-json", "--json"], {
        env: runtime.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      })
    } catch (e) {
      finish({ ok: false, error: "启动 node 子进程失败: " + (e?.message || e) })
      return
    }

    const out = []
    const err = []
    child.stdout.on("data", (d) => out.push(d))
    child.stderr.on("data", (d) => err.push(d))

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: opts.timeoutMessage || ("子进程超时（>" + Math.round(opts.timeoutMs / 1000) + "s）") })
    }, opts.timeoutMs + 30000)

    const onAbort = () => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: "调用被取消" })
    }
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener("abort", onAbort, { once: true })
    }

    child.on("error", (e) => { clearTimeout(timer); finish({ ok: false, error: "node 子进程错误: " + (e?.message || e) }) })
    child.on("close", () => {
      clearTimeout(timer)
      const stdout = Buffer.concat(out).toString("utf8").trim()
      const stderr = Buffer.concat(err).toString("utf8").trim()
      const jsonText = stdout.startsWith("{") ? stdout : (stdout.slice(stdout.indexOf("{")) || "")
      try {
        finish(JSON.parse(jsonText))
      } catch {
        finish({ ok: false, error: (stderr || stdout || (opts.failLabel || "执行失败") + "（无输出）").slice(0, 1200) })
      }
    })

    try {
      child.stdin.write(JSON.stringify(payload))
      child.stdin.end()
    } catch (e) {
      clearTimeout(timer)
      finish({ ok: false, error: "写入子进程失败: " + (e?.message || e) })
    }
  })
}

const TASK_DESCRIPTION = [
  "把任务交给阶跃星辰 Step 5（网页版 AI Studio）执行，拿回它跑完后的结果。",
  "",
  "何时使用：",
  "- 需要另一个 agent 干活而不是只回一段话：让它读文档、查资料、写代码、生成网页／应用、做多步调研，最后把成品交回来。",
  "- 需要与当前模型不同的第二意见，或想复用阶跃账号的免费额度而不是走 API 计费。",
  "- 有本地文件要它读（PDF、Word、Excel、代码等）：把绝对路径放进 files，它会读全文而不是摘要（实测 17KB 文档的中间和末尾标记都能答对）。",
  "",
  "何时不用：",
  "- 几秒内就该有答案的小问题：Step 5 是 agent，短任务也要 5~20 秒，长任务按分钟计。",
  "- 用户正在手动使用这个浏览器窗口时不要发起：自动化会和真人抢同一个输入框。",
  "- 需要稳定 JSON/API 契约的后台调用：这里驱动的是 UI，页面改版会影响选择器。",
  "",
  "用法：",
  "- 一次给一个完整任务：prompt 里写清目标、输入在哪、要什么形式的产出。它和普通对话不同，会自己规划步骤并动手。",
  "- 续跑同一个任务：把 stepfun_sessions 里拿到的标题或 id 传给 session，它会在那个会话里接着做；不传就新建任务。",
  "- 传文件给绝对路径；相对路径会被拒绝。",
  "- 返回 text（成品正文）、conversation_id、url（可直接打开看）。truncated 为 true 表示等到超时只拿到已生成的部分。",
].join("\n")

const TASK_PARAMETERS = {
  type: "object",
  properties: {
    prompt: {
      type: "string",
      description: "交给 Step 5 的任务描述。输入框实测能装 6 万字符不截断；"
        + "但内容越长它读得越慢，长材料优先走 files。",
    },
    files: {
      type: "array",
      items: { type: "string" },
      description: "随任务上传的本地文件绝对路径。实测 20 个文件全部可见；读的是全文而不是摘要。"
        + "传文件时 prompt 里只写要它做什么，不要把文件内容读出来贴进去。",
    },
    session: {
      type: "string",
      description: "继续已有会话：会话标题或 conversation id。不给就新建任务。",
    },
    timeout_ms: { type: "number", description: "等待上限，毫秒，默认 300000。" },
    wait: {
      type: "boolean",
      description: "默认 true：提交后等结果再返回。设成 false 就是异步提交——提交完立刻返回 conversation_id，"
        + "不等执行。适合长任务：拿到 id 后过一段时间用 read: true 回来取结果。",
    },
    read: {
      type: "boolean",
      description: "只读不提交：打开 session 指定的会话，读出它最后一条回答。配合 wait: false 取结果。"
        + "设成 true 时不需要 prompt。",
    },
  },
  required: [],
  additionalProperties: false,
}

const TASK_OUTPUT = {
  schema: {
    type: "object",
    properties: {
      text: { type: "string", description: "Step 5 的产出正文" },
      status: { type: "string", description: "页面上显示的完成状态，例如「已完成：4秒」" },
      seconds: { type: "number", description: "耗时（秒）" },
      conversation_id: { type: "string", description: "会话 id，可传给下次调用的 session" },
      workspace_id: { type: "string", description: "工作区 id" },
      url: { type: "string", description: "可直接打开的会话地址" },
      truncated: { type: "boolean", description: "是否因超时只拿到部分产出" },
      pending: { type: "boolean", description: "true 表示这次只提交了任务，结果还没取回" },
    },
    required: ["text"],
    additionalProperties: false,
  },
  render: (_args, value) => {
    const bits = [value.seconds.toFixed(1) + "s"]
    if (value.status) bits.push(value.status)
    if (value.truncated) bits.push("超时截断，仅为已生成部分")
    return [{ type: "text", text: "Step 5 完成（" + bits.join("，") + "）：\n" + value.text }]
  },
}

const SESSIONS_DESCRIPTION = [
  "列出这个浏览器里 AI Studio 侧边栏的会话（标题 + 链接 + 当前是否打开）。",
  "",
  "何时使用：",
  "- 想接着某个旧任务继续做，但只记得标题：拿到标题或 id 后传给 stepfun_chat 的 session。",
  "- 想确认刚才那次调用建出了哪个会话。",
  "",
  "限制：只覆盖侧边栏当前渲染出来的会话；折叠的项目分组或需要滚动才加载的更早会话不会出现。",
].join("\n")

const SESSIONS_OUTPUT = {
  schema: {
    type: "object",
    properties: {
      count: { type: "number" },
      sessions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            href: { type: "string", description: "会话路径，含 conversation id" },
            active: { type: "boolean" },
          },
          required: ["title", "href", "active"],
          additionalProperties: false,
        },
      },
    },
    required: ["count", "sessions"],
    additionalProperties: false,
  },
  render: (_a, v) => {
    if (!v.count) return [{ type: "text", text: "侧边栏里没有会话（页面可能还没加载完，或没登录）。" }]
    const lines = v.sessions.map((s) => (s.active ? "* " : "  ") + s.title + "  " + s.href)
    return [{ type: "text", text: "AI Studio 会话（" + v.count + " 个，* 为当前会话）：\n" + lines.join("\n") }]
  },
}

const STATUS_DESCRIPTION = [
  "检查阶跃 AI Studio 通道是否可用：Chrome 调试端口、专用 profile、页面是否打开、是否已登录。",
  "",
  "何时使用：",
  "- stepfun_chat 报连接失败、找不到页面、超时，先用它定位是哪一环断了。",
  "- 用户问「阶跃插件现在能用吗」「为什么没反应」时。",
  "",
  "返回 cdpAlive（Chrome 有没有开调试端口）、pageFound（有没有 studio 页签）、loggedIn（是否已登录），分别对应「浏览器没起」「没开页面」「没登录」三类故障。",
].join("\n")

/**
 * 插件入口。
 * @param {object} ctx
 * @param {unknown} rawConfig
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return

  let runtime
  try {
    runtime = resolveRuntime(process.env.DSH_HOME)
  } catch (e) {
    console.error("[dsh-stepfun-chat] " + (e?.message || e))
    return
  }

  const base = {
    cdpPort: config.cdpPort,
    chromeExe: config.chromeExe,
    profileDir: config.profileDir,
    siteUrl: config.siteUrl,
  }

  ctx.tools.register({
    name: "stepfun_chat",
    description: TASK_DESCRIPTION,
    parameters: TASK_PARAMETERS,
    output: TASK_OUTPUT,
    async execute(args, exec) {
      const readOnly = args.read === true
      const sessionArg = String(args.session ?? "").trim()
      const timeoutMsArg = Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : config.timeoutMs
      if (readOnly) {
        if (!sessionArg) throw new Error("read: true 需要同时给 session（上一次调用返回的 conversation_id）")
        const r = await runScript(runtime, TASK_MJS, {
          ...base,
          action: "read",
          session: sessionArg,
          timeoutMs: timeoutMsArg,
          appMode: config.appMode,
          newTask: false,
        }, {
          signal: exec.signal,
          timeoutMs: timeoutMsArg,
          failLabel: "读取 Step 回答失败",
        })
        if (!r?.ok) throw new Error(r?.error || "读取 Step 回答失败（无返回）")
        return {
          text: String(r.answer ?? ""),
          status: String(r.status ?? ""),
          seconds: Number(r.ms) > 0 ? Number(r.ms) / 1000 : 0,
          ...(r.conversationId ? { conversation_id: String(r.conversationId) } : {}),
          pending: Boolean(r.pending),
        }
      }
      const prompt = String(args.prompt ?? "").trim()
      if (!prompt) throw new Error("prompt 不能为空")

      const files = Array.isArray(args.files)
        ? args.files.map((p) => String(p ?? "").trim()).filter(Boolean)
        : []
      for (const p of files) {
        if (!path.isAbsolute(p)) throw new Error("files 必须是绝对路径：" + p)
        if (!fs.existsSync(p)) throw new Error("文件不存在：" + p)
      }

      const session = String(args.session ?? "").trim()
      const timeoutMs = Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : config.timeoutMs

      const result = await runScript(runtime, TASK_MJS, {
        ...base,
        prompt,
        files,
        session: session || undefined,
        timeoutMs,
        appMode: config.appMode,
        newTask: config.newTaskPerCall,
        wait: args.wait !== false,
      }, {
        signal: exec.signal,
        timeoutMs,
        timeoutMessage: "Step 5 任务超时（>" + Math.round(timeoutMs / 1000) + "s）",
        failLabel: "任务失败",
      })

      if (!result?.ok) throw new Error(result?.error || "Step 5 任务失败（无返回）")
      return {
        text: String(result.answer ?? ""),
        status: String(result.status ?? ""),
        seconds: Number(result.ms) > 0 ? Number(result.ms) / 1000 : 0,
        ...(result.conversationId ? { conversation_id: String(result.conversationId) } : {}),
        ...(result.workspaceId ? { workspace_id: String(result.workspaceId) } : {}),
        ...(result.url ? { url: String(result.url) } : {}),
        truncated: Boolean(result.truncated),
        pending: Boolean(result.pending),
      }
    },
  })

  ctx.tools.register({
    name: "stepfun_sessions",
    description: SESSIONS_DESCRIPTION,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    output: SESSIONS_OUTPUT,
    async execute(_args, exec) {
      const result = await runScript(runtime, SESSIONS_MJS, { ...base }, {
        signal: exec.signal,
        timeoutMs: 90000,
        timeoutMessage: "列出会话超时（>90s）",
        failLabel: "列出会话失败",
      })
      if (!result?.ok) throw new Error(result?.error || "列出会话失败（无返回）")
      const sessions = Array.isArray(result.sessions) ? result.sessions : []
      return {
        count: Number(result.count) || sessions.length,
        sessions: sessions.map((s) => ({
          title: String(s.title ?? ""),
          href: String(s.href ?? ""),
          active: Boolean(s.active),
        })),
      }
    },
  })

  ctx.tools.register({
    name: "stepfun_status",
    description: STATUS_DESCRIPTION,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: "object",
        properties: {
          cdpAlive: { type: "boolean" },
          port: { type: "number" },
          chromeExe: { type: "string" },
          chromeRunning: { type: "boolean" },
          siteUrl: { type: "string" },
          chromeExeExists: { type: "boolean" },
          profileDir: { type: "string" },
          pageFound: { type: "boolean" },
          loggedIn: { type: "boolean" },
          url: { type: "string" },
          hint: { type: "string" },
        },
        required: ["cdpAlive"],
        additionalProperties: false,
      },
      render: (_a, v) => [{ type: "text", text: v.hint || (v.cdpAlive ? "阶跃 AI Studio 在线" : "阶跃 AI Studio 离线") }],
    },
    async execute() {
      const { StepBridge } = await import("./step-client.mjs")
      const bridge = new StepBridge({
        port: config.cdpPort,
        chromeExe: config.chromeExe,
        profileDir: config.profileDir,
        siteUrl: config.siteUrl,
        autoLaunch: false,
      })
      try {
        return await bridge.status()
      } catch (e) {
        return {
          cdpAlive: false,
          port: config.cdpPort,
          chromeExe: config.chromeExe,
          chromeExeExists: fs.existsSync(config.chromeExe),
          profileDir: config.profileDir,
          pageFound: false,
          loggedIn: false,
          url: "",
          hint: "检查失败：" + String(e?.message || e),
        }
      }
    },
  })
}
