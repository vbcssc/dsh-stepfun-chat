/**
 * StepFun AI Studio CDP 桥 —— 把网页版阶级星辰 studio.stepfun.com 当成一台可编程的任务机。
 *
 * 为什么是「浏览器」而不是「客户端」：桌面版 StepCode 走 Step Plan 套餐配额，普通账号一律
 * 402；网页版有独立的免费额度池，同一个账号在网页上能直接跑。所以封装的对象是那个页面，
 * 而不是那个 exe。
 *
 * 做法与豆包插件同源：不逆向接口、不要 API Key，用 Chrome DevTools Protocol 驱动一个专用
 * 的 Chrome 实例（独立 user-data-dir，不碰用户日常浏览器），在那个页面里
 *   1. 点「新建任务」拿到一个干净的 composer
 *   2. 往 textarea 里输入，点「发送」
 *   3. 轮询最新一条助手消息的完成状态（「已完成：Xs」/「失败」）
 *   4. 取回正文与 conversation id
 *
 * 登录态来自那个 profile：第一次用之前，人要在窗口里登录一次；之后 cookie 复用。
 */
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { spawn, execSync } from "node:child_process"

/** 默认 CDP 端口（与豆包的 9225、千问办公的 9444 错开）。 */
export const DEFAULT_CDP_PORT = 9336
/** 默认 Chrome 主程序。 */
export const DEFAULT_CHROME_EXE = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
/** 站点入口。 */
export const DEFAULT_SITE_URL = "https://studio.stepfun.com/"
/** 站点域名，用来在多个标签页里认出目标页。 */
export const SITE_HOST = "studio.stepfun.com"

/** 专用浏览器 profile：空配置时落到 %LOCALAPPDATA%\\dsh\\chrome-profile。 */
export function defaultProfileDir(env = process.env) {
  const base = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
  return path.join(base, "dsh", "chrome-profile-stepfun")
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 一个极简 CDP 客户端（只依赖 Node 内置全局 WebSocket）。 */
export class CdpSession {
  constructor(ws, target) {
    this.ws = ws
    this.target = target
    this._id = 0
    this._pending = new Map()
    this._closed = false
    ws.addEventListener("message", (ev) => {
      let msg
      try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : "") } catch { return }
      if (msg.id === undefined) return
      const p = this._pending.get(msg.id)
      if (!p) return
      this._pending.delete(msg.id)
      msg.error
        ? p.reject(new Error("CDP " + p.method + ": " + (msg.error.message || JSON.stringify(msg.error))))
        : p.resolve(msg.result)
    })
    ws.addEventListener("close", () => {
      this._closed = true
      for (const [, p] of this._pending) p.reject(new Error("CDP socket closed"))
      this._pending.clear()
    })
    ws.addEventListener("error", () => { /* close 会兜底 */ })
  }

  /** 发一条 CDP 命令，返回 result。 */
  send(method, params = {}, timeoutMs = 20000) {
    if (this._closed) return Promise.reject(new Error("CDP socket closed"))
    const id = ++this._id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(new Error("CDP " + method + " 超时（" + timeoutMs + "ms）"))
      }, timeoutMs)
      this._pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
        method,
      })
      try { this.ws.send(JSON.stringify({ id, method, params })) }
      catch (e) { clearTimeout(timer); this._pending.delete(id); reject(e) }
    })
  }

  /** 在页面里执行一段 JS，返回其值。 */
  async evaluate(expression, timeoutMs = 30000) {
    const r = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    }, timeoutMs)
    if (r.exceptionDetails) {
      const d = r.exceptionDetails
      throw new Error("页面脚本异常: " + (d.exception?.description || d.text || JSON.stringify(d)).slice(0, 500))
    }
    return r.result?.value
  }

  close() {
    try { this.ws.close() } catch { /* ignore */ }
  }
}

/** 打开一个 WebSocket（带超时）。 */
function openWebSocket(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket === "undefined") {
      reject(new Error("当前 Node 没有全局 WebSocket（需要 Node ≥ 22），无法连 CDP"))
      return
    }
    const ws = new WebSocket(url)
    const timer = setTimeout(() => { try { ws.close() } catch {} ; reject(new Error("连接 CDP 超时: " + url)) }, timeoutMs)
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(ws) })
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("连接 CDP 失败: " + url)) })
  })
}

/** 走 HTTP 而不是 fetch：宿主进程可能带代理变量，回环地址不该经过代理。 */
function httpJson(url, { method = "GET", timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, timeout: timeoutMs }, (res) => {
      const chunks = []
      res.on("data", (c) => chunks.push(c))
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8")
        if (res.statusCode >= 400) { reject(new Error("HTTP " + res.statusCode + ": " + text.slice(0, 200))); return }
        try { resolve(JSON.parse(text)) } catch { reject(new Error("返回不是 JSON: " + text.slice(0, 200))) }
      })
    })
    req.on("timeout", () => { req.destroy(new Error("请求超时: " + url)) })
    req.on("error", reject)
    req.end()
  })
}

/** 探测 CDP 是否已就绪。 */
export async function isCdpAlive(port = DEFAULT_CDP_PORT, timeoutMs = 1500) {
  try {
    const v = await httpJson("http://127.0.0.1:" + port + "/json/version", { timeoutMs })
    return Boolean(v && v.Browser)
  } catch { return false }
}

/** 列出所有 CDP target。 */
export async function listTargets(port = DEFAULT_CDP_PORT) {
  return httpJson("http://127.0.0.1:" + port + "/json/list")
}

/** 新开一个标签页（Chrome 111+ 要求 PUT）。 */
export async function openTab(port, url) {
  return httpJson("http://127.0.0.1:" + port + "/json/new?url=" + encodeURIComponent(url), { method: "PUT", timeoutMs: 10000 })
}

/** 本机有没有 Chrome 进程（用来区分「没开」和「开了但没调试端口」）。 */
export function chromeRunning() {
  if (process.platform !== "win32") return false
  try {
    const out = execSync("tasklist /FI \"IMAGENAME eq chrome.exe\" /NH", {
      encoding: "utf8", windowsHide: true, timeout: 10000,
    })
    return /chrome\.exe/i.test(out)
  } catch { return false }
}

/** 用带调试端口的方式拉起专用 Chrome（不接管已有进程）。 */
export function launchChrome({ exe = DEFAULT_CHROME_EXE, port = DEFAULT_CDP_PORT, profileDir = defaultProfileDir(), siteUrl = DEFAULT_SITE_URL, appMode = true } = {}) {
  if (!fs.existsSync(exe)) throw new Error("找不到 Chrome 主程序：" + exe + "\n请在插件设置里配置 chromeExe")
  fs.mkdirSync(profileDir, { recursive: true })
  const args = [
    "--remote-debugging-port=" + port,
    "--user-data-dir=" + profileDir,
    "--no-first-run",
    "--no-default-browser-check",
    "--restore-last-session",
    // 屏幕锁定或窗口被遮挡时 Chrome 会节流/冻结后台渲染：定时器停走、DOM 停止更新。
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    // --app 起成无地址栏、无标签页的独立窗口，看起来就是个阶跃客户端；
    // 关掉它的代价是没法在同一个窗口里开别的网址。
    appMode ? "--app=" + siteUrl : siteUrl,
  ]
  const child = spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: false })
  child.unref()
}

/** 等到 CDP 可用（或超时）。 */
export async function waitForCdp(port = DEFAULT_CDP_PORT, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isCdpAlive(port)) return true
    await sleep(600)
  }
  return false
}

/** 在 target 列表里挑出站点页面。 */
export function pickSiteTarget(targets, host = SITE_HOST) {
  // 必须按主机名比，不能在 URL 里找子串：登录页是
  // account.stepfun.com/login?redirect=https%3A%2F%2Fstudio.stepfun.com%2F...
  // 它的 redirect 参数里就带着目标站点的地址，用 includes 会把它当成主力页签选进来，
  // 然后判定成「未登录」。
  return (targets || []).find((t) => {
    if (t.type !== "page") return false
    try {
      return new URL(String(t.url || "")).hostname === host
    } catch {
      return false
    }
  }) || null
}

/** 从 URL 里取 workspace / conversation id。 */
export function parseIds(url) {
  const s = String(url || "")
  const ws = s.match(/\/workspace\/(\d+)/)
  const cv = s.match(/[?&]conversation=(\d+)/)
  return { workspaceId: ws ? ws[1] : null, conversationId: cv ? cv[1] : null }
}

/** 页面侧选择器集中在这里，页面改版时只改这一处。 */
export const SEL = {
  composerTextarea: `[data-slot="composer-shell"] textarea`,
  sendButton: `button[aria-label="发送"]`,
  newTaskButton: `[data-action="new-chat"]`,
  scrollArea: `div.studio-hover-scroll`,
  headerTitle: `[data-slot="workspace-header"] span.truncate`,
  sessionItem: `div[class*="group/session"]`,
  fileInput: `input[type="file"]`,
}
