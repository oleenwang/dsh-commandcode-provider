/**
 * 端到端 LIVE 验证（OpenAI 兼容通道）：驱动**插件自己的** CommandCodeAdapter
 * 走真实的 `/provider/v1/chat/completions`。
 *
 * 为什么另写一个脚本：`verify-messages-live.mjs` 验证的是 Anthropic Messages
 * 通道，而账户套餐可能不含 Claude 模型（网关回 permission_error /
 * MODEL_NOT_IN_PLAN）。本脚本覆盖同一条适配器在 OpenAI 通道上的等价能力：
 * 路由与工具线形状、流装配、工具调用、工具结果回传、图片输入。
 *
 * 只输出判定、事件计数与请求体形状摘要；不打印凭据、不保存会话正文。
 *
 *   VERIFY_MODEL=deepseek/deepseek-v4.1-flash VERIFY_VISION_MODEL=MiniMaxAI/MiniMax-M3 \
 *     node --import tsx scripts/verify-openai-live.mjs
 */
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { CommandCodeAdapter, resolveAuthFileApiKey, DEFAULT_REQUEST_TIMEOUT_MS, DEFAULT_STREAM_IDLE_TIMEOUT_MS } from '../src/adapter.ts'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'

// The credential comes from the official CLI auth file. `COMMANDCODE_API_KEY`
// is an explicit override for CI and other machines without that file; the
// plugin itself never reads it.
const KEY = process.env.COMMANDCODE_API_KEY || resolveAuthFileApiKey()
if (!KEY) throw new Error('No Command Code credential is configured (set COMMANDCODE_API_KEY or write ~/.commandcode/auth.json)')
const MODEL = process.env.VERIFY_MODEL || 'deepseek/deepseek-v4.1-flash'
const VISION_MODEL = process.env.VERIFY_VISION_MODEL || 'MiniMaxAI/MiniMax-M3'
const BASE = process.env.VERIFY_BASE_URL || 'https://api.commandcode.ai'

const cacheDir = mkdtempSync(join(tmpdir(), 'cc-openai-verify-'))
const modelsCachePath = join(cacheDir, 'models.json')
const requests = []

const recordingFetch = async (url, init) => {
  let body
  try { body = JSON.parse(String(init?.body)) } catch { body = undefined }
  requests.push({ url: String(url), body })
  return fetch(url, init)
}

const adapter = new CommandCodeAdapter({
  options: () => ({
    apiBase: BASE,
    workingDir: join(cacheDir, 'work'),
    modelsCachePath,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    streamIdleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  }),
  resolveApiKey: async () => KEY,
  resolveAttachments: () => ({
    readImageRequest: async (ref) => ({ mediaType: ref.mediaType, data: png() }),
  }),
  fetchImpl: recordingFetch,
})

/** A tiny valid 64x64 PNG; the wire shape is what matters, not the picture. */
function png() {
  const size = 64
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
  const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = table[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type, data) => { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); const b = Buffer.concat([Buffer.from(type, 'ascii'), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(b)); return Buffer.concat([l, b, c]) }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2
  const raw = Buffer.alloc(size * (size * 3 + 1))
  for (let y = 0; y < size; y++) { const row = y * (size * 3 + 1); for (let x = 0; x < size; x++) { raw[row + 1 + x * 3] = 30; raw[row + 2 + x * 3] = 80; raw[row + 3 + x * 3] = 150 } }
  return new Uint8Array(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]))
}

const imageRef = () => ({
  attachmentId: AttachmentId(`sha256:${randomUUID()}`),
  mediaType: 'image/png', bytes: png().length, width: 64, height: 64,
})
const mid = () => MessageId(randomUUID())
const user = (text) => ({ id: mid(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

const results = []
async function step(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, passed: true })
    console.log(`  通过  ${name}`)
    if (detail) console.log(`        ${detail}`)
  } catch (error) {
    const message = error instanceof Error ? error.message.split('\n')[0] : String(error)
    results.push({ name, passed: false, detail: message })
    console.log(`  失败  ${name}`)
    console.log(`        ${message}`)
  }
}

const collect = async (stream) => { const out = []; for await (const chunk of stream) out.push(chunk); return out }
const textOf = (chunks) => chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
const blocksOf = (chunks) => chunks.filter((c) => c.type === 'block-end').map((c) => c.block)
const lastFinish = (chunks) => chunks.filter((c) => c.type === 'finish').at(-1)
const usageOf = (chunks) => chunks.filter((c) => c.type === 'usage').at(-1)
const readFileTool = {
  name: 'read_file',
  description: 'Read a file from disk.',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
}

console.log(`\n===== OpenAI 兼容通道端到端 LIVE 验证 · ${MODEL} =====\n`)

await step('1 · 路由与工具线形状：/provider/v1/chat/completions + function 形状', async () => {
  const before = requests.length
  const chunks = await collect(adapter.stream({
    provider: 'commandcode', model: MODEL, maxTokens: 64,
    tools: [readFileTool],
    messages: [user('Reply exactly OK.')],
  }))
  const sent = requests[before]
  assert.ok(sent, '没有发出请求')
  assert.ok(sent.url.includes('/provider/v1/chat/completions'), `打到了 ${sent.url}`)
  const tool = sent.body.tools?.[0]
  assert.ok(tool, '请求里没有 tools')
  assert.equal(tool.type, 'function', `工具线形状不是 function：${JSON.stringify(tool).slice(0, 80)}`)
  assert.equal(tool.function.name, 'read_file')
  assert.equal(tool.function.parameters.type, 'object')
  assert.equal(typeof sent.body.max_tokens, 'number')
  return `端点 ${new URL(sent.url).pathname} · tools[0].type=function · 回答「${textOf(chunks).slice(0, 20)}」`
})

await step('2 · 流装配：usage 与终止事件完整', async () => {
  const chunks = await collect(adapter.stream({ provider: 'commandcode', model: MODEL, maxTokens: 32, messages: [user('Reply exactly OK.')] }))
  const usage = usageOf(chunks)
  const finish = lastFinish(chunks)
  assert.ok(usage, '没有 usage')
  assert.ok((usage.usage.inputTokens ?? 0) > 0, 'inputTokens 为 0')
  assert.ok(finish, '没有 finish')
  assert.equal(finish.reason.kind, 'stop')
  return `in=${usage.usage.inputTokens} out=${usage.usage.outputTokens} finish=${finish.reason.kind} 块数=${blocksOf(chunks).length}`
})

await step('3 · 工具调用：装配出可执行参数', async () => {
  const chunks = await collect(adapter.stream({
    provider: 'commandcode', model: MODEL, maxTokens: 512,
    system: 'You must call read_file. Do not answer in text.',
    tools: [readFileTool],
    messages: [user('Read the file /etc/hosts using the tool.')],
  }))
  const call = blocksOf(chunks).find((b) => b.type === 'tool-call')
  assert.ok(call, `没有装配出 tool-call，实际块：${JSON.stringify(blocksOf(chunks).map((b) => b.type))}`)
  assert.equal(call.name, 'read_file')
  const args = JSON.parse(call.arguments)
  assert.equal(args.path, '/etc/hosts', `参数不对：${call.arguments}`)
  assert.equal(lastFinish(chunks).reason.kind, 'tool-calls')
  return `tool-call id=${call.id} args=${JSON.stringify(args)}`
})

await step('4 · 工具结果回传：第二轮继续生成', async () => {
  const first = await collect(adapter.stream({
    provider: 'commandcode', model: MODEL, maxTokens: 512,
    system: 'You must call read_file. Do not answer in text.',
    tools: [readFileTool],
    messages: [user('Read the file /etc/hosts using the tool.')],
  }))
  const call = blocksOf(first).find((b) => b.type === 'tool-call')
  assert.ok(call, '第一轮没有 tool-call')
  const before = requests.length
  const second = await collect(adapter.stream({
    provider: 'commandcode', model: MODEL, maxTokens: 300,
    system: 'You must call read_file. Do not answer in text.',
    tools: [readFileTool],
    messages: [
      user('Read the file /etc/hosts using the tool.'),
      { id: mid(), role: 'assistant', source: { kind: 'model', provider: 'commandcode', model: MODEL },
        content: blocksOf(first) },
      { id: mid(), role: 'tool', toolCallId: call.id, source: { kind: 'tool', callId: call.id },
        content: [{ type: 'text', text: '127.0.0.1 localhost' }] },
    ],
  }))
  const messages = requests[before].body.messages ?? []
  const toolMessage = messages.find((m) => m.role === 'tool')
  assert.ok(toolMessage, `请求里没有 role=tool 消息：${JSON.stringify(messages.map((m) => m.role))}`)
  assert.ok(textOf(second).length > 0, '第二轮没有文本输出')
  return `role=tool 消息已回传 · 第二轮回答「${textOf(second).slice(0, 60)}」`
})

await step('5 · 图片输入：image_url data URL 形状', async () => {
  const before = requests.length
  const chunks = await collect(adapter.stream({
    provider: 'commandcode', model: VISION_MODEL, maxTokens: 32,
    messages: [{ id: mid(), role: 'user', content: [
      { type: 'image', attachment: imageRef() },
      { type: 'text', text: 'What single color fills this image? Reply with one English word.' },
    ], source: { kind: 'user' } }],
  }))
  const messages = requests[before].body.messages ?? []
  const image = messages.flatMap((m) => Array.isArray(m.content) ? m.content : []).find((b) => b.type === 'image_url')
  assert.ok(image, `请求里没有 image_url 块：${JSON.stringify(messages).slice(0, 200)}`)
  assert.ok(image.image_url.url.startsWith('data:image/png;base64,'), `data URL 形状不对：${image.image_url.url.slice(0, 40)}`)
  assert.ok(image.image_url.url.length > 100, 'base64 数据过短')
  return `model=${VISION_MODEL} · data URL ${image.image_url.url.length} 字符 · 回答「${textOf(chunks).slice(0, 30)}」`
})

await step('6 · 工具结果图片：拆到紧随其后的 user 消息', async () => {
  const callId = ToolCallId('call_verify_img')
  const before = requests.length
  await collect(adapter.stream({
    provider: 'commandcode', model: VISION_MODEL, maxTokens: 300,
    system: 'You have a screenshot tool. Always call it, then describe what you see.',
    tools: [{ name: 'screenshot', description: 'Take a screenshot of a page.', parameters: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] } }],
    messages: [
      user('Take a screenshot of the dashboard, then describe it.'),
      { id: mid(), role: 'assistant', source: { kind: 'model', provider: 'commandcode', model: VISION_MODEL },
        content: [{ type: 'tool-call', id: callId, name: 'screenshot', arguments: JSON.stringify({ target: 'dashboard' }) }] },
      { id: mid(), role: 'tool', toolCallId: callId, source: { kind: 'tool', callId: callId }, content: [
        { type: 'image', attachment: imageRef() },
        { type: 'text', text: 'Screenshot attached.' },
      ] },
    ],
  }))
  const messages = requests[before].body.messages ?? []
  const toolIndex = messages.findIndex((m) => m.role === 'tool')
  assert.ok(toolIndex >= 0, '请求里没有 role=tool 消息')
  const toolContent = Array.isArray(messages[toolIndex].content) ? messages[toolIndex].content : []
  // Chat Completions 禁止 role=tool 携带非文本内容（issue #30）：工具结果的图片
  // 必须由紧随其后的 user 消息承载。
  assert.ok(!toolContent.some((b) => b.type === 'image_url'),
    `role=tool 不应携带图片：${JSON.stringify(toolContent.map((b) => b.type))}`)
  const after = messages.slice(toolIndex + 1)
  const withImage = after.find((m) => (Array.isArray(m.content) ? m.content : []).some((b) => b.type === 'image_url'))
  assert.ok(withImage, `tool 消息之后的 user 消息里没有图片：${JSON.stringify(after.map((m) => m.role))}`)
  const imageBlock = withImage.content.find((b) => b.type === 'image_url')
  assert.ok(String(imageBlock.image_url?.url ?? '').startsWith('data:image/'), '图片不是 data URL')
  return `工具结果图片拆到 user 消息 · 消息角色 ${JSON.stringify(messages.map((m) => m.role))}`
})

rmSync(cacheDir, { recursive: true, force: true })

const failed = results.filter((r) => !r.passed)
console.log(`\n===== ${results.length - failed.length} / ${results.length} 通过 =====`)
if (failed.length > 0) {
  console.log('失败项：')
  for (const f of failed) console.log(`  · ${f.name} — ${f.detail}`)
  process.exitCode = 1
}
