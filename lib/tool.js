/**
 * 工具注册：what_subagents_are_doing
 *
 * 刻意不与上游 list_agents 同名。原因两条：
 * 1. dsh-tools 里同名注册直接抛 "tool ... is already registered"；
 * 2. 走 per-agent scope 遮蔽会让模型同时拿到两套语义冲突的工具
 *    （上游 #7642 已实证：调用报 active teammate not found）。
 *
 * 本文件不 import 任何 @deepseek-ai/* 包。
 * 原因：插件从工作区（profile 外）加载时，裸包名解析不到 asar 内的
 * dsh/node_modules——实测 ERR_MODULE_NOT_FOUND: @deepseek-ai/dsh-tools。
 * ctx.tools.register 接受普通对象，defineTool 只是它的便捷包装，
 * 所以这里直接构造标准 JSON Schema，绕开那个依赖。
 */

import {
  DEFAULT_STUCK_MS,
  clampLimit,
  MAX_LIMIT,
  DEFAULT_LIMIT,
} from './paginate.js';
import { listChildrenSafely, listDescendantsSafely, buildRow, settledIndex, SeenCursor, isActive } from './collect.js';
import { readProgress } from './projection-registry.js';
import { MAX_RECENT_TOOLS } from './projection.js';

export const TOOL_NAME = 'what_subagents_are_doing';

/**
 * 行 schema。
 *
 * 刻意保持精简：DSH 只断言 output.schema 的结构合法性（register 里
 * assertSupportedJsonSchema），而模型实际读到的是 render 之后的纯文本，
 * 不是这份 JSON。字段语义都写进工具 description，不在这里重复。
 *
 * 少写一层 additionalProperties: false 就能省几十个 token，而静态成本
 * 是每轮都付的。
 */
const ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    label: { type: 'string' },
    mode: { type: 'string' },
    state: { type: 'string' },
    idleSeconds: { type: 'number' },
    steps: { type: 'number' },
    lastTool: { type: 'string' },
    recentTools: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seq: { type: 'number' },
          name: { type: 'string' },
          summary: { type: 'string' },
          callId: { type: 'string' },
          arguments: { type: 'string' },
        },
        required: ['seq', 'name', 'summary'],
      },
    },
    recentToolsNote: { type: 'string' },
    reasoning: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seq: { type: 'number' },
          text: { type: 'string' },
        },
        required: ['seq', 'text'],
      },
    },
    reasoningTotal: { type: 'number' },
    reasoningNote: { type: 'string' },
    toolResults: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seq: { type: 'number' },
          callId: { type: 'string' },
          name: { type: 'string' },
          text: { type: 'string' },
          isError: { type: 'boolean' },
        },
        required: ['seq', 'callId', 'name', 'text', 'isError'],
      },
    },
    toolResultsTotal: { type: 'number' },
    toolResultsNote: { type: 'string' },
    narration: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seq: { type: 'number' },
          text: { type: 'string' },
        },
        required: ['seq', 'text'],
      },
    },
    narrationTotal: { type: 'number' },
    narrationOmitted: { type: 'number' },
    narrationSinceLastLook: { type: 'number' },
    stepsSinceLastLook: { type: 'number' },
    silentSteps: { type: 'number' },
    oldestSeq: { type: 'number' },
    note: { type: 'string' },
    settled: { type: 'string' },
    settledSecondsAgo: { type: 'number' },
    parent: { type: 'string' },
    depth: { type: 'number' },
  },
  required: ['id', 'label', 'mode', 'state'],
};

/** 参数 schema。 */
const PARAMETERS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    scope: {
      type: 'string',
      enum: ['children', 'descendants'],
      description:
        'children (default) = direct children. descendants = the whole tree, '
        + 'each row carrying parent and depth.',
    },
    limit: {
      type: 'number',
      description:
        `Narration entries per subagent, 1-${MAX_LIMIT}. Default ${DEFAULT_LIMIT}.`,
    },
    before: {
      type: 'number',
      description:
        'Page back: return only entries with seq STRICTLY LESS THAN this value. '
        + 'Pass the oldestSeq reported in a previous call. Passing 1 returns nothing, '
        + 'because seq starts at 0 and older entries have smaller seq.',
    },
    includeNarration: {
      type: 'boolean',
      description:
        'Include narration text. Default true; false gives a compact status-only listing.',
    },
    detail: {
      type: 'string',
      enum: ['compact', 'full'],
      description:
        'compact = status + last few tool summaries + narration (small). full (default) = also includes '
        + 'reasoning (thinking), full tool arguments, tool outputs and errors; all redacted and truncated.',
    },
    includeSettled: {
      type: 'boolean',
      description:
        'Include settled (already finished, unloaded) children in the result. Default false so stale children '
        + 'from earlier tasks do not add noise; set true to review finished children.',
    },
  },
};

/**
 * 工具描述。
 *
 * 三条措辞是硬要求：
 * - 第一行写死工具名。包名是 what-sub-agents-doing-now、工具名不带 _now，
 *   实测模型会把两者拼成 what_subagents_are_doing_now 然后找不到工具。
 * - 紧接着写清"什么时候该用"。只说"这是什么"模型不会主动想起它：
 *   派完子代理就去干别的，直到结算通知才回头，中途没有理由来查。
 * - state 是启发式，必须讲死，否则模型会把正常等待误判成故障
 * - 结尾必须给"一次检查是正常的"留口子。原先是无条件的
 *   "Do not poll in a loop"，容易被读成"别查，等通知"，
 *   而通知只在结算时来——正好堵死了中途查进度的动机。
 *
 * 其余字段语义尽量压短：静态成本每轮都付。
 * @returns {string}
 */
function describeTool() {
  return [
    'what_subagents_are_doing — show what each subagent is doing now.',
    '',
    'Use this when you want to know how far a running subagent has gotten, or',
    'when one has been quiet longer than its task should take and you cannot',
    'tell whether it finished, failed, or is stuck.',
    '',
    'By default only active children are listed; pass includeSettled=true to see',
    'finished ones (with their preserved closing message).',
    '',
    'state: running = working; idle = not working now; possibly-stuck = idle a',
    'while (heuristic, NOT proof of failure); external = off-machine, no progress.',
    '',
    'detail="full" (default) returns, per child: reasoning (the child\'s thinking',
    'chain), recentTools (with full redacted arguments), toolResults (redacted',
    'output or error text), narration (text the child wrote) and closing message.',
    'detail="compact" returns only status, last few tool summaries and narration.',
    'All content is redacted for passwords/tokens/keys and truncated.',
    '',
    'recentTools lists tool calls with brief argument summaries, so you can see',
    'progress even when a child works quietly without narration.',
    '',
    'narration is the last few notes the child wrote; narrationTotal counts all',
    'of them and narrationOmitted counts what is not shown. Pass before (a',
    'previous oldestSeq) to page back. narrationSinceLastLook appears once you',
    'have looked before.',
    '',
    'One check when you are curious or suspicious is exactly what this is for.',
    'Do not poll in a loop: settlement already notifies you.',
  ].join('\n');
}

/**
 * 把行渲染成模型可读文本。
 * @param {Array} rows
 * @returns {Array<{type: 'text', text: string}>}
 */
export function renderRows(rows) {
  if (rows.length === 0) return [{ type: 'text', text: '(no subagents)' }];

  const lines = [];
  for (const row of rows) {
    const head = [`${row.id} [${row.state}]`];
    if (row.parent !== undefined) head.push(`parent=${row.parent}`);
    if (row.depth !== undefined) head.push(`depth=${row.depth}`);
    lines.push(`${head.join(' ')} — ${row.label}`);

    const detail = [];
    if (row.steps !== undefined) detail.push(`${row.steps} steps`);
    if (row.lastTool !== undefined) detail.push(`last tool: ${row.lastTool}`);
    if (typeof row.idleSeconds === 'number') detail.push(`idle ${row.idleSeconds}s`);
    if (detail.length > 0) lines.push(`    ${detail.join(', ')}`);

    if (row.note !== undefined) lines.push(`    note: ${row.note}`);

    // 思考链：只有明细模式会带此字段。
    if (Array.isArray(row.reasoning) && row.reasoning.length > 0) {
      lines.push(`    thinking (${row.reasoning.length}${row.reasoningTotal !== undefined ? ` of ${row.reasoningTotal}` : ''} entries):`);
      for (const item of row.reasoning) {
        lines.push(`      #${item.seq} ${String(item.text).replace(/\n/g, ' ')}`);
      }
      if (row.reasoningNote !== undefined) lines.push(`      (${row.reasoningNote})`);
    }

    // 闷头干活不说话：走了不少步，一条旁白都没写。
    // 这不是故障，但它让父代理完全不知道它在干什么，必须说出来。
    if (typeof row.silentSteps === 'number') {
      lines.push(
        `    quiet: ${row.silentSteps} more steps since you last looked, `
        + 'but no new progress notes — it is working without reporting',
      );
    }

    // 最近工具调用轨迹：即使闷头干活也能看清具体在做什么。
    if (Array.isArray(row.recentTools) && row.recentTools.length > 0) {
      lines.push('    recent tools:');
      for (const tool of row.recentTools) {
        const label = tool.summary ? `${tool.name}: ${tool.summary}` : tool.name;
        lines.push(`      #${tool.seq} ${label}`);
        if (typeof tool.arguments === 'string' && tool.arguments.length > 0) {
          lines.push(`          args: ${tool.arguments.replace(/\n/g, ' ')}`);
        }
      }
      if (row.recentToolsNote !== undefined) lines.push(`      (${row.recentToolsNote})`);
    }

    // 工具输出与错误：只有明细模式会带此字段。
    if (Array.isArray(row.toolResults) && row.toolResults.length > 0) {
      lines.push(`    tool outputs (${row.toolResults.length}${row.toolResultsTotal !== undefined ? ` of ${row.toolResultsTotal}` : ''}${row.toolResults.some((x) => x.isError) ? ', includes errors' : ''}):`);
      for (const item of row.toolResults) {
        const err = item.isError ? ' [ERROR]' : '';
        lines.push(`      #${item.seq} ${item.name}${err}: ${String(item.text).replace(/\n/g, ' ')}`);
      }
      if (row.toolResultsNote !== undefined) lines.push(`      (${row.toolResultsNote})`);
    }

    // 已结束子代理：显示它最后说的话
    if (row.settled !== undefined) {
      const ago = typeof row.settledSecondsAgo === 'number'
        ? `, ${row.settledSecondsAgo}s ago`
        : '';
      lines.push(`    closing message${ago}:`);
      lines.push(`      ${row.settled}`);
    }

    if (Array.isArray(row.narration) && row.narration.length > 0) {
      // 只有真的新增了才报增量。写 (+0 ...) 是噪音——沉默的情况
      // 已经由上面那行 quiet 说明，不需要再说一遍。
      if (row.narrationSinceLastLook > 0) {
        lines.push(`    (+${row.narrationSinceLastLook} since you last looked)`);
      }
      for (const item of row.narration) {
        lines.push(`    • ${item.text}`);
      }
      if (row.narrationOmitted > 0) {
        lines.push(
          `    (showing ${row.narration.length} of ${row.narrationTotal}; `
          + `${row.narrationOmitted} older omitted — pass before=${row.oldestSeq} to see them)`,
        );
      }
    }
  }
  return [{ type: 'text', text: lines.join('\n') }];
}

/**
 * 注册工具。
 * @param {any} ctx
 * @param {object} config - { stuckMs }
 */
export function registerTool(ctx, config) {
  const cursor = new SeenCursor();

  const definition = {
    name: TOOL_NAME,
    description: describeTool(),
    parameters: PARAMETERS_SCHEMA,
    output: {
      schema: { type: 'array', items: ROW_SCHEMA },
      render: (_args, rows) => renderRows(rows),
    },
    async execute(args, exec) {
      const parent = exec?.agent;
      if (parent === undefined) {
        throw new Error(`${TOOL_NAME} requires a calling agent (exec.agent was undefined)`);
      }

      const scope = args?.scope === 'descendants' ? 'descendants' : 'children';
      const limit = clampLimit(args?.limit);
      const includeNarration = args?.includeNarration !== false;
      const detail = args?.detail === 'compact' ? 'compact' : 'full';
      const includeSettled = args?.includeSettled === true;
      const before = typeof args?.before === 'number' && Number.isFinite(args.before)
        ? args.before
        : undefined;
      const now = Date.now();

      const listed = scope === 'descendants'
        ? await listDescendantsSafely(ctx, parent.id, exec.signal)
        : await listChildrenSafely(ctx, parent.id, exec.signal);

      if (!listed.ok) {
        // 显式失败，不返回空数组：空数组会让模型以为"没有子代理"。
        throw new Error(
          `${TOOL_NAME} could not read the subagent catalog (${listed.reason}): ${listed.detail}`,
        );
      }

      // 子代理结束后子会话卸载，收尾语只留在父会话的结算事件里。
      const settled = settledIndex(ctx, parent.id);

      const rows = [];
      for (const entry of listed.entries) {
        // listDescendants 会把坏掉的分支标成 diagnostic，带 id 但没有 mode。
        // 这类行没有任何目录语义，进 buildRow 只会变成读不到进度的空记录。
        if (entry.kind === 'diagnostic') continue;
        const childId = entry.id ?? entry.childId;
        if (typeof childId !== 'string' || childId.length === 0) continue;
        // 一次性子代理无法继续，模型也用不到它的进度。
        if (entry.mode !== undefined && entry.mode !== 'continuable' && entry.mode !== 'external') {
          continue;
        }
        // 噪音治理：默认只列活动中的子代理。已结算且会话已卸载的、或长时间
        // 没有活动的历史子代理默认隐藏；显式 includeSettled:true 才展示。
        if (!includeSettled && entry.mode !== 'external') {
          const progress = readProgress(ctx, childId);
          const active = isActive(ctx, childId, progress);
          if (!active) continue;
        }
        rows.push(buildRow(ctx, entry, {
          limit,
          before,
          includeNarration,
          stuckMs: config?.stuckMs ?? DEFAULT_STUCK_MS,
          now,
          parentId: parent.id,
          cursor,
          settled,
          detail,
        }));
      }
      return rows;
    },
  };

  ctx.tools.register(definition);
}
