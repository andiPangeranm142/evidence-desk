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

import { WebLLMClient, parseManualToolCalls } from '../js/llm.js';

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  ok — ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  FAIL — ${name}${detail ? ` (${detail})` : ''}`);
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
