/**
 * 扩展范围 + 脱敏 + 噪音过滤单测。
 *
 *   node test/expand-v5.test.mjs
 */
import assert from 'node:assert/strict';
import {
  STATE_VERSION,
  MAX_REASONING,
  MAX_TOOL_RESULTS,
  MAX_FULL_CHARS,
  MAX_RECENT_TOOLS,
  initState,
  applyEvent,
  redactText,
  extractReasoningTexts,
  extractNarrationTexts,
  extractToolResult,
} from '../lib/projection.js';
import { STATE_SCHEMA } from '../lib/projection-registry.js';
import { buildRow, SeenCursor, isActive } from '../lib/collect.js';
import { renderRows } from '../lib/tool.js';

let passed = 0;
let failed = 0;
function test(label, fn) {
  try { fn(); passed += 1; console.log(`  ok   ${label}`); }
  catch (e) { failed += 1; console.log(`  FAIL ${label}: ${e.message}`); }
}

console.log('\n=== 脱敏 redactText ===');
test('password/token/key 等 key=value 被替换', () => {
  assert.ok(!redactText('password=hunter2').includes('hunter2'));
  assert.ok(redactText('password=hunter2').includes('[REDACTED]'));
  assert.ok(!redactText('"api_key": "sk-abcdef1234567890abcdef"').includes('sk-abcdef'));
  assert.ok(!redactText('Authorization: Bearer abcdefghijklmnopqrstuvwxyz').includes('abcdefghijklmnopqrstuvwxyz'));
});
test('常见平台令牌、JWT、PEM 私钥被替换', () => {
  assert.ok(!redactText('ghp_abcdefghijklmnopqrstuvwxyz123456').includes('ghp_'));
  assert.ok(!redactText('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuv').includes('eyJ'));
  const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----';
  assert.ok(!redactText(pem).includes('MIIEvQ'));
});
test('普通文本、文件路径和命令保持原样', () => {
  assert.equal(redactText('查看 git status --short 的输出'), '查看 git status --short 的输出');
  assert.equal(redactText('C:\\Users\\demo\\notes.md'), 'C:\\Users\\demo\\notes.md');
  assert.equal(redactText('task tokenizer review'), 'task tokenizer review');
});
test('非字符串安全返回空串', () => {
  assert.equal(redactText(null), '');
  assert.equal(redactText(123), '');
});

console.log('\n=== extractReasoningTexts / extractNarrationTexts ===');
test('reasoning 单独提取，与 narration 互不混入', () => {
  const msg = { content: [
    { type: 'reasoning', text: '先想一下' },
    { type: 'text', text: '公开旁白' },
    { type: 'tool-call', name: 'pwsh', arguments: '{}' },
  ] };
  assert.deepEqual(extractReasoningTexts(msg), ['先想一下']);
  assert.deepEqual(extractNarrationTexts(msg), ['公开旁白']);
});
test('畸形输入不抛', () => {
  assert.deepEqual(extractReasoningTexts(null), []);
  assert.deepEqual(extractReasoningTexts({ content: [null, 1, { type: 'reasoning' }] }), []);
});

console.log('\n=== extractToolResult 形态 ===');
test('标准 tool/result message content 数组', () => {
  const r = extractToolResult({ message: { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'hello' }] } });
  assert.deepEqual(r, { text: 'hello', isError: false });
});
test('错误结果保留 isError 且纯文本可读', () => {
  const r = extractToolResult({ message: { role: 'tool', content: [{ type: 'text', text: 'boom' }], isError: true } });
  assert.equal(r.isError, true);
  assert.equal(r.text, 'boom');
});
test('兼容 output/result/text 字符串形态与空错误', () => {
  assert.deepEqual(extractToolResult({ output: 'out' }), { text: 'out', isError: false });
  const r = extractToolResult({ error: 'failed', message: { content: [] } });
  assert.equal(r.isError, true);
  assert.equal(extractToolResult({}), undefined);
});

console.log('\n=== applyEvent: reasoning / tool/call / tool/result ===');
test('reasoning 累积、截断、脱敏，受 MAX_REASONING 环形上限', () => {
  let st = initState({}, 0);
  for (let i = 0; i < MAX_REASONING + 5; i++) {
    st = applyEvent(st, { type: 'assistant/message', seq: i * 2, time: i * 1000, data: { message: { content: [{ type: 'reasoning', text: `think ${i} password=secret${i}` }] } } });
  }
  assert.equal(st.reasoning.length, MAX_REASONING);
  assert.equal(st.reasoning[0].text.includes('secret'), false);
  assert.ok(st.reasoning[0].text.includes('[REDACTED]'));
  assert.equal(st.narration.length, 0);
  let long = initState({}, 0);
  long = applyEvent(long, { type: 'assistant/message', seq: 1, time: 1, data: { message: { content: [{ type: 'reasoning', text: 'x'.repeat(MAX_FULL_CHARS + 100) }] } } });
  assert.ok(long.reasoning[0].text.length <= MAX_FULL_CHARS);
  assert.ok(long.reasoning[0].text.endsWith('…'));
});
test('tool/call 保存完整入参（脱敏）与 callId；tool/result 通过 callId 关联名称', () => {
  let st = initState({}, 0);
  st = applyEvent(st, { type: 'tool/call', seq: 5, time: 500, data: { name: 'pwsh', callId: 'call-42', arguments: JSON.stringify({ description: 'run', command: 'curl -H "Authorization: Bearer abcdefghijklmnop123456"' }) } });
  assert.equal(st.recentTools[0].callId, 'call-42');
  assert.equal(st.recentTools[0].summary, 'run');
  assert.ok(!st.recentTools[0].arguments.includes('abcdefghijklmnop123456'));
  st = applyEvent(st, { type: 'tool/result', seq: 6, time: 600, data: { message: { role: 'tool', toolCallId: 'call-42', content: [{ type: 'text', text: 'token=abc999 secret text' }], isError: false } } });
  assert.equal(st.toolResults.length, 1);
  assert.equal(st.toolResults[0].name, 'pwsh');
  assert.equal(st.toolResults[0].callId, 'call-42');
  assert.ok(!st.toolResults[0].text.includes('abc999'));
  assert.ok(st.toolResults[0].text.includes('[REDACTED]'));
});
test('tool/result 环形上限与无关事件返回原引用', () => {
  let st = initState({}, 0);
  for (let i = 0; i < MAX_TOOL_RESULTS + 3; i++) {
    st = applyEvent(st, { type: 'tool/result', seq: i, time: i, data: { message: { role: 'tool', toolCallId: 'c', content: [{ type: 'text', text: `out ${i}` }] } } });
  }
  assert.equal(st.toolResults.length, MAX_TOOL_RESULTS);
  assert.equal(st.toolResults[st.toolResults.length - 1].text, `out ${MAX_TOOL_RESULTS + 2}`);
  assert.equal(applyEvent(st, { type: 'noise/event', seq: 1, time: 1, data: {} }), st);
});
test('STATE_VERSION=5 且 schema 声明新字段', () => {
  assert.equal(STATE_VERSION, 5);
  assert.ok(STATE_SCHEMA.required.includes('reasoning'));
  assert.ok(STATE_SCHEMA.required.includes('toolResults'));
});

console.log('\n=== buildRow detail=full / compact 与 includeSettled ===');
function fakeCtx(progress) {
  return {
    sessions: { get: (id) => ({ id }) },
    sessionProjections: { stateOf: () => progress },
    agents: { get: () => ({ status: 'running' }) },
  };
}
const richProgress = {
  narration: [{ seq: 30, time: 3000, text: '旁白' }],
  steps: 3, lastTool: 'pwsh', lastAt: 95_000, lastSeq: 30, settled: [],
  recentTools: Array.from({ length: MAX_RECENT_TOOLS + 2 }, (_, i) => ({
    seq: i * 2 + 1, time: i, name: 'pwsh', summary: `s${i}`, callId: `c${i}`, arguments: `{"i":${i}}`,
  })),
  reasoning: Array.from({ length: 12 }, (_, i) => ({ seq: i, time: i, text: `思考条目${i}` })),
  toolResults: Array.from({ length: 12 }, (_, i) => ({ seq: i, time: i, callId: `c${i}`, name: 'pwsh', text: `输出${i}`, isError: i === 11 })),
};
const opts = { limit: 6, includeNarration: true, stuckMs: 120_000, now: 100_000, parentId: 'p', cursor: new SeenCursor() };
test('默认 full：含 reasoning / toolResults / 全部 recentTools / 入参；受 limit 限制', () => {
  const row = buildRow(fakeCtx(richProgress), { id: 'c', label: 'L', mode: 'continuable' }, opts);
  assert.equal(row.reasoning.length, 6);
  assert.equal(row.reasoningTotal, 12);
  assert.ok(row.reasoningNote.includes('showing 6 of 12'));
  assert.equal(row.toolResults.length, 6);
  assert.equal(row.toolResults[0].text, '输出6');
  assert.equal(row.toolResultsTotal, 12);
  assert.equal(row.recentTools.length, MAX_RECENT_TOOLS);
  assert.equal(row.recentTools[MAX_RECENT_TOOLS - 1].arguments, `{"i":${MAX_RECENT_TOOLS + 1}}`);
  assert.ok(row.recentToolsNote.includes('showing last'));
});
test('detail=compact：不含 reasoning/toolResults/完整入参，recentTools 仅 5 条', () => {
  const row = buildRow(fakeCtx(richProgress), { id: 'c', label: 'L', mode: 'continuable' }, { ...opts, detail: 'compact' });
  assert.equal(row.reasoning, undefined);
  assert.equal(row.toolResults, undefined);
  assert.equal(row.recentTools.length, 5);
  assert.equal(row.recentTools[0].arguments, undefined);
  assert.equal(row.recentTools[0].callId, undefined);
});
test('渲染文本包含 thinking、args、tool outputs 和 ERROR 标记', () => {
  const row = buildRow(fakeCtx(richProgress), { id: 'c', label: 'L', mode: 'continuable' }, opts);
  const text = renderRows([row])[0].text;
  assert.ok(text.includes('thinking (6 of 12 entries):'), text.slice(0, 500));
  assert.ok(text.includes('思考条目11'));
  assert.ok(text.includes('args: {"i":'));
  assert.ok(text.includes('tool outputs (6 of 12, includes errors):'));
  assert.ok(text.includes('pwsh [ERROR]: 输出11'));
  assert.ok(text.includes('pwsh: 输出6'));
});
test('isActive：投影存在即视为活动；无投影看 agents 状态', () => {
  assert.equal(isActive(fakeCtx(richProgress), 'c', richProgress), true);
  assert.equal(isActive(fakeCtx(undefined), 'c', undefined), true);
  const gone = { agents: { get: () => undefined } };
  assert.equal(isActive(gone, 'c', undefined), false);
});

console.log(`\n${'-'.repeat(50)}`);
console.log(`通过 ${passed}，失败 ${failed}`);
process.exit(failed > 0 ? 1 : 0);
