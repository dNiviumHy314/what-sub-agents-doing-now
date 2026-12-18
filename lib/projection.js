/**
 * 进度旁白与工具轨迹投影单元。
 *
 * 为什么是投影而不是冷读：DSH 官方规范（defensive-patterns/conversation-and-session.zh.md）
 * 明确「冷读是最后手段」，缓存判断的 else 分支直接打开完整日志即属违规。
 * 子会话日志解压后可达数 MB，父代理每调一次工具都付这个代价会明显拖慢会话。
 * 所以这里注册一个纯单元，由框架订阅 session/event 折叠，值常驻内存。
 *
 * 硬约束（违反会让框架的增量驱动退化为全量重算）：
 * - apply 必须是纯函数：禁止网络、文件 I/O、Date.now()
 * - 时间戳一律取 event.time，不读系统时钟
 * - 不改变入参，未变化时返回原引用（框架用 Object.is 判定是否需要通知）
 */

/** 投影 key。运行时没有 key 白名单，但同 key 多处注册需 stateVersion 一致。 */
export const PROJECTION_KEY = 'what-sub-agents-doing-now';

/** 状态版本。序列化字段或折叠语义变化时必须自增。
 *
 * v2：新增 settled（子代理结算记录）。
 * v3：移除 stopReason（0.2.1 回滚，见 CHANGELOG）。
 * v4：新增 recentTools（最近工具调用摘要环形缓冲，解决闷头干活无旁白时看不清进度的问题）。
 * v5：扩展可见范围——reasoning（思考链）、recentTools.arguments（完整工具入参）、
 *     toolResults（工具输出/错误）；全部入库前统一脱敏。
 */
export const STATE_VERSION = 5;

/** 每个子会话保留的旁白条数上限（内部安全阀，不暴露给模型）。 */
export const MAX_NARRATION = 200;

/** 单条旁白保留的最大字符数，超出截断。 */
export const MAX_NARRATION_CHARS = 200;

/** 每个子会话保留的最近工具调用条数上限（摘要与完整入参共用）。 */
export const MAX_RECENT_TOOLS = 40;

/** 单条工具摘要保留的最大字符数，超出截断。 */
export const MAX_TOOL_SUMMARY_CHARS = 100;

/** 单个工具名保留的最大字符数。 */
const MAX_TOOL_NAME_CHARS = 64;

/** 完整模式保留的思考链条数上限。 */
export const MAX_REASONING = 40;

/** 完整模式保留的工具结果条数上限。 */
export const MAX_TOOL_RESULTS = 40;

/** 完整模式下单条内容（思考 / 工具入参 / 工具输出）保留的最大字符数。 */
export const MAX_FULL_CHARS = 4000;

/**
 * 脱敏：在写入投影之前把常见凭据形态替换成占位符。
 * 纯文本替换，不依赖外部状态，便于单测和 apply 的纯函数约束。
 * @param {unknown} value
 * @returns {string}
 */
export function redactText(value) {
  if (typeof value !== 'string' || value.length === 0) return '';
  let out = value;
  // PEM 私钥整段抹掉。
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  // Authorization/Bearer/Basic 头里裸露的凭据（先于 key=value 规则处理，避免只剩 scheme）。
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, (_m, scheme) => `${scheme} [REDACTED]`);
  // key=value / key: value 形态（含 JSON 里的引号）。
  out = out.replace(
    /(\b(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|client[_-]?secret|authorization|credential|private[_-]?key)\b["']?\s*[:=]\s*["']?)([^\s"'`,;}\]]+)/gi,
    (_m, head) => `${head}[REDACTED]`,
  );
  // 常见平台令牌形态。
  out = out.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g, '[REDACTED_TOKEN]');
  // JWT（三段 base64url）。
  out = out.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]');
  return out;
}

/**
 * 初始状态。空数组/0，不依赖任何外部输入。
 *
 * settled 记录**本会话作为父级收到过的子代理结算消息**。投射单元对每个
 * session 的事件都会跑，所以它同时在父会话上运转，能顺手截获
 * agent/inbox/spliced 里的 subagent-settled 通知——那是子代理结束后
 * 唯一还留有它收尾语的载体（子会话此时已被卸载）。
 *
 * @param {object} _header - SessionHeader，本单元不需要。
 * @param {number} _inheritedEventCount - fork 继承的事件数，本单元不需要。
 */
export function initState(_header, _inheritedEventCount) {
  return {
    narration: [],
    lastTool: undefined,
    steps: 0,
    lastAt: 0,
    lastSeq: -1,
    /** @type {Array<{childId: string, time: number, text: string}>} */
    settled: [],
    /** @type {Array<{seq: number, time: number, name: string, summary: string, arguments?: string}>} */
    recentTools: [],
    /** 思考链（每次 assistant/message 的 reasoning block，已脱敏截断）。 */
    reasoning: [],
    /** 工具输出（tool/result 的文本/错误，已脱敏截断）。 */
    toolResults: [],
  };
}

/** 结算记录的上限，防止长会话无限累积。 */
export const MAX_SETTLED = 50;

/** 单条收尾语保留的字符数。 */
const MAX_SETTLE_CHARS = 300;

/**
 * 从一条 inbox 消息里提取子代理收尾语。
 *
 * 结算通知的形状（实测）：
 *   content: [
 *     { type:'text', text:'Background subagent <id> finished and ...' },
 *     { type:'text', text:'Its closing message:' },
 *     { type:'text', text:'英语完成，共 60 题。' },
 *   ]
 *   source: { kind:'subagent-settled', senderSessionId:'<childId>' }
 *
 * @param {unknown} message - agent/inbox/spliced 的 inserted 数组元素。
 * @returns {{childId: string, text: string}|undefined}
 */
export function extractSettlement(message) {
  if (message === null || typeof message !== 'object') return undefined;
  const source = message.source;
  if (source === null || typeof source !== 'object') return undefined;
  if (source.kind !== 'subagent-settled') return undefined;

  const childId = source.senderSessionId;
  if (typeof childId !== 'string' || childId.length === 0) return undefined;

  const content = message.content;
  if (!Array.isArray(content)) return undefined;

  const texts = content
    .filter((c) => c !== null && typeof c === 'object' && c.type === 'text')
    .map((c) => (typeof c.text === 'string' ? c.text.trim() : ''))
    .filter((t) => t.length > 0);

  // 找 "Its closing message:" / "它的收尾消息:" 之后的那段
  const marker = texts.findIndex((t) => /closing message|收尾消息/i.test(t));
  const closing = marker >= 0 ? texts[marker + 1] : undefined;

  // 没留收尾语时退回 summary，至少说明它结束了
  const text = closing ?? (typeof source.summary === 'string' ? source.summary : '');
  if (text.length === 0) return undefined;

  return {
    childId,
    text: text.length > MAX_SETTLE_CHARS
      ? `${clampText(redactText(text), MAX_SETTLE_CHARS)}`
      : redactText(text),
  };
}

/**
 * 从 assistant 消息里抽出旁白文本。
 *
 * 只取 type === 'text' 的 block。reasoning 必须排除：实测单条 reasoning
 * 可达 2000+ 字符，混进返回体会撑爆父代理的上下文，而且它是思考过程，
 * 不是子代理"说了什么"。
 *
 * @param {unknown} message - assistant/message 事件的 message 字段。
 * @returns {string[]} 非空的 text block 内容。
 */
export function extractNarrationTexts(message) {
  if (message === null || typeof message !== 'object') return [];
  const content = message.content;
  if (!Array.isArray(content)) return [];

  const out = [];
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    if (block.type !== 'text') continue;
    const text = block.text;
    if (typeof text !== 'string') continue;
    const trimmed = text.trim();
    if (trimmed.length === 0) continue;
    out.push(trimmed);
  }
  return out;
}

/**
 * 从 assistant 消息里抽出思考链（type === 'reasoning' 的 block）。
 *
 * 与 extractNarrationTexts 拆开：narration 仍是公开的"子代理说了什么"，
 * 思考链单独入库并受 MAX_FULL_CHARS、MAX_REASONING 限制；只在调用方显式
 * 要求（完整模式或 includeReasoning）时才由 collect/render 暴露。
 *
 * @param {unknown} message
 * @returns {string[]}
 */
export function extractReasoningTexts(message) {
  if (message === null || typeof message !== 'object') return [];
  const content = message.content;
  if (!Array.isArray(content)) return [];

  const out = [];
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    if (block.type !== 'reasoning') continue;
    const text = block.text;
    if (typeof text !== 'string') continue;
    const trimmed = text.trim();
    if (trimmed.length === 0) continue;
    out.push(trimmed);
  }
  return out;
}

/**
 * 从一个 tool/result 事件的 data 里抽出可读的工具输出。
 *
 * 实测 DSH 0.3 的事件形状：{ turn, step, message:{ role:'tool', content:[{type:'text', text:...}], isError?:boolean, toolCallId }, meta }。
 * 兼容其它常见形态：data.output / data.result / data.text 字符串，或 content 直接挂在 data 上。
 * 错误标志同时看 message.isError 与 data.error。
 *
 * @param {unknown} data - tool/result 事件的 data。
 * @returns {{text: string, isError: boolean}|undefined} 没有可读文本时返回 undefined。
 */
export function extractToolResult(data) {
  if (data === null || typeof data !== 'object') return undefined;
  const message = data.message !== null && typeof data.message === 'object' ? data.message : data;
  const isError = message.isError === true || data.isError === true || data.error !== undefined;
  let raw = '';
  const content = message.content ?? data.content;
  if (Array.isArray(content)) {
    raw = content
      .filter((c) => c !== null && typeof c === 'object' && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text.trim())
      .filter((t) => t.length > 0)
      .join('\n');
  }
  if (raw.length === 0) {
    const candidate = data.output ?? data.result ?? data.text ?? message.text;
    if (typeof candidate === 'string') raw = candidate.trim();
    else if (candidate !== undefined && candidate !== null) {
      try { raw = JSON.stringify(candidate); } catch { raw = String(candidate); }
    }
  }
  if (raw.length === 0) {
    if (isError) raw = 'tool error (no message text)';
    else return undefined;
  }
  return { text: raw, isError };
}

/**
 * 截断单条文本，保留可读性。
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
function clampText(text, maxChars = MAX_NARRATION_CHARS) {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars - 1) + '…';
}

/** 完整模式（思考 / 入参 / 输出）单条截断到 MAX_FULL_CHARS。 */
function clampFull(text, maxChars = MAX_FULL_CHARS) {
  return clampText(text, maxChars);
}

/**
 * 压缩空白并截断工具摘要。
 * @param {string} text
 * @returns {string}
 */
function normalizeSummary(text) {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length === 0) return '';
  return clampText(compact, MAX_TOOL_SUMMARY_CHARS);
}

/**
 * 从 tool/call 的参数里抽出简短可读摘要（纯函数，不抛错）。
 *
 * 优先级：description > pattern(+path) > file_path/path > command/cmd > query > url > label/task。
 * 这样就算子代理全程不写文字旁白，父代理也能一眼看出它在读什么文件、跑什么命令。
 *
 * @param {unknown} rawArgs - JSON 字符串或普通对象。
 * @returns {string}
 */
export function summarizeToolArgs(rawArgs) {
  if (rawArgs === null || rawArgs === undefined) return '';
  let parsed = rawArgs;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed.length === 0) return '';
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return '';
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return '';
  }

  const pick = (...keys) => {
    for (const k of keys) {
      const v = parsed[k];
      if (typeof v === 'string' && v.trim().length > 0) return v.trim();
    }
    return undefined;
  };

  const description = pick('description');
  if (description !== undefined) return normalizeSummary(description);

  const pattern = pick('pattern');
  const filePath = pick('file_path', 'path', 'filePath', 'target_file');
  if (pattern !== undefined && filePath !== undefined) {
    return normalizeSummary(`${pattern} in ${filePath}`);
  }
  if (pattern !== undefined) return normalizeSummary(pattern);
  if (filePath !== undefined) return normalizeSummary(filePath);

  const command = pick('command', 'cmd');
  if (command !== undefined) return normalizeSummary(command);

  const query = pick('query', 'url', 'label', 'task');
  if (query !== undefined) return normalizeSummary(query);

  return '';
}

/**
 * 往环形缓冲追加一条记录，超出上限丢最老的。
 * @param {Array} list - 现有数组（不修改）。
 * @param {any} entry
 * @param {number} maxLen
 * @returns {Array} 新数组。
 */
function appendBounded(list, entry, maxLen = MAX_NARRATION) {
  const next = list.length >= maxLen
    ? list.slice(list.length - maxLen + 1)
    : list.slice();
  next.push(entry);
  return next;
}

/**
 * 追加一条结算记录，同一子代理只保留最新一条。
 * @param {Array} list - 现有数组（不修改）。
 * @param {{childId: string, time: number, text: string}} entry
 * @returns {Array} 新数组。
 */
function appendSettled(list, entry) {
  const filtered = list.filter((item) => item.childId !== entry.childId);
  const next = filtered.length >= MAX_SETTLED
    ? filtered.slice(filtered.length - MAX_SETTLED + 1)
    : filtered.slice();
  next.push(entry);
  return next;
}

/**
 * 折叠一个事件。
 *
 * 只关心四类事件：
 * - assistant/message：抽旁白
 * - tool/call：记工具名 + 参数摘要 + 步数
 * - step/start|step/end|turn/start|turn/end：刷新活动时间
 * - agent/inbox/spliced：截获子代理结算消息（本会话作为父级时）
 *
 * 其余事件直接返回原引用，避免无谓的引用变化触发通知。
 *
 * @param {object} state - 当前状态。
 * @param {{type: string, seq: number, time: number, data?: any}} event - 已提交事件。
 * @returns {object} 新状态或原状态引用。
 */
export function applyEvent(state, event) {
  if (event === null || typeof event !== 'object') return state;
  const type = event.type;
  const seq = typeof event.seq === 'number' ? event.seq : state.lastSeq;
  const time = typeof event.time === 'number' ? event.time : state.lastAt;

  // 子代理结算消息落在父会话里。子会话此时已卸载，这是唯一还能拿到收尾语的地方。
  if (type === 'agent/inbox/spliced') {
    const inserted = event.data?.inserted;
    if (!Array.isArray(inserted)) return state;
    let settled = state.settled;
    for (const message of inserted) {
      const found = extractSettlement(message);
      if (found === undefined) continue;
      settled = appendSettled(settled, { ...found, time });
    }
    return settled === state.settled ? state : { ...state, settled };
  }

  if (type === 'assistant/message') {
    const texts = extractNarrationTexts(event.data?.message);
    const reasonings = extractReasoningTexts(event.data?.message);
    if (texts.length === 0 && reasonings.length === 0) {
      // 只有工具调用的消息：仍然算活动，但不产生旁白或思考记录。
      return time === state.lastAt && seq === state.lastSeq
        ? state
        : { ...state, lastAt: time, lastSeq: seq };
    }
    const next = { ...state, lastAt: time, lastSeq: seq };
    if (texts.length > 0) {
      let narration = state.narration;
      for (const text of texts) {
        narration = appendBounded(narration, {
          seq,
          time,
          text: clampText(redactText(text)),
        }, MAX_NARRATION);
      }
      next.narration = narration;
    }
    if (reasonings.length > 0) {
      let reasoning = Array.isArray(state.reasoning) ? state.reasoning : [];
      for (const text of reasonings) {
        reasoning = appendBounded(reasoning, {
          seq,
          time,
          text: clampFull(redactText(text)),
        }, MAX_REASONING);
      }
      next.reasoning = reasoning;
    }
    return next;
  }

  if (type === 'tool/call') {
    const rawName = event.data?.name;
    const toolName = typeof rawName === 'string' && rawName.length > 0
      ? rawName.slice(0, MAX_TOOL_NAME_CHARS)
      : undefined;
    const name = toolName ?? state.lastTool;
    const rawArgs = event.data?.arguments ?? event.data?.input ?? event.data?.args;
    const summary = summarizeToolArgs(rawArgs);
    const rawArgsText = typeof rawArgs === 'string'
      ? rawArgs
      : (rawArgs === undefined ? '' : (() => { try { return JSON.stringify(rawArgs); } catch { return String(rawArgs); } })());
    const argumentsText = rawArgsText.length > 0 ? clampFull(redactText(rawArgsText)) : '';
    const callId = typeof event.data?.callId === 'string' ? event.data.callId : undefined;
    const prevRecent = Array.isArray(state.recentTools) ? state.recentTools : [];
    const entry = {
      seq,
      time,
      name: toolName ?? '(unknown)',
      summary,
    };
    if (callId !== undefined) entry.callId = callId;
    if (argumentsText.length > 0) entry.arguments = argumentsText;
    const recentTools = appendBounded(prevRecent, entry, MAX_RECENT_TOOLS);
    return {
      ...state,
      lastTool: name,
      steps: state.steps + 1,
      lastAt: time,
      lastSeq: seq,
      recentTools,
    };
  }

  if (type === 'tool/result') {
    const extracted = extractToolResult(event.data);
    if (extracted === undefined) return state;
    const rawId = event.data?.message?.toolCallId ?? event.data?.callId ?? event.data?.toolCallId;
    const callId = typeof rawId === 'string' ? rawId : undefined;
    const recent = Array.isArray(state.recentTools) ? state.recentTools : [];
    const called = callId !== undefined ? recent.find((item) => item?.callId === callId) : undefined;
    const entry = {
      seq,
      time,
      callId: callId ?? '',
      name: typeof called?.name === 'string' ? called.name : (typeof event.data?.name === 'string' ? event.data.name : '(unknown)'),
      text: clampFull(redactText(extracted.text)),
      isError: extracted.isError,
    };
    const prevResults = Array.isArray(state.toolResults) ? state.toolResults : [];
    return {
      ...state,
      toolResults: appendBounded(prevResults, entry, MAX_TOOL_RESULTS),
      lastAt: time,
      lastSeq: seq,
    };
  }

  if (type === 'step/start' || type === 'step/end' || type === 'turn/start' || type === 'turn/end') {
    if (time === state.lastAt && seq === state.lastSeq) return state;
    return { ...state, lastAt: time, lastSeq: seq };
  }

  return state;
}
