/**
 * 投影注册与读取。
 *
 * 不 import 任何 @deepseek-ai/* 包：插件从 profile 外加载时裸包名解析不到
 * asar 内的 dsh/node_modules（实测 ERR_MODULE_NOT_FOUND）。
 * 投影注册只需要普通对象，schema 用标准 JSON Schema 子集。
 *
 * 兼容两代 DSH 投影契约：
 * - DSH 0.3.0+：sessionProjections.register() 返回 Promise<ProjectionHandle>
 *   （混合 thenable disposer），正式读取面是 handle.stateOf(session)。
 * - DSH 0.2.x：register() 同步返回 disposer 函数，读取面是
 *   ctx.sessionProjections.stateOf(session, PROJECTION_KEY)。
 */

import {
  PROJECTION_KEY,
  STATE_VERSION,
  initState,
  applyEvent,
} from './projection.js';

/** 每个 ctx 上缓存的 ProjectionHandle 槽位，避免热重载时串味。 */
const handleSlots = new WeakMap();

/** 投影状态 schema（标准 JSON Schema 子集）。
 *
 * 注意：DSH 的 assertSupportedJsonSchema 只接受
 * type/oneOf/properties/required/additionalProperties/items/enum/const + 注解，
 * 不接受 maxItems/minLength 等约束关键字。长度上限由 projection.js
 * 的环形缓冲在运行时保证，不写进 schema。
 */
export const STATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    narration: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          seq: { type: 'number' },
          time: { type: 'number' },
          text: { type: 'string' },
        },
        required: ['seq', 'time', 'text'],
      },
    },
    lastTool: { type: 'string' },
    steps: { type: 'number' },
    lastAt: { type: 'number' },
    lastSeq: { type: 'number' },
    // 本会话作为父级收到过的子代理结算记录。
    // 子会话卸载后，这是唯一还能拿到收尾语的地方。
    settled: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          childId: { type: 'string' },
          time: { type: 'number' },
          text: { type: 'string' },
        },
        required: ['childId', 'time', 'text'],
      },
    },
    // 最近工具调用：摘要 + 完整入参（已脱敏截断）+ callId 用于关联输出。
    recentTools: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          seq: { type: 'number' },
          time: { type: 'number' },
          name: { type: 'string' },
          summary: { type: 'string' },
          callId: { type: 'string' },
          arguments: { type: 'string' },
        },
        required: ['seq', 'time', 'name', 'summary'],
      },
    },
    // 思考链：完整模式才渲染，默认工具输出不含。
    reasoning: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          seq: { type: 'number' },
          time: { type: 'number' },
          text: { type: 'string' },
        },
        required: ['seq', 'time', 'text'],
      },
    },
    // 工具输出（含错误），已脱敏截断；完整模式才渲染。
    toolResults: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          seq: { type: 'number' },
          time: { type: 'number' },
          callId: { type: 'string' },
          name: { type: 'string' },
          text: { type: 'string' },
          isError: { type: 'boolean' },
        },
        required: ['seq', 'time', 'callId', 'name', 'text', 'isError'],
      },
    },
  },
  required: ['narration', 'steps', 'lastAt', 'lastSeq', 'settled', 'recentTools', 'reasoning', 'toolResults'],
};

/**
 * 把错误链压成一行，便于日志。
 * @param {unknown} error
 * @returns {string}
 */
function errorChain(error) {
  const parts = [];
  let current = error;
  let depth = 0;
  while (current !== undefined && depth < 5) {
    if (current instanceof Error) {
      parts.push(current.message);
      current = current.cause;
    } else {
      parts.push(String(current));
      break;
    }
    depth += 1;
  }
  return parts.join(' <- ') || 'unknown error';
}

/**
 * 注册投影单元。
 *
 * registration 是 effect，插件卸载时自动注销。
 * 在 DSH 0.3.0+ 下，register() 返回 Promise<ProjectionHandle>（混合 thenable），
 * 这里挂 .then/.catch 捕获 ready 后的 handle 并标为已观测，绝不阻塞 profile 启动。
 * 失败不抛：返回 undefined，由调用方降级，绝不能让整个 profile 起不来。
 *
 * @param {any} ctx
 * @returns {any}
 */
export function registerProjection(ctx) {
  try {
    const slot = { handle: undefined, disposed: false };
    handleSlots.set(ctx, slot);

    if (typeof ctx.on === 'function') {
      ctx.on('dispose', () => {
        slot.disposed = true;
        slot.handle = undefined;
        handleSlots.delete(ctx);
      });
    }

    const registration = ctx.sessionProjections.register({
      key: PROJECTION_KEY,
      stateSchema: STATE_SCHEMA,
      stateVersion: STATE_VERSION,
      init: initState,
      apply: applyEvent,
      // 不传 wire：host-only 单元，不进客户端快照。
    });

    // DSH 0.3.0+: register() 返回 thenable，resolve 后得到 ProjectionHandle
    if (registration !== null && registration !== undefined && typeof registration.then === 'function') {
      registration.then(
        (handle) => {
          if (!slot.disposed && handle !== null && typeof handle === 'object') {
            slot.handle = handle;
          }
        },
        (error) => {
          ctx.logger?.warn?.(
            `[what-sub-agents-doing-now] projection activation failed: ${errorChain(error)}`,
          );
        },
      );
    } else if (registration !== null && typeof registration === 'object' && typeof registration.stateOf === 'function') {
      // 同步返回 ProjectionHandle 的形态
      slot.handle = registration;
    }

    return registration;
  } catch (error) {
    handleSlots.delete(ctx);
    ctx.logger?.warn?.(
      `[what-sub-agents-doing-now] projection registration failed: ${errorChain(error)}`,
    );
    return undefined;
  }
}

/**
 * 读取某个 session 的投影状态。
 *
 * 优先走 DSH 0.3.0+ 的 handle.stateOf(session)（无弃用告警、未来移除旧接口也不坏）；
 * 仅在 handle 尚未就绪或旧版 DSH 0.2.x 上退回 ctx.sessionProjections.stateOf。
 *
 * 返回 undefined 表示读不到（session 不在内存、key 未注册、或读取抛错）。
 * 调用方必须把 undefined 渲染成显式状态，不能当成"空了"——
 * 那会让模型误以为子代理没说过话。
 *
 * @param {any} ctx
 * @param {string} sessionId
 * @returns {object | undefined}
 */
export function readProgress(ctx, sessionId) {
  try {
    const session = ctx.sessions?.get?.(sessionId);
    if (session === undefined) return undefined;

    const slot = handleSlots.get(ctx);
    if (typeof slot?.handle?.stateOf === 'function') {
      return slot.handle.stateOf(session);
    }

    return ctx.sessionProjections?.stateOf?.(session, PROJECTION_KEY);
  } catch {
    return undefined;
  }
}
