/**
 * 插件的装配级测试：不连浏览器、不跑模型，只验 apply() 能不能把三个工具注册进去，
 * 以及配置合并与参数 schema 是否符合预期。页面行为由 tools/task.mjs 的实测覆盖。
 */
import test from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { apply, resolveConfig, name, inject } from "../lib/index.js"

const HERE = path.dirname(fileURLToPath(import.meta.url))

function collect(rawConfig) {
  const tools = []
  const ctx = {
    tools: { register: (t) => { tools.push(t); return () => {} } },
    workingDirectory: { ensure: async () => HERE },
  }
  apply(ctx, rawConfig)
  return tools
}

test("导出名与注入项符合 DSH 约定", () => {
  assert.equal(name, "dsh-stepfun-chat")
  assert.deepEqual(inject, ["tools", "workingDirectory"])
})

test("注册三个工具，名字与预期一致", () => {
  const tools = collect({ enabled: true })
  assert.deepEqual(tools.map((t) => t.name).sort(), ["stepfun_chat", "stepfun_sessions", "stepfun_status"])
})

test("每个工具都有描述、参数 schema 与输出 schema", () => {
  for (const t of collect({ enabled: true })) {
    assert.ok(t.description && t.description.length > 30, t.name + " 描述太短")
    assert.equal(t.parameters.type, "object", t.name + " 参数必须是 object")
    assert.ok(t.output && t.output.schema, t.name + " 缺少输出 schema")
    assert.equal(typeof t.execute, "function", t.name + " 缺少 execute")
  }
})

test("stepfun_chat 不接受未知参数，支持异步提交与只读取结果", () => {
  const t = collect({ enabled: true }).find((x) => x.name === "stepfun_chat")
  // prompt 不再是硬必需：read: true 只读会话、不提交任何东西
  assert.deepEqual(t.parameters.required ?? [], [])
  assert.equal(t.parameters.additionalProperties, false)
  assert.equal(t.parameters.properties.timeout_ms.type, "number")
  assert.equal(t.parameters.properties.wait.type, "boolean")
  assert.equal(t.parameters.properties.read.type, "boolean")
})

test("enabled: false 时不注册任何工具", () => {
  assert.deepEqual(collect({ enabled: false }), [])
})

test("配置合并：缺省值、数字兜底、空串回落到默认目录", () => {
  const c = resolveConfig({ cdpPort: "9334", timeoutMs: 0, profileDir: "  " })
  assert.equal(c.cdpPort, 9334)
  assert.equal(c.timeoutMs, 300000)
  assert.ok(c.profileDir.includes("chrome-profile"))
  assert.equal(c.enabled, true)
})

test("stepfun_chat 拒绝相对路径与不存在的文件", async () => {
  const t = collect({ enabled: true }).find((x) => x.name === "stepfun_chat")
  await assert.rejects(() => t.execute({ prompt: "hi", files: ["relative.txt"] }, { signal: undefined }), /绝对路径/)
  await assert.rejects(() => t.execute({ prompt: "hi", files: ["C:/definitely/not/here.pdf"] }, { signal: undefined }), /不存在/)
})

test("stepfun_chat 拒绝空 prompt", async () => {
  const t = collect({ enabled: true }).find((x) => x.name === "stepfun_chat")
  await assert.rejects(() => t.execute({ prompt: "   " }, { signal: undefined }), /不能为空/)
})
