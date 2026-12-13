#!/usr/bin/env node
/**
 * Offline tests for manual function calling in WebLLMClient (js/llm.js).
 *
 * Qwen2.5-1.5B-Instruct (web-llm 0.2.79) rejects ChatCompletionRequest.tools,
 * so WebLLMClient never passes `tools` to the engine: the schemas and call
 * format go into the system prompt instead, and the text reply is parsed
 * back into { content, toolCalls }.
 *
 * No WebGPU, no CDN, no API key: a fake engine object is injected into the
 * client (init() returns a preset engine without touching the network), and
 * its chat.completions.create yields scripted streamed delta chunks.
 *
 * Run: node scripts/test-webllm-manual-tools.mjs
 * Exit code 0 when every check passes.
 */

import { WebLLMClient, parseManualToolCalls, WEBLLM_CHAT_OPTS, WEBLLM_MAX_TOKENS, WEBLLM_PROMPT_CHAR_BUDGET } from '../js/llm.js';

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  ok - ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  FAIL - ${name}${detail ? ` (${detail})` : ''}`);
  }
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'website_search_news_snapshot',
      description: 'Search the recent news snapshot.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'source_finder',
      description: 'Find news sources for a claim.',
      parameters: { type: 'object', properties: { claim: { type: 'string' } }, required: ['claim'] },
    },
  },
];

/** Fake WebLLM engine: records the create() request, streams scripted text. */
function fakeEngine(chunks, capture) {
  return {
    chat: {
      completions: {
        create: async (req) => {
          if (capture) capture.request = req;
          return (async function* () {
            for (const text of chunks) {
              yield { choices: [{ delta: { content: text } }] };
            }
          })();
        },
      },
    },
  };
}

function makeClient(engine) {
  const client = new WebLLMClient();
  client.engine = engine; // init() returns a preset engine without the CDN.
  return client;
}

const MESSAGES = [
  { role: 'system', content: 'You are the front desk coordinator. Call source_finder for the claim.' },
  { role: 'user', content: 'Is the fusion breakthrough real?' },
];

async function main() {
  console.log('\n[1] <tool_call> block yields the correct toolCalls (streamed in pieces)');

  {
    const capture = {};
    const chunks = [
      'I will search the snapshot.\n<tool_call>\n{"name": "website_search_news_snapshot", ',
      '"arguments": {"query": "fusion breakthrough", "limit": 5}}\n</tool_call>',
    ];
    const client = makeClient(fakeEngine(chunks, capture));
    const result = await client.chat({ messages: MESSAGES, tools: TOOLS });
    check('one tool call parsed', result.toolCalls.length === 1, JSON.stringify(result.toolCalls));
    check('tool name is right', result.toolCalls[0] && result.toolCalls[0].name === 'website_search_news_snapshot');
    check(
      'arguments parse to the requested query',
      result.toolCalls[0] && JSON.parse(result.toolCalls[0].arguments).query === 'fusion breakthrough',
    );
    check('arguments is a JSON string', typeof (result.toolCalls[0] || {}).arguments === 'string');
    check('call has an id', Boolean(result.toolCalls[0] && result.toolCalls[0].id));
    check('content keeps the prose, drops the markup', result.content === 'I will search the snapshot.');
    check('tools never passed to the engine', capture.request.tools === undefined, JSON.stringify(Object.keys(capture.request)));
    check('temperature stays 0.2', capture.request.temperature === 0.2);
    check('output capped per call', capture.request.max_tokens === WEBLLM_MAX_TOKENS, String(capture.request.max_tokens));
    check('streaming stays on', capture.request.stream === true);
    const system = capture.request.messages.find((m) => m.role === 'system').content;
    check('system prompt carries the <tools> block', system.includes('<tools>') && system.includes('website_search_news_snapshot'));
    check('system prompt carries the <tool_call> format', system.includes('<tool_call>'));
    check('original agent instructions kept', system.includes('front desk coordinator'));
    check('caller messages not mutated', MESSAGES[0].content === 'You are the front desk coordinator. Call source_finder for the claim.');
  }

  console.log('\n[2] fenced-JSON tool call yields the correct toolCalls');
  {
    const capture = {};
    const chunks = [
      '```json\n{"name": "source_finder", "arguments": {"claim": "fusion breakthrough"}}\n```',
    ];
    const client = makeClient(fakeEngine(chunks, capture));
    const result = await client.chat({ messages: MESSAGES, tools: TOOLS });
    check('one tool call parsed from the fence', result.toolCalls.length === 1);
    check('fenced call name is right', result.toolCalls[0] && result.toolCalls[0].name === 'source_finder');
    check(
      'fenced call arguments parse',
      result.toolCalls[0] && JSON.parse(result.toolCalls[0].arguments).claim === 'fusion breakthrough',
    );
    check('fence removed from content', result.content === '');
    check('tools never passed to the engine (fenced case)', capture.request.tools === undefined);
  }

  console.log('\n[3] verdict JSON in a fence is not mistaken for a tool call');
  {
    const verdict = '```json\n{"verdict": "supported", "confidence": 0.85, "summary": "Two outlets agree."}\n```';
    const client = makeClient(fakeEngine([verdict], {}));
    const result = await client.chat({ messages: MESSAGES, tools: TOOLS });
    check('verdict fence yields zero tool calls', result.toolCalls.length === 0);
    check('verdict JSON stays in the content', result.content.includes('"verdict": "supported"'));
  }

  console.log('\n[4] plain-text reply yields content with zero toolCalls');
  {
    const client = makeClient(fakeEngine(['The claim is supported by two independent outlets.'], {}));
    const result = await client.chat({ messages: MESSAGES, tools: TOOLS });
    check('plain text yields zero tool calls', result.toolCalls.length === 0);
    check(
      'plain text content returned whole',
      result.content === 'The claim is supported by two independent outlets.',
    );
  }

  console.log('\n[5] malformed JSON and unknown tools degrade to content, never crash');
  {
    const client = makeClient(fakeEngine([
      'Let me check.\n<tool_call>{"name": "website_search_news_snapshot", "arguments": {broken json</tool_call>',
    ], {}));
    const result = await client.chat({ messages: MESSAGES, tools: TOOLS });
    check('malformed JSON yields zero tool calls', result.toolCalls.length === 0);
    check('malformed block stripped, prose kept', result.content === 'Let me check.');
  }
  {
    const client = makeClient(fakeEngine([
      '<tool_call>{"name": "no_such_tool", "arguments": {"x": 1}}</tool_call>Done.',
    ], {}));
    const result = await client.chat({ messages: MESSAGES, tools: TOOLS });
    check('unknown tool name yields zero tool calls', result.toolCalls.length === 0);
    check('unknown call stripped from content', result.content === 'Done.');
  }
  {
    const client = makeClient(fakeEngine([
      '<tool_call>{"name": "source_finder", "arguments": "{\\"claim\\": \\"x\\"}"}</tool_call>',
    ], {}));
    const result = await client.chat({ messages: MESSAGES, tools: TOOLS });
    check('arguments given as a JSON string are accepted', result.toolCalls.length === 1);
    check(
      'string arguments still parse',
      result.toolCalls[0] && JSON.parse(result.toolCalls[0].arguments).claim === 'x',
    );
  }
  {
    // Direct parser check: unclosed tag and random prose never throw.
    const parsed = parseManualToolCalls('thinking out loud <tool_call>{"name": "source_finder"', ['source_finder']);
    check('unclosed tag never throws, zero calls', parsed.toolCalls.length === 0);
    check('unclosed tag prose kept', parsed.content.includes('thinking out loud'));
  }

  console.log('\n[6] multiple tool calls in one reply, duplicates collapsed');
  {
    const client = makeClient(fakeEngine([
      '<tool_call>{"name": "source_finder", "arguments": {"claim": "a"}}</tool_call>\n'
      + '<tool_call>{"name": "website_search_news_snapshot", "arguments": {"query": "a"}}</tool_call>\n'
      + '<tool_call>{"name": "source_finder", "arguments": {"claim": "a"}}</tool_call>',
    ], {}));
    const result = await client.chat({ messages: MESSAGES, tools: TOOLS });
    check('two distinct calls parsed', result.toolCalls.length === 2, JSON.stringify(result.toolCalls));
    check('duplicate call collapsed', new Set(result.toolCalls.map((c) => c.name)).size === 2);
  }

  console.log('\n[7] no-tools call behaves exactly as before');
  {
    const capture = {};
    const client = makeClient(fakeEngine(['Just an answer, no functions here.'], capture));
    const result = await client.chat({ messages: MESSAGES });
    check('no-tools reply is plain content', result.content === 'Just an answer, no functions here.');
    check('no-tools reply has zero tool calls', result.toolCalls.length === 0);
    check('no-tools request carries no tools key', capture.request.tools === undefined);
    check(
      'no-tools request leaves the system prompt alone',
      capture.request.messages[0].content === MESSAGES[0].content,
    );
  }

  console.log('\n[8] abort signal is still honoured');
  {
    const controller = new AbortController();
    controller.abort();
    const client = makeClient(fakeEngine(['never streamed'], {}));
    let errName = '';
    try {
      await client.chat({ messages: MESSAGES, tools: TOOLS, signal: controller.signal });
    } catch (err) {
      errName = err && err.name;
    }
    check('aborted signal throws AbortError before the call', errName === 'AbortError', errName);
  }

  console.log('\n[9] init passes the small context window to the engine factory');
  {
    const seen = {};
    const engine = fakeEngine(['ok'], {});
    const client = new WebLLMClient({
      createEngine: async (model, config, chatOpts) => {
        seen.model = model;
        seen.config = config;
        seen.chatOpts = chatOpts;
        return engine;
      },
    });
    const loaded = await client.init();
    check('init returns the created engine', loaded === engine);
    check('context window is 4096, not the packaged 32768',
      seen.chatOpts && seen.chatOpts.context_window_size === 4096, JSON.stringify(seen.chatOpts));
    check('chatOpts constant matches', WEBLLM_CHAT_OPTS.context_window_size === 4096);
    check('progress callback is wired through', seen.config && typeof seen.config.initProgressCallback === 'function');
    check('second init reuses the loaded engine', (await client.init()) === engine);
  }

  console.log('\n[10] a dead engine is forgotten, so the next call reloads from cache');
  {
    let unloadCalls = 0;
    const dead = {
      unload: async () => { unloadCalls += 1; },
      chat: {
        completions: {
          create: async () => { throw new Error('Program terminated with exit(1)'); },
        },
      },
    };
    const good = fakeEngine(['recovered'], {});
    let loads = 0;
    const client = new WebLLMClient({
      createEngine: async () => {
        loads += 1;
        return loads === 1 ? dead : good;
      },
    });
    await client.init();
    let errCode = '';
    let errMessage = '';
    try {
      await client.chat({ messages: MESSAGES, tools: TOOLS });
    } catch (err) {
      errCode = err && err.code;
      errMessage = err && err.message;
    }
    check('fatal crash becomes webllm-engine-lost', errCode === 'webllm-engine-lost', errCode);
    check('error message is honest, not a raw WASM dump', errMessage.includes('ran out of memory'), errMessage);
    check('dead engine was unloaded', unloadCalls === 1, String(unloadCalls));
    check('client forgot the dead engine', client.engine === null && client.initPromise === null);
    const result = await client.chat({ messages: MESSAGES, tools: TOOLS });
    check('next call reloads and succeeds', result.content === 'recovered' && loads === 2, `loads=${loads}`);
  }
  {
    // The second error in the real-device video: every call after the
    // crash just repeats "Module has already been disposed".
    const dead = {
      unload: async () => {},
      chat: {
        completions: {
          create: async () => { throw new Error('Module has already been disposed'); },
        },
      },
    };
    const client = new WebLLMClient({ createEngine: async () => dead });
    await client.init();
    let errCode = '';
    try {
      await client.chat({ messages: MESSAGES });
    } catch (err) {
      errCode = err && err.code;
    }
    check('"disposed" is also treated as engine loss', errCode === 'webllm-engine-lost', errCode);
    check('disposed engine forgotten too', client.engine === null);
  }

  console.log('\n[11] a plain error keeps the engine for the next call');
  {
    let unloadCalls = 0;
    const flaky = {
      unload: async () => { unloadCalls += 1; },
      chat: {
        completions: {
          create: async () => { throw new Error('transient wobble'); },
        },
      },
    };
    const client = makeClient(flaky);
    let errMessage = '';
    try {
      await client.chat({ messages: MESSAGES });
    } catch (err) {
      errMessage = err && err.message;
    }
    check('plain error passes through unchanged', errMessage === 'transient wobble', errMessage);
    check('engine is kept after a plain error', client.engine === flaky);
    check('unload never runs for a plain error', unloadCalls === 0);
  }

  console.log('\n[12] multi-turn tool history is rewritten for Qwen and budgeted');
  {
    const capture = {};
    const history = [
      { role: 'system', content: 'Coordinator instructions.' },
      { role: 'user', content: 'Check this claim.' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'source_finder', arguments: '{"claim":"x"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'OLD '.repeat(2500) },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'source_finder', arguments: '{"claim":"y"}' } }] },
      { role: 'tool', tool_call_id: 'c2', content: 'LATEST RESULT '.repeat(300) },
    ];
    const client = makeClient(fakeEngine(['Done.'], capture));
    await client.chat({ messages: history, tools: TOOLS });
    const sent = capture.request.messages;
    const total = sent.reduce((n, m) => n + String(m.content || '').length, 0);
    check('no role tool reaches WebLLM', sent.every((m) => m.role !== 'tool'));
    check('no tool_calls key reaches WebLLM', sent.every((m) => !('tool_calls' in m)));
    check('assistant call becomes Qwen tool_call text', sent.some((m) => String(m.content).includes('<tool_call>') && String(m.content).includes('source_finder')));
    check('tool result becomes tool_response text', sent.some((m) => String(m.content).includes('<tool_response>')));
    check('prompt fits the character budget', total <= WEBLLM_PROMPT_CHAR_BUDGET, String(total));
    check('latest tool result is preserved', sent.some((m) => String(m.content).includes('LATEST RESULT')));
    check('max_tokens shrinks for a large prompt', capture.request.max_tokens < WEBLLM_MAX_TOKENS, String(capture.request.max_tokens));
    check('caller history not mutated', history[3].role === 'tool' && history[2].tool_calls.length === 1);
  }

  console.log('\n[13] abort interrupts generation and context errors are honest');
  {
    let interrupted = 0;
    const engine = {
      interruptGenerate: async () => { interrupted += 1; },
      chat: { completions: { create: async () => (async function* () {
        yield { choices: [{ delta: { content: 'first' } }] };
        yield { choices: [{ delta: { content: 'second' } }] };
      })() } },
    };
    const controller = new AbortController();
    const client = makeClient(engine);
    let errName = '';
    try {
      await client.chat({ messages: MESSAGES, tools: TOOLS, signal: controller.signal, onToken: () => controller.abort() });
    } catch (err) { errName = err.name; }
    check('mid-stream abort throws AbortError', errName === 'AbortError');
    check('mid-stream abort interrupts generation', interrupted === 1);
    check('abort keeps the engine', client.engine === engine);
  }
  {
    const engine = { chat: { completions: { create: async () => { throw new Error('ContextWindowSizeExceededError: Prompt tokens exceed context window'); } } } };
    const client = makeClient(engine);
    let caught = null;
    try { await client.chat({ messages: MESSAGES, tools: TOOLS }); } catch (err) { caught = err; }
    check('context overflow gets a stable code', caught && caught.code === 'webllm-context-exceeded');
    check('context overflow message carries prompt size', caught && /characters/.test(caught.message), caught && caught.message);
  }
  {
    const engine = { unload: async () => {}, chat: { completions: { create: async () => { throw new Error('Out of memory: allocation failed'); } } } };
    const client = makeClient(engine);
    let caught = null;
    try { await client.chat({ messages: MESSAGES, tools: TOOLS }); } catch (err) { caught = err; }
    check('out of memory is treated as engine loss', caught && caught.code === 'webllm-engine-lost');
    check('engine loss message carries prompt size', caught && /characters/.test(caught.message), caught && caught.message);
  }

  console.log(`\n${passed} passed, ${failed} failed.`);
  if (failed) {
    console.log(`Failures: ${failures.join(', ')}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`Test harness error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
});
