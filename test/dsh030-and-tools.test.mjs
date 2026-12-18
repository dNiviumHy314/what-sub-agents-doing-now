/**
 * DSH 0.3.0+ 投影句柄适配 + recentTools 工具轨迹单测。
 *
 *   node test/dsh030-and-tools.test.mjs
 */

import assert from 'node:assert/strict';
import {
  STATE_VERSION,
  MAX_RECENT_TOOLS,
  MAX_TOOL_SUMMARY_CHARS,
  initState,
  summarizeToolArgs,
  applyEvent,
} from '../lib/projection.js';
import { registerProjection, readProgress, STATE_SCHEMA } from '../lib/projection-registry.js';
import { buildRow, SeenCursor, RECENT_TOOLS_DISPLAY } from '../lib/collect.js';
import { renderRows } from '../lib/tool.js';

let passed = 0;
let failed = 0;

async function test(label, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok   ${label}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${label}`);
    console.log(`       ${error.message}`);
  }
}

console.log('\n=== STATE_VERSION & STATE_SCHEMA ===');
await test('STATE_VERSION 已升级到 5', () => {
  assert.equal(STATE_VERSION, 5);
  assert.ok(STATE_SCHEMA.required.includes('recentTools'));
  assert.ok(STATE_SCHEMA.required.includes('reasoning'));
  assert.ok(STATE_SCHEMA.required.includes('toolResults'));
});

console.log('\n=== summarizeToolArgs ===');
await test('优先取 description', () => {
  const s = summarizeToolArgs(JSON.stringify({
    command: 'npm test',
    description: 'Run unit test suite',
  }));
  assert.equal(s, 'Run unit test suite');
});
await test('grep 同时有 pattern 和 path 时合并展示', () => {
  const s = summarizeToolArgs(JSON.stringify({
    pattern: 'sessionProjections',
    path: 'lib/projection-registry.js',
  }));
  assert.equal(s, 'sessionProjections in lib/projection-registry.js');
});
await test('支持对象入参和 file_path / command', () => {
  assert.equal(summarizeToolArgs({ file_path: 'src/app.ts' }), 'src/app.ts');
  assert.equal(summarizeToolArgs({ command: 'git status\n  --short' }), 'git status --short');
});
await test('超长摘要截断且畸形 JSON 不抛错', () => {
  const s = summarizeToolArgs({ description: 'x'.repeat(MAX_TOOL_SUMMARY_CHARS + 50) });
  assert.ok(s.length <= MAX_TOOL_SUMMARY_CHARS);
  assert.ok(s.endsWith('…'));
  assert.equal(summarizeToolArgs('{bad json'), '');
  assert.equal(summarizeToolArgs(null), '');
});

console.log('\n=== applyEvent recentTools ===');
await test('tool/call 记录 recentTools 并保持环形上限', () => {
  let st = initState({}, 0);
  for (let i = 1; i <= MAX_RECENT_TOOLS + 5; i++) {
    st = applyEvent(st, {
      type: 'tool/call',
      seq: i * 2,
      time: i * 1000,
      data: { name: 'read', arguments: JSON.stringify({ file_path: `file_${i}.js` }) },
    });
  }
  assert.equal(st.steps, MAX_RECENT_TOOLS + 5);
  assert.equal(st.recentTools.length, MAX_RECENT_TOOLS);
  assert.equal(st.recentTools[0].summary, 'file_6.js');
  assert.equal(st.recentTools[st.recentTools.length - 1].summary, `file_${MAX_RECENT_TOOLS + 5}.js`);
});

console.log('\n=== DSH 0.3.0+ Promise<ProjectionHandle> 适配 ===');
await test('异步 resolve 后走 handle.stateOf，不再触发废弃的 service.stateOf', async () => {
  let deprecatedCalls = 0;
  let handleCalls = 0;
  const fakeState = { ...initState({}, 0), steps: 12, lastTool: 'pwsh' };
  const fakeSession = { id: 'child-1' };
  let disposeCb;

  const ctx = {
    logger: { warn: () => {} },
    on: (ev, cb) => { if (ev === 'dispose') disposeCb = cb; },
    sessions: { get: (id) => (id === 'child-1' ? fakeSession : undefined) },
    sessionProjections: {
      register: () => {
        const dispose = () => Promise.resolve();
        const ready = Promise.resolve({
          dispose,
          stateOf: (session) => {
            handleCalls += 1;
            return session === fakeSession ? fakeState : undefined;
          },
        });
        return Object.assign(dispose, {
          then: (a, b) => ready.then(a, b),
          catch: (b) => ready.catch(b),
          finally: (f) => ready.finally(f),
        });
      },
      stateOf: () => {
        deprecatedCalls += 1;
        return fakeState;
      },
    },
  };

  const reg = registerProjection(ctx);
  assert.equal(typeof reg, 'function');
  await reg; // 等待 handle resolve

  const got = readProgress(ctx, 'child-1');
  assert.equal(got, fakeState);
  assert.equal(handleCalls, 1);
  assert.equal(deprecatedCalls, 0);

  // dispose 后清理句柄槽位
  disposeCb();
  assert.equal(readProgress(ctx, 'child-1'), fakeState);
  assert.equal(deprecatedCalls, 1);
});

console.log('\n=== buildRow & renderRows（无旁白子代理也能看到轨迹与沉默告警）===');
await test('无旁白但走满 6 步时触发 silentSteps 并输出 recentTools', () => {
  const cursor = new SeenCursor();
  let steps = 2;
  let recentTools = [
    { seq: 1, time: 1000, name: 'read', summary: 'package.json' },
    { seq: 2, time: 2000, name: 'pwsh', summary: 'Run build' },
  ];
  const ctx = {
    sessions: { get: (id) => ({ id }) },
    sessionProjections: {
      stateOf: () => ({
        narration: [],
        steps,
        lastTool: 'pwsh',
        lastAt: 95_000,
        lastSeq: 8,
        settled: [],
        recentTools,
      }),
    },
    agents: { get: () => ({ status: 'running' }) },
  };
  const opts = {
    limit: 6,
    before: undefined,
    includeNarration: true,
    stuckMs: 120_000,
    now: 100_000,
    parentId: 'parent-1',
    cursor,
  };

  // 第一次查看：记下基线 steps=2
  const first = buildRow(ctx, { id: 'child-q', label: 'quiet worker', mode: 'continuable' }, opts);
  assert.equal(first.silentSteps, undefined);
  assert.equal(first.recentTools.length, 2);

  // 第二次查看：又走了 6 步，依旧 0 旁白
  steps = 8;
  recentTools = Array.from({ length: 8 }, (_, i) => ({
    seq: i + 1,
    time: (i + 1) * 1000,
    name: 'pwsh',
    summary: `cmd ${i + 1}`,
  }));
  const second = buildRow(ctx, { id: 'child-q', label: 'quiet worker', mode: 'continuable' }, opts);
  assert.equal(second.stepsSinceLastLook, 6);
  assert.equal(second.silentSteps, 6);
  assert.equal(second.recentTools.length, 8);
  assert.equal(second.recentTools[0].seq, 1);
  assert.equal(second.recentTools[7].seq, 8);
  const compact = buildRow(ctx, { id: 'child-q', label: 'quiet worker', mode: 'continuable' }, { ...opts, detail: 'compact', cursor: new SeenCursor() });
  assert.equal(compact.recentTools.length, RECENT_TOOLS_DISPLAY);
  assert.equal(compact.recentTools[0].seq, 4);
  assert.equal(compact.reasoning, undefined);
  assert.equal(compact.toolResults, undefined);

  const rendered = renderRows([second])[0].text;
  assert.ok(rendered.includes('recent tools:'));
  assert.ok(rendered.includes('#8 pwsh: cmd 8'));
  assert.ok(rendered.includes('quiet: 6 more steps'));
});

console.log(`\n${'-'.repeat(50)}`);
console.log(`通过 ${passed}，失败 ${failed}`);
process.exit(failed > 0 ? 1 : 0);
