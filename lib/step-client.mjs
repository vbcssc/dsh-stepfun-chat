/**
 * StepBridge —— 网页版 AI Studio 的业务层：新建任务、发指令、等完成、取回复、列会话。
 *
 * 底层（CDP 连接、Chrome 启动、标签页选取）都在 ./bridge.mjs；这一层只关心页面语义。
 * 页面结构的选择器全部集中在下面的常量里，页面改版时改这一处。
 */
import fs from "node:fs"
import {
  CdpSession, DEFAULT_CDP_PORT, DEFAULT_CHROME_EXE, DEFAULT_SITE_URL, SITE_HOST,
  defaultProfileDir, isCdpAlive, listTargets, openTab, pickSiteTarget, parseIds,
  launchChrome, waitForCdp, chromeRunning, SEL,
} from "./bridge.mjs"

/** 常用的底层常量从这一层一起导出，调用方只需 import 一个模块。 */
export { DEFAULT_CDP_PORT, DEFAULT_CHROME_EXE, DEFAULT_SITE_URL, defaultProfileDir }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 读「最新一条助手消息」：状态行 + 正文 + 页面上共有几条消息。 */
const READ_LATEST = `(() => {
  const scroll = document.querySelector("div.studio-hover-scroll")
  if (!scroll) return { state: "no-scroll" }
  let node = scroll
  for (let i = 0; i < 2 && node; i++) node = node.firstElementChild
  if (!node) return { state: "no-list" }
  const items = Array.from(node.children)
  const isUser = (el) => String(el.className || "").includes("items-end")
  const assistants = items.filter((el) => !isUser(el))
  const last = assistants[assistants.length - 1]
  if (!last) return { state: "empty", count: items.length, url: location.href }
  // 状态行的标签不稳定：纯文本任务渲染成 <p class="text-xs">，带附件时是普通行。
  // 先按老选择器取，取不到就退回「消息首行且形如状态词」。
  let status = ""
  const statusEl = last.querySelector("p.text-xs")
  if (statusEl) {
    status = String(statusEl.innerText || "").trim()
  } else {
    const first = String(last.innerText || "").split("\\n")[0].trim()
    if (first.length <= 24 && /^(已完成|失败|已停止|已中止|执行中|进行中|思考中)/.test(first)) status = first
  }
  const body = last.querySelector("div.min-w-0.max-w-full")
  return {
    state: "ok",
    count: items.length,
    status,
    text: body ? String(body.innerText || "").trim() : "",
    url: location.href,
  }
})()`

/** 读侧边栏会话列表。 */
const READ_SESSIONS = `(() => {
  const nodes = Array.from(document.querySelectorAll(\'div[class*="group/session"]\'))
  return nodes.map((n) => {
    const a = n.querySelector("a")
    const span = n.querySelector("span.truncate")
    return {
      title: span ? String(span.innerText || "").trim() : "",
      href: a ? String(a.getAttribute("href") || "") : "",
      active: a ? String(a.getAttribute("data-active") || "") === "true" : false,
    }
  }).filter((s) => s.title)
})()`

/** 输入框状态与登录判断。 */
const READ_COMPOSER = `(() => {
  const ta = document.querySelector(\'[data-slot="composer-shell"] textarea\')
  const send = document.querySelector(\'button[aria-label="发送"]\')
  const loginWall = /登录 \\/ 注册|手机号登录/.test(document.body ? document.body.innerText : "")
  return {
    hasComposer: Boolean(ta),
    placeholder: ta ? String(ta.getAttribute("placeholder") || "") : "",
    hasSend: Boolean(send),
    sendDisabled: send ? Boolean(send.disabled) : true,
    loginWall,
    url: location.href,
    title: document.title,
  }
})()`

export class StepBridge {
  constructor(options = {}) {
    this.port = options.port ?? DEFAULT_CDP_PORT
    this.chromeExe = options.chromeExe ?? DEFAULT_CHROME_EXE
    this.profileDir = options.profileDir || defaultProfileDir()
    this.siteUrl = options.siteUrl ?? DEFAULT_SITE_URL
    this.autoLaunch = options.autoLaunch ?? true
    this.newTaskPerCall = options.newTaskPerCall ?? true
    /** true = 用 --app 起成独立应用窗口（像客户端），false = 普通浏览器窗口 */
    this.appMode = options.appMode !== false
    this.session = null
  }

  /** 确保调试端口活着、站点页签在、并且已登录。 */
  async connect({ launchTimeoutMs = 45000 } = {}) {
    if (!(await isCdpAlive(this.port))) {
      if (!this.autoLaunch) {
        throw new Error("Chrome 没有以调试模式运行（127.0.0.1:" + this.port + " 无响应）。\n" +
          "请先运行：\n  \"" + this.chromeExe + "\" --remote-debugging-port=" + this.port + " --user-data-dir=\"" + this.profileDir + "\" " + this.siteUrl)
      }
      launchChrome({ exe: this.chromeExe, port: this.port, profileDir: this.profileDir, siteUrl: this.siteUrl, appMode: this.appMode })
      if (!(await waitForCdp(this.port, launchTimeoutMs))) {
        throw new Error("启动 Chrome 后 " + Math.round(launchTimeoutMs / 1000) + "s 内 CDP 仍不可用（端口 " + this.port + "）。\n" +
          "如果这个 profile 已经有一个普通 Chrome 在跑，先把它完全退出再重试。")
      }
    }
    let target = pickSiteTarget(await listTargets(this.port))
    if (!target) {
      await openTab(this.port, this.siteUrl)
      // 只等 1.5 秒不够：页面还在加载时 /json 里可能还没有这个页签，
      // 冷启动（尤其是 --app 窗口）经常要好几秒。轮询到出现为止。
      for (let i = 0; i < 30 && !target; i++) {
        await sleep(500)
        target = pickSiteTarget(await listTargets(this.port))
      }
    }
    if (!target) throw new Error("连上了 CDP，但没找到 " + SITE_HOST + " 的页面")
    const ws = await openWebSocketSafe(target.webSocketDebuggerUrl)
    this.session = new CdpSession(ws, target)
    await this.session.send("Runtime.enable").catch(() => {})
    await this.session.send("Page.enable").catch(() => {})
    // 新开的页签可能还停在 about:blank，等它真的导航到站点再往下走
    for (let i = 0; i < 30; i++) {
      const url = await this.session.evaluate("location.href").catch(() => "")
      if (/studio\.stepfun\.com/.test(url)) break
      await sleep(500)
    }
    const st = await this.session.evaluate(READ_COMPOSER).catch(() => null)
    if (st && st.loginWall) {
      throw new Error("这个 Chrome profile 还没登录阶跃星辰。请在窗口里登录一次（cookie 会被记住），再重试。")
    }
    return this.session
  }

  close() {
    this.session?.close()
    this.session = null
  }

  /** 诊断：端口、程序、profile、登录态、当前页。 */
  async status() {
    const out = {
      cdpAlive: await isCdpAlive(this.port),
      port: this.port,
      chromeExe: this.chromeExe,
      chromeExeExists: fs.existsSync(this.chromeExe),
      profileDir: this.profileDir,
      chromeRunning: chromeRunning(),
      siteUrl: this.siteUrl,
      pageFound: false,
      loggedIn: false,
      url: "",
      hint: "",
    }
    if (!out.cdpAlive) {
      out.hint = out.chromeExeExists
        ? "Chrome 没有带调试端口运行。第一次调用 stepfun_chat 会自动用 --remote-debugging-port=" + this.port + " 拉起专用 Chrome。"
        : "chromeExe 路径不存在，先改插件设置。"
      return out
    }
    const target = pickSiteTarget(await listTargets(this.port))
    out.pageFound = Boolean(target)
    out.url = target ? String(target.url || "") : ""
    if (!target) {
      out.hint = "端口通，但没有 " + SITE_HOST + " 的页签；调用 stepfun_chat 会自动开一个。"
      return out
    }
    try {
      const ws = await openWebSocketSafe(target.webSocketDebuggerUrl)
      const s = new CdpSession(ws, target)
      await s.send("Runtime.enable").catch(() => {})
      const st = await s.evaluate(READ_COMPOSER)
      out.loggedIn = Boolean(st?.hasComposer) && !st?.loginWall
      out.url = st?.url || out.url
      out.hint = out.loggedIn ? "在线" : "页面在，但没有 composer：可能未登录，或停在登录页。"
      s.close()
    } catch (e) {
      out.hint = "读取页面失败：" + String(e?.message || e)
    }
    return out
  }

  /** 回到一个干净的新任务页；已经在首页就不重复点击（避免整页重载）。 */
  async newTask({ timeoutMs = 15000 } = {}) {
    const now = await this.session.evaluate(READ_COMPOSER)
    if (now?.hasComposer && !/conversation=/.test(now.url || "")) return now
    const clicked = await this.session.evaluate(`(() => {
      const b = document.querySelector(\'[data-action="new-chat"]\')
      if (!b) return false
      b.click()
      return true
    })()`)
    if (!clicked) throw new Error("页面上找不到「新建任务」按钮")
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await sleep(400)
      const st = await this.session.evaluate(READ_COMPOSER)
      if (st?.hasComposer && !/conversation=/.test(st.url)) return st
    }
    return await this.session.evaluate(READ_COMPOSER)
  }

  /** 按标题或 id 打开一个已有会话。 */
  async openSession(nameOrId, { timeoutMs = 20000 } = {}) {
    const key = String(nameOrId || "").trim()
    if (!key) throw new Error("会话名不能为空")
    const hit = await this.session.evaluate(`(() => {
      const key = ${JSON.stringify(key)}
      const nodes = Array.from(document.querySelectorAll(\'div[class*="group/session"]\'))
      for (const n of nodes) {
        const span = n.querySelector("span.truncate")
        const a = n.querySelector("a")
        const title = span ? String(span.innerText || "").trim() : ""
        const href = a ? String(a.getAttribute("href") || "") : ""
        if (title === key || title.includes(key) || (href && href.includes(key))) {
          a.click()
          return { title, href }
        }
      }
      return null
    })()`)
    if (!hit) throw new Error("侧边栏里没有匹配「" + key + "」的会话")
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await sleep(500)
      const st = await this.session.evaluate(READ_COMPOSER)
      if (st?.hasComposer) return { ...hit, url: st.url }
    }
    return hit
  }

  /** 往 composer 里写文本并发送。 */
  async sendPrompt(prompt, { files = [] } = {}) {
    // --app 窗口可能不在前台：CDP 的 Input.insertText 会把输入丢掉。
    // 先把页面提到前台并打开焦点仿真，再让输入框拿焦点。
    await this.session.send("Page.bringToFront").catch(() => {})
    await this.session.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {})
    await sleep(200)
    const focused = await this.session.evaluate(`(() => {
      const ta = document.querySelector(\'[data-slot="composer-shell"] textarea\')
      if (!ta) return false
      ta.focus()
      return document.activeElement === ta
    })()`)
    if (!focused) throw new Error("找不到输入框（composer）。页面可能没加载完，或停在登录页。")

    if (files.length) await this.attachFiles(files)

    await this.session.send("Input.insertText", { text: String(prompt) })
    await sleep(300)

    const clicked = await this.session.evaluate(`(() => {
      const b = document.querySelector(\'button[aria-label="发送"]\')
      if (!b) return "no-button"
      if (b.disabled) return "disabled"
      b.click()
      return "ok"
    })()`)
    if (clicked === "no-button") throw new Error("找不到「发送」按钮")
    if (clicked === "disabled") throw new Error("「发送」按钮是禁用的：输入框里可能没内容（输入法拦截？）")

    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
      await sleep(500)
      const st = await this.session.evaluate(READ_COMPOSER)
      if (/conversation=/.test(st?.url || "")) return parseIds(st.url)
    }
    return parseIds((await this.session.evaluate(READ_COMPOSER))?.url || "")
  }

  /** 把本地文件塞进 composer 的上传控件。 */
  async attachFiles(files) {
    for (const f of files) {
      if (!fs.existsSync(f)) throw new Error("要上传的文件不存在：" + f)
    }
    const node = await this.session.send("Runtime.evaluate", {
      expression: `document.querySelector(\'input[type="file"]\')`,
      returnByValue: false,
    })
    const objectId = node?.result?.objectId
    if (!objectId) throw new Error("页面上找不到文件上传控件")
    await this.session.send("DOM.enable").catch(() => {})
    await this.session.send("DOM.setFileInputFiles", { files, objectId })
    await sleep(1200)
  }

  /** 读最新一条助手消息。 */
  async readLatest() {
    return this.session.evaluate(READ_LATEST)
  }

  /** 等最新一条助手消息完成。 */
  async waitForResult({ timeoutMs = 300000, pollMs = 1500 } = {}) {
    const started = Date.now()
    const deadline = started + timeoutMs
    let lastText = ""
    let errStreak = 0
    let lastErr = ""
    let stableTicks = 0
    while (Date.now() < deadline) {
      await sleep(pollMs)
      let st
      try {
        st = await this.readLatest()
        errStreak = 0
      } catch (e) {
        // 页面脚本本身出错时不要静默空转到超时：连续失败就带着原因报出来。
        errStreak += 1
        lastErr = String(e?.message || e)
        if (errStreak >= 5) throw new Error("读取页面状态连续失败：" + lastErr)
        continue
      }
      const status = String(st?.status || "")
      const text = String(st?.text || "")
      if (/失败|错误|异常|出错|Failed|Error/i.test(status)) {
        const err = new Error("Step 5 报告失败：" + (status || "(无状态文本)"))
        err.answer = text
        throw err
      }
      if (/已完成|Completed/i.test(status)) {
        // 「已完成」可能先于正文渲染出现（带附件的任务就是如此），补读一小段。
        let finalText = text
        let finalSt = st
        const graceDeadline = Date.now() + 8000
        while (!finalText && Date.now() < graceDeadline) {
          await sleep(400)
          const again = await this.readLatest().catch(() => null)
          if (again) finalSt = again
          finalText = String(again?.text || "")
        }
        return { text: finalText, status, ms: Date.now() - started, ids: parseIds(finalSt?.url || "") }
      }
      if (text && text === lastText) {
        stableTicks += 1
        if (stableTicks >= 8 && text.length > 0) {
          return { text, status: status || "(无状态文本，按正文稳定判定完成)", ms: Date.now() - started, ids: parseIds(st?.url || ""), assumed: true }
        }
      } else {
        stableTicks = 0
        lastText = text
      }
    }
    const last = await this.readLatest().catch(() => null)
    return {
      text: String(last?.text || ""),
      status: String(last?.status || ""),
      ms: Date.now() - started,
      ids: parseIds(last?.url || ""),
      truncated: true,
    }
  }

  /** 完整跑一次任务：可选新建 → 输入 → 发送 → 等完成。 */
  async runTask({ prompt, files = [], session: sessionKey, timeoutMs = 300000, wait = true } = {}) {
    const text = String(prompt ?? "").trim()
    if (!text) throw new Error("prompt 不能为空")
    if (sessionKey) await this.openSession(sessionKey)
    else if (this.newTaskPerCall) await this.newTask()
    const ids = await this.sendPrompt(text, { files })
    // 不等结果：把会话 id 交回去，调用方稍后用 readSessionAnswer 取
    if (!wait) {
      return {
        text: "",
        pending: true,
        status: "",
        ms: 0,
        conversationId: ids.conversationId || null,
        workspaceId: ids.workspaceId || null,
        url: "https://" + SITE_HOST + (ids.workspaceId ? "/workspace/" + ids.workspaceId : "") + (ids.conversationId ? "?conversation=" + ids.conversationId : ""),
      }
    }
    const res = await this.waitForResult({ timeoutMs })
    return {
      text: res.text,
      status: res.status,
      ms: res.ms,
      truncated: Boolean(res.truncated),
      assumed: Boolean(res.assumed),
      conversationId: res.ids.conversationId || ids.conversationId || null,
      workspaceId: res.ids.workspaceId || ids.workspaceId || null,
      url: "https://" + SITE_HOST + (res.ids.workspaceId ? "/workspace/" + res.ids.workspaceId : "") + (res.ids.conversationId ? "?conversation=" + res.ids.conversationId : ""),
    }
  }

  /**
   * 打开指定会话，读出它最后一条回答。
   *
   * 配合 runTask 的 wait: false 使用：先放手提交，过一会儿用会话 id 回来取。
   * @param {string} sessionKey 会话 id 或标题
   * @param {{timeoutMs?: number}} [opts] 最多等多久
   */
  async readSessionAnswer(sessionKey, { timeoutMs = 300000 } = {}) {
    if (!sessionKey) throw new Error("读回答需要会话 id（上一次调用返回的 conversation_id）")
    if (!(await this.openSession(sessionKey))) {
      throw new Error(`打不开会话 ${sessionKey}：可能 id 不对，或不在当前账号下`)
    }
    const res = await this.waitForResult({ timeoutMs })
    return {
      text: res.text,
      status: res.status,
      ms: res.ms,
      pending: !res.text,
      conversationId: res.ids?.conversationId || null,
      workspaceId: res.ids?.workspaceId || null,
    }
  }

  /** 列侧边栏会话。 */
  async listSessions() {
    return this.session.evaluate(READ_SESSIONS)
  }
}

/** 连接一个 target 的 WebSocket。 */
async function openWebSocketSafe(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const timer = setTimeout(() => { try { ws.close() } catch {} ; reject(new Error("连接 CDP 页面超时")) }, timeoutMs)
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(ws) })
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("连接 CDP 页面失败")) })
  })
}
