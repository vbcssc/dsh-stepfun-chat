#!/usr/bin/env node
/**
 * 阶跃 Step 5 跑任务 · 命令行入口（也用于自测）
 *
 * 用法一（位置参数）：
 *   node tools/task.mjs "把这段话改成公文风格：..."
 *   node tools/task.mjs "总结这份报告的要点" --file "C:\path\report.pdf"
 *   node tools/task.mjs "继续展开第三点" --session 三字回复收到了
 *
 * 用法二（JSON over stdin，插件用这个，免去命令行转义问题）：
 *   echo '{"prompt":"..."}' | node tools/task.mjs --stdin-json --json
 *
 * 参数：
 *   --prompt <text>   指令（也可作为位置参数）
 *   --file <path>     随任务上传的文件（可重复）
 *   --session <name|id>  在指定会话里继续；不给就新建任务
 *   --cdp <port>      CDP 端口（默认 9333）
 *   --exe <path>      Chrome 主程序路径
 *   --profile <dir>   Chrome profile 目录
 *   --no-new-task     不新建任务（在当前页面上直接发）
 *   --timeout <ms>    等待上限（默认 300000）
 *   --stdin-json      从 stdin 读 JSON 请求
 *   --json            输出 JSON
 */
import { StepBridge, DEFAULT_CDP_PORT } from "../lib/step-client.mjs"

const argv = process.argv.slice(2)
const positional = []
const opts = { files: [], cdp: DEFAULT_CDP_PORT, newTask: true, timeout: 300000, json: false, stdinJson: false }

for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  switch (a) {
    case "--prompt": opts.promptArg = argv[++i]; break
    case "--file": opts.files.push(argv[++i]); break
    case "--session": opts.session = argv[++i]; break
    case "--cdp": opts.cdp = Number(argv[++i]); break
    case "--exe": opts.exe = argv[++i]; break
    case "--profile": opts.profile = argv[++i]; break
    case "--no-new-task": opts.newTask = false; break
    case "--timeout": opts.timeout = Number(argv[++i]); break
    case "--stdin-json": opts.stdinJson = true; break
    case "--json": opts.json = true; break
    case "-h": case "--help":
      console.log('用法: node tools/task.mjs "<指令>" [--session 名称] [--file 文件] [--json]')
      console.log("   或: echo '{\"prompt\":\"...\"}' | node tools/task.mjs --stdin-json --json")
      process.exit(0)
    default:
      if (a.startsWith("--")) throw new Error("未知参数: " + a)
      positional.push(a)
  }
}

let req = {
  prompt: opts.promptArg || positional.join(" "),
  files: opts.files,
  session: opts.session,
  timeoutMs: opts.timeout,
  cdpPort: opts.cdp,
  chromeExe: opts.exe,
  profileDir: opts.profile,
  newTask: opts.newTask,
}

if (opts.stdinJson) {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  const raw = Buffer.concat(chunks).toString("utf8").trim()
  if (raw) {
    const j = JSON.parse(raw)
    req = {
      prompt: j.prompt ?? req.prompt,
      files: j.files ?? j.file ?? req.files,
      session: j.session ?? req.session,
      timeoutMs: j.timeoutMs ?? req.timeoutMs,
      cdpPort: j.cdpPort ?? req.cdpPort,
      chromeExe: j.chromeExe ?? req.chromeExe,
      profileDir: j.profileDir ?? req.profileDir,
      newTask: j.newTask ?? req.newTask,
      // 异步提交与只读取结果要用，不属于上面那批业务字段
      action: j.action,
      wait: j.wait,
    }
  }
}

// read 模式只读已有会话，不需要 prompt
if (req.action !== "read" && (!req.prompt || !String(req.prompt).trim())) {
  const msg = "缺少指令"
  if (opts.json) console.log(JSON.stringify({ ok: false, error: msg }))
  else console.error(msg + '。用法: node tools/task.mjs "<指令>"')
  process.exit(2)
}

const bridge = new StepBridge({
  port: Number(req.cdpPort) || DEFAULT_CDP_PORT,
  chromeExe: req.chromeExe,
  profileDir: req.profileDir,
  appMode: req.appMode !== false,
  newTaskPerCall: req.newTask !== false,
})
const started = Date.now()
try {
  await bridge.connect()
  if (req.action === "read") {
    const key = req.session ? String(req.session) : ""
    if (!key) throw new Error("read 需要 session（上一次调用返回的 conversationId）")
    const t0 = Date.now()
    const r = await bridge.readSessionAnswer(key, { timeoutMs: Number(req.timeoutMs) || 300000 })
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, ms: Date.now() - t0, answer: r.text, status: r.status, conversationId: r.conversationId, pending: Boolean(r.pending) }))
    } else {
      console.log(r.text)
    }
    process.exitCode = 0
  } else {
  const res = await bridge.runTask({
    prompt: String(req.prompt),
    files: Array.isArray(req.files) ? req.files.filter(Boolean) : [],
    session: req.session ? String(req.session) : undefined,
    timeoutMs: Number(req.timeoutMs) || 300000,
    wait: req.wait !== false,
  })
  const ms = Date.now() - started
  if (opts.json) {
    console.log(JSON.stringify({
      ok: true,
      ms,
      answer: res.text,
      status: res.status,
      conversationId: res.conversationId,
      workspaceId: res.workspaceId,
      url: res.url,
      truncated: res.truncated,
      assumed: res.assumed,
      pending: Boolean(res.pending),
    }, null, 2))
  } else {
    console.log(res.text)
    console.error("[状态] " + res.status + "  (" + (ms / 1000).toFixed(1) + "s)")
  }
  process.exitCode = 0
  }
} catch (e) {
  if (opts.json) console.log(JSON.stringify({ ok: false, error: String(e?.message || e), partial: e?.answer || "" }, null, 2))
  else console.error("❌ " + (e?.message || e))
  process.exitCode = 1
} finally {
  bridge.close()
}
