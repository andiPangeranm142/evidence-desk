/**
 * LLM clients for Evidence Desk.
 *
 * - OpenAICompatibleClient: any OpenAI-compatible chat-completions endpoint
 *   (OpenRouter, Mozilla Otari, or a custom router). The API key is supplied
 *   by the visitor, lives only in this client instance, and is sent only to
 *   the configured router. It is never logged, never placed in a URL, and
 *   never sent to a peer site.
 * - WebLLMClient (experimental): runs a small model on-device in the
 *   visitor's browser via WebGPU. No key needed. Requires a browser with
 *   WebGPU and downloads roughly 1 GB of model weights on first use.
 *
 * Both implement chat({ messages, tools, signal, onToken }) returning
 * { content, toolCalls: [{ id, name, arguments }] }.
 */

import { EngineError } from './engine.js';

function joinUrl(base, path) {
  return `${String(base).replace(/\/+$/, '')}/${String(path).replace(/^\/+/, '')}`;
}

export class OpenAICompatibleClient {
  constructor({ baseUrl, apiKey, model, extraHeaders = {} }) {
    if (!baseUrl) throw new EngineError('LLM router base URL is missing.', 'llm-config');
    if (!model) throw new EngineError('LLM model is missing.', 'llm-config');
    this.baseUrl = baseUrl;
    this.apiKey = apiKey || '';
    this.model = model;
    this.extraHeaders = extraHeaders;
  }

  get label() {
    try {
      return `${new URL(this.baseUrl).hostname} / ${this.model}`;
    } catch {
      return this.model;
    }
  }

  async chat({ messages, tools, signal, onToken }) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...this.extraHeaders,
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    let res;
    try {
      res = await fetch(joinUrl(this.baseUrl, 'chat/completions'), {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify({
          model: this.model,
          messages,
          tools: tools && tools.length ? tools : undefined,
          tool_choice: tools && tools.length ? 'auto' : undefined,
          stream: true,
          temperature: 0.2,
        }),
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      throw new EngineError(
        `Could not reach the LLM router at ${this.baseUrl}. Check the router URL and your connection. (${err.message || err})`,
        'llm-unreachable',
      );
    }
    if (!res.ok) {
      let detail = '';
      try {
        const body = await res.text();
        const parsed = JSON.parse(body);
        detail = (parsed.error && (parsed.error.message || parsed.error.code)) || body.slice(0, 300);
      } catch {
        detail = `HTTP ${res.status}`;
      }
      if (res.status === 401 || res.status === 403) {
        throw new EngineError(
          `The router rejected the request (HTTP ${res.status}). Check the API key in Model settings. ${detail}`,
          'llm-auth',
        );
      }
      if (res.status === 404) {
        throw new EngineError(
          `The router returned 404. Check the router base URL and model name in Model settings. ${detail}`,
          'llm-not-found',
        );
      }
      if (res.status === 429) {
        throw new EngineError(
          `The router rate-limited the request (HTTP 429). Wait a moment and try again. ${detail}`,
          'llm-rate-limit',
        );
      }
      throw new EngineError(`LLM router error (HTTP ${res.status}): ${detail}`, 'llm-error');
    }
    return readChatStream(res, onToken);
  }
}

/** Read an OpenAI-style SSE chat stream, accumulating text and tool calls. */
async function readChatStream(res, onToken) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  const toolCalls = new Map(); // index -> { id, name, arguments }

  const handleData = (data) => {
    if (data === '[DONE]') return;
    let obj;
    try {
      obj = JSON.parse(data);
    } catch {
      return; // ignore non-JSON SSE lines
    }
    const choice = obj && obj.choices && obj.choices[0];
    if (!choice) return;
    const delta = choice.delta || {};
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      if (onToken) onToken(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        const prev = toolCalls.get(idx) || { id: '', name: '', arguments: '' };
        if (tc.id) prev.id = tc.id;
        if (tc.function) {
          if (tc.function.name) prev.name += tc.function.name;
          if (tc.function.arguments) prev.arguments += tc.function.arguments;
        }
        toolCalls.set(idx, prev);
      }
    }
    // Non-streaming-shaped payloads (some routers ignore stream=true).
    if (choice.message) {
      const msg = choice.message;
      if (typeof msg.content === 'string' && msg.content) {
        content += msg.content;
        if (onToken) onToken(msg.content);
      }
      if (Array.isArray(msg.tool_calls)) {
        msg.tool_calls.forEach((tc, i) => {
          toolCalls.set(i, {
            id: tc.id || `call_${i}`,
            name: (tc.function && tc.function.name) || '',
            arguments: (tc.function && tc.function.arguments) || '',
          });
        });
      }
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line.startsWith('data:')) handleData(line.slice(5).trim());
    }
  }
  buffer += decoder.decode();
  for (const line of buffer.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('data:')) handleData(trimmed.slice(5).trim());
  }

  const calls = [...toolCalls.values()]
    .filter((tc) => tc.name)
    .map((tc, i) => ({ id: tc.id || `call_${i}`, name: tc.name, arguments: tc.arguments || '{}' }));
  return { content, toolCalls: calls };
}

// ---------------------------------------------------------------------------
// WebLLM (experimental, on-device). Loaded lazily from a CDN only when the
// visitor explicitly enables it; never loaded otherwise.
// ---------------------------------------------------------------------------

const WEBLLM_CDN = 'https://esm.run/@mlc-ai/web-llm@0.2.79';
export const WEBLLM_MODEL = 'Qwen2.5-1.5B-Instruct-q4f16_1-MLC';

// The model's packaged config asks for a 32,768-token context window, and
// WebLLM sizes the KV cache for the whole window up front. For this model
// that is roughly 1.8 GB of KV cache on top of the 829 MB weights, which
// kills the WASM module on an iPhone the moment the first agent call
// starts ("Program terminated with exit(1)", then "Module has already
// been disposed" on every later call). A 4,096-token window needs about
// 229 MB of KV cache instead. Multi-step histories are compacted below
// before each call so this smaller window is respected. Same model, same
// cached weights, no new download.
export const WEBLLM_CHAT_OPTS = { context_window_size: 4096 };
// One agent reply never needs more than this; bounding decode also bounds
// how far the KV cache grows during a call.
export const WEBLLM_MAX_TOKENS = 1024;
// Conservative character budget for the whole prompt. Tool results and
// sub-agent replies can each be thousands of characters, and URLs or JSON
// tokenise less efficiently than plain prose. Keeping the prompt near
// 8,400 characters leaves room inside the 4,096-token window for a reply.
export const WEBLLM_PROMPT_CHAR_BUDGET = 8400;

// A dead on-device engine (WASM crash, device lost) cannot serve another
// call: the next attempt just repeats "Module has already been disposed".
// When chat() sees one of these fatal errors it unloads and forgets the
// engine, so the next attempt reloads from cache instead of failing
// forever. AbortError is never treated as fatal: it is the visitor
// cancelling, and the engine is still alive.
const WEBLLM_FATAL_ERROR = /disposed|exit\(1\)|program terminated|device lost|out of memory|allocation failed/i;
const WEBLLM_CONTEXT_ERROR = /context window|prompt tokens exceed|ContextWindowSizeExceeded/i;
const WEBLLM_ENGINE_LOST_MESSAGE =
  'The on-device engine ran out of memory on this device and stopped. Tap "On-device model instead" again to reload the model from cache, or use a BYOK router instead.';

// ---------------------------------------------------------------------------
// Manual function calling for WebLLM.
//
// Qwen2.5-1.5B-Instruct (web-llm 0.2.79) rejects ChatCompletionRequest.tools:
// the model is not in web-llm's function-calling allow-list, so passing
// `tools` fails the very first agent call. The model itself was trained to
// emit <tool_call> blocks, so WebLLMClient asks for calls in text instead
// and parses them back into the { content, toolCalls } shape the engine
// expects. The model and the web-llm version stay fixed: the 1.5B weights
// are already cached on visitors' devices, and a model change would force
// a new multi-GB download.
// ---------------------------------------------------------------------------


function messageChars(messages) {
  return messages.reduce((n, m) => n + String((m && m.content) || '').length, 0);
}

/**
 * Rewrite OpenAI-style tool history into the text forms Qwen was trained
 * on. WebLLM's chat template is not proven to render role "tool" or
 * assistant tool_calls for this model, so neither reaches the engine.
 */
function normalizeWebllmHistory(messages) {
  return (Array.isArray(messages) ? messages : []).map((m) => {
    if (!m || typeof m !== 'object') return { role: 'user', content: String(m || '') };
    if (m.role === 'tool') {
      return { role: 'user', content: `<tool_response>\n${String(m.content || '')}\n</tool_response>` };
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const blocks = m.tool_calls.map((tc) => {
        const fn = (tc && tc.function) || {};
        let args = fn.arguments;
        if (typeof args === 'string') {
          try { args = JSON.parse(args); } catch { args = {}; }
        }
        return `<tool_call>\n${JSON.stringify({ name: fn.name || tc.name || 'tool', arguments: args || {} })}\n</tool_call>`;
      });
      const prose = typeof m.content === 'string' && m.content.trim() ? `${m.content.trim()}\n` : '';
      return { role: 'assistant', content: prose + blocks.join('\n') };
    }
    return { role: m.role || 'user', content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '') };
  });
}

/**
 * Compact a copy of the request to the prompt budget. Oldest tool
 * responses shrink first, then older long messages. The system prompt and
 * the latest result keep priority because they carry the current task.
 */
function compactWebllmMessages(messages) {
  const copy = messages.map((m) => ({ ...m }));
  const trimTo = (idx, target) => {
    const text = String(copy[idx].content || '');
    if (text.length <= target) return;
    const marker = '\n[older on-device context trimmed to fit the model window]\n';
    const keep = Math.max(0, target - marker.length);
    const head = Math.ceil(keep * 0.65);
    const tail = Math.max(0, keep - head);
    copy[idx] = { ...copy[idx], content: text.slice(0, head) + marker + (tail ? text.slice(-tail) : '') };
  };
  let guard = 0;
  while (messageChars(copy) > WEBLLM_PROMPT_CHAR_BUDGET && guard < 100) {
    guard += 1;
    const excess = messageChars(copy) - WEBLLM_PROMPT_CHAR_BUDGET;
    const toolIdx = copy.findIndex((m, i) => i < copy.length - 1
      && String(m.content || '').includes('<tool_response>')
      && String(m.content || '').length > 600);
    if (toolIdx >= 0) {
      trimTo(toolIdx, Math.max(600, String(copy[toolIdx].content).length - excess));
      continue;
    }
    const longIdx = copy.findIndex((m, i) => i > 0 && i < copy.length - 1 && String(m.content || '').length > 800);
    if (longIdx >= 0) {
      trimTo(longIdx, Math.max(800, String(copy[longIdx].content).length - excess));
      continue;
    }
    const lastIdx = copy.length - 1;
    if (lastIdx > 0 && String(copy[lastIdx].content || '').length > 1200) {
      trimTo(lastIdx, Math.max(1200, String(copy[lastIdx].content).length - excess));
      continue;
    }
    break;
  }
  return copy;
}

function webllmMaxTokens(promptChars) {
  // Roughly two and a half characters per token is deliberately conservative for
  // JSON, URLs, and names. Reserve a small safety margin as well.
  const estimatedPromptTokens = Math.ceil(promptChars / 2.5);
  return Math.min(WEBLLM_MAX_TOKENS, Math.max(256, WEBLLM_CHAT_OPTS.context_window_size - estimatedPromptTokens - 64));
}

/**
 * Append the tool schemas and a call format to the system prompt, in the
 * shape Qwen was trained on (# Tools / <tools> / <tool_call>). Returns a
 * copy of the messages; the caller's array is never mutated.
 */
function buildManualToolPrompt(messages, tools) {
  const lines = [
    '# Tools',
    '',
    'You may call one or more functions to assist with the user query.',
    '',
    'You are provided with function signatures within <tools></tools> XML tags:',
    '<tools>',
    ...tools.map((t) => JSON.stringify(t)),
    '</tools>',
    '',
    'For each function call, return a json object with function name and arguments within <tool_call></tool_call> XML tags:',
    '<tool_call>',
    '{"name": <function-name>, "arguments": <args-json-object>}',
    '</tool_call>',
    '',
    'Only call functions listed above, with valid JSON arguments. If no function is needed, answer in plain text instead.',
  ];
  const instruction = lines.join('\n');
  const copy = messages.map((m) => ({ ...m }));
  const systemIdx = copy.findIndex((m) => m.role === 'system');
  if (systemIdx >= 0) {
    copy[systemIdx] = { ...copy[systemIdx], content: `${copy[systemIdx].content}\n\n${instruction}` };
  } else {
    copy.unshift({ role: 'system', content: instruction });
  }
  return copy;
}

/**
 * Parse a model text reply into { content, toolCalls }.
 *
 * Accepts Qwen native <tool_call>{"name": ..., "arguments": ...}</tool_call>
 * blocks and fenced ```json blocks holding the same object shape. Only
 * names in `toolNames` are accepted. Anything else degrades to plain
 * content: malformed JSON, unknown tool names, and plain-text replies
 * yield content with zero tool calls and never throw. Tool-call markup is
 * always stripped from the returned content, so a verdict card never
 * renders raw call JSON.
 */
export function parseManualToolCalls(text, toolNames) {
  const known = new Set(Array.isArray(toolNames) ? toolNames : []);
  const calls = [];
  const seen = new Set();
  let content = typeof text === 'string' ? text : '';

  const addCall = (name, args) => {
    if (typeof name !== 'string' || !known.has(name.trim())) return false;
    const cleanName = name.trim();
    let argsText;
    if (typeof args === 'string') {
      try {
        JSON.parse(args);
      } catch {
        return false;
      }
      argsText = args;
    } else if (args && typeof args === 'object') {
      argsText = JSON.stringify(args);
    } else if (args === undefined || args === null) {
      argsText = '{}';
    } else {
      return false;
    }
    const key = `${cleanName}\n${argsText}`;
    if (seen.has(key)) return false;
    seen.add(key);
    calls.push({ id: `call_manual_${calls.length}`, name: cleanName, arguments: argsText });
    return true;
  };

  const readCallObject = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const name = obj.name || (obj.function && obj.function.name);
    const args = obj.arguments !== undefined
      ? obj.arguments
      : (obj.function && obj.function.arguments);
    return addCall(name, args);
  };

  // Qwen native <tool_call> blocks.
  const tagRe = /<tool_call>([\s\S]*?)<\/tool_call>/g;
  let m;
  while ((m = tagRe.exec(content)) !== null) {
    try {
      readCallObject(JSON.parse(m[1].trim()));
    } catch {
      // Malformed block: dropped below with the rest of the markup.
    }
  }
  content = content.replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '');

  // Fenced ```json (or plain ```) blocks holding a tool-call object.
  // Verdict JSON and other prose fences have no known `name`, so they
  // are left untouched.
  const fenceRe = /```(?:json)?\s*\n?([\s\S]*?)```/g;
  while ((m = fenceRe.exec(content)) !== null) {
    let parsed = null;
    try {
      parsed = JSON.parse(m[1].trim());
    } catch {
      parsed = null;
    }
    if (parsed && readCallObject(parsed)) {
      content = content.replace(m[0], '');
      fenceRe.lastIndex = 0;
    }
  }

  content = content.replace(/\n{3,}/g, '\n\n').trim();
  return { content, toolCalls: calls };
}

export class WebLLMClient {
  constructor({ model = WEBLLM_MODEL, onProgress, createEngine } = {}) {
    this.model = model;
    this.onProgress = typeof onProgress === 'function' ? onProgress : () => {};
    this.engine = null;
    this.initPromise = null;
    // Test seam: offline tests inject a fake engine factory and assert the
    // chat options it receives. Production always passes null and loads
    // the real engine from the CDN.
    this._createEngine = typeof createEngine === 'function' ? createEngine : null;
  }

  static isSupported() {
    return typeof navigator !== 'undefined' && !!navigator.gpu;
  }

  get label() {
    return `on-device (WebLLM) / ${this.model}`;
  }

  async init() {
    if (this.engine) return this.engine;
    if (this.initPromise) return this.initPromise;
    // The WebGPU check applies to the real engine only; offline tests
    // inject a fake engine factory and skip the browser capability check.
    if (!this._createEngine && !WebLLMClient.isSupported()) {
      throw new EngineError(
        'On-device inference needs WebGPU, which this browser does not expose. Use a BYOK router instead.',
        'webllm-unsupported',
      );
    }
    this.initPromise = (async () => {
      try {
        let engine;
        if (this._createEngine) {
          engine = await this._createEngine(this.model, {
            initProgressCallback: (report) => this.onProgress(report),
          }, WEBLLM_CHAT_OPTS);
        } else {
          let mod;
          try {
            mod = await import(/* webpackIgnore: true */ WEBLLM_CDN);
          } catch (err) {
            throw new EngineError(
              `Could not load the on-device engine from the CDN. Check your connection and try again. (${err.message || err})`,
              'webllm-load-failed',
            );
          }
          engine = await mod.CreateMLCEngine(this.model, {
            initProgressCallback: (report) => this.onProgress(report),
          }, WEBLLM_CHAT_OPTS);
        }
        this.engine = engine;
        return engine;
      } catch (err) {
        // Let a later retry start a fresh load instead of replaying this failure.
        this.initPromise = null;
        if (err instanceof EngineError) throw err;
        if (err && typeof err.message === 'string' && WEBLLM_FATAL_ERROR.test(err.message)) {
          throw new EngineError(WEBLLM_ENGINE_LOST_MESSAGE, 'webllm-engine-lost');
        }
        throw err;
      }
    })();
    return this.initPromise;
  }

  /** Forget a dead engine so the next call reloads from cache. */
  async resetAfterEngineLoss() {
    const engine = this.engine;
    this.engine = null;
    this.initPromise = null;
    if (engine && typeof engine.unload === 'function') {
      try {
        await engine.unload();
      } catch {
        // The module is already dead; there is nothing left to release.
      }
    }
  }

  async chat({ messages, tools, signal, onToken }) {
    const engine = await this.init();
    if (signal && signal.aborted) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    }
    // This model rejects ChatCompletionRequest.tools, so tools are never
    // passed to the engine. With tools, the schemas and call format go
    // into the system prompt instead (see buildManualToolPrompt), and the
    // text reply is parsed back into tool calls below.
    const hasTools = Array.isArray(tools) && tools.length > 0;
    const normalized = normalizeWebllmHistory(messages);
    const withTools = hasTools ? buildManualToolPrompt(normalized, tools) : normalized;
    const requestMessages = compactWebllmMessages(withTools);
    const promptChars = messageChars(requestMessages);
    let content = '';
    const toolCalls = new Map();
    try {
      const stream = await engine.chat.completions.create({
        messages: requestMessages,
        stream: true,
        temperature: 0.2,
        max_tokens: webllmMaxTokens(promptChars),
      });
      for await (const chunk of stream) {
        if (signal && signal.aborted) {
          if (typeof engine.interruptGenerate === 'function') {
            try { await engine.interruptGenerate(); } catch { /* generation may already have stopped */ }
          }
          const err = new Error('Aborted');
          err.name = 'AbortError';
          throw err;
        }
        const delta = chunk && chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
        if (!delta) continue;
        if (typeof delta.content === 'string' && delta.content) {
          content += delta.content;
          if (onToken) onToken(delta.content);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const prev = toolCalls.get(idx) || { id: '', name: '', arguments: '' };
            if (tc.id) prev.id = tc.id;
            if (tc.function) {
              if (tc.function.name) prev.name += tc.function.name;
              if (tc.function.arguments) prev.arguments += tc.function.arguments;
            }
            toolCalls.set(idx, prev);
          }
        }
      }
    } catch (err) {
      // A visitor cancel is not an engine failure: keep the engine.
      if (err && err.name === 'AbortError') throw err;
      if (err && typeof err.message === 'string' && WEBLLM_CONTEXT_ERROR.test(err.message)) {
        throw new EngineError(
          `The on-device prompt was too large for the model window (${promptChars} characters after compaction). Try a shorter claim, or use a BYOK router instead.`,
          'webllm-context-exceeded',
        );
      }
      if (err && typeof err.message === 'string' && WEBLLM_FATAL_ERROR.test(err.message)) {
        await this.resetAfterEngineLoss();
        throw new EngineError(
          `${WEBLLM_ENGINE_LOST_MESSAGE} The prompt was ${promptChars} characters.`,
          'webllm-engine-lost',
        );
      }
      throw err;
    }
    const calls = [...toolCalls.values()]
      .filter((tc) => tc.name)
      .map((tc, i) => ({ id: tc.id || `call_${i}`, name: tc.name, arguments: tc.arguments || '{}' }));
    if (!hasTools) return { content, toolCalls: calls };
    const toolNames = tools
      .map((t) => t && t.function && t.function.name)
      .filter((n) => typeof n === 'string' && n);
    const parsed = parseManualToolCalls(content, toolNames);
    // Merge defensively: native delta.tool_calls cannot occur without a
    // tools parameter, but if they ever do, keep them and dedupe by name
    // and arguments so no call is dispatched twice.
    const seen = new Set(calls.map((c) => `${c.name}\n${c.arguments}`));
    for (const tc of parsed.toolCalls) {
      if (!seen.has(`${tc.name}\n${tc.arguments}`)) {
        seen.add(`${tc.name}\n${tc.arguments}`);
        calls.push(tc);
      }
    }
    return { content: parsed.content, toolCalls: calls };
  }
}
