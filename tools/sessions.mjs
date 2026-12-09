#!/usr/bin/env node
/**
 * 列出阶跃 AI Studio 侧边栏里的会话（也用于自测）。
 *
 *   node tools/sessions.mjs
 *   node tools/sessions.mjs --json
 *   echo '{}' | node tools/sessions.mjs --stdin-json --json
 */
import { StepBridge, DEFAULT_CDP_PORT } from "../lib/step-client.mjs"

const argv = process.argv.slice(2)
const opts = { json: false, stdinJson: false, cdp: DEFAULT_CDP_PORT }
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === "--json") opts.json = true
  else if (a === "--stdin-json") opts.stdinJson = true
  else if (a === "--cdp") opts.cdp = Number(argv[++i])
  else if (a === "--exe") opts.exe = argv[++i]
  else if (a === "--profile") opts.profile = argv[++i]
  else if (a === "-h" || a === "--help") { console.log("用法: node tools/sessions.mjs [--json]"); process.exit(0) }
}

let req = { cdpPort: opts.cdp, chromeExe: opts.exe, profileDir: opts.profile }
if (opts.stdinJson) {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  const raw = Buffer.concat(chunks).toString("utf8").trim()
  if (raw) {
    const j = JSON.parse(raw)
    req = { cdpPort: j.cdpPort ?? req.cdpPort, chromeExe: j.chromeExe ?? req.chromeExe, profileDir: j.profileDir ?? req.profileDir }
  }
}

const bridge = new StepBridge({
  port: Number(req.cdpPort) || DEFAULT_CDP_PORT,
  chromeExe: req.chromeExe,
  profileDir: req.profileDir,
  appMode: req.appMode !== false,
})
try {
  await bridge.connect()
  const sessions = await bridge.listSessions()
  if (opts.json) console.log(JSON.stringify({ ok: true, count: sessions.length, sessions }, null, 2))
  else {
    console.log("会话（" + sessions.length + " 个）：")
    for (const s of sessions) console.log((s.active ? "* " : "  ") + s.title + "  " + s.href)
  }
  process.exitCode = 0
} catch (e) {
  if (opts.json) console.log(JSON.stringify({ ok: false, error: String(e?.message || e) }, null, 2))
  else console.error("❌ " + (e?.message || e))
  process.exitCode = 1
} finally {
  bridge.close()
}
