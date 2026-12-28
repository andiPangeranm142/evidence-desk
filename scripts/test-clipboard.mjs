import assert from 'node:assert/strict';
import { copyText } from '../js/clipboard.js';

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok - ${name}`);
};

function fakeDocument(execResult = true) {
  const areas = [];
  return {
    areas,
    body: {
      appendChild(area) {
        area.attached = true;
        areas.push(area);
      },
    },
    createElement(tag) {
      assert.equal(tag, 'textarea');
      return {
        value: '',
        style: {},
        attached: false,
        removed: false,
        setAttribute(name, value) {
          this[name] = value;
        },
        select() {
          this.selected = true;
        },
        setSelectionRange(start, end) {
          this.selection = [start, end];
        },
        remove() {
          this.removed = true;
        },
      };
    },
    execCommand(command) {
      assert.equal(command, 'copy');
      return execResult;
    },
  };
}

await check('async clipboard API receives the exact text', async () => {
  const writes = [];
  const documentObject = fakeDocument();
  await copyText('evidence brief', {
    navigatorObject: { clipboard: { writeText: async (text) => writes.push(text) } },
    documentObject,
  });
  assert.deepEqual(writes, ['evidence brief']);
  assert.equal(documentObject.areas.length, 0);
});

await check('rejected async clipboard falls back to textarea copy', async () => {
  const documentObject = fakeDocument(true);
  await copyText('share link', {
    navigatorObject: { clipboard: { writeText: async () => { throw new Error('denied'); } } },
    documentObject,
  });
  assert.equal(documentObject.areas[0].value, 'share link');
  assert.deepEqual(documentObject.areas[0].selection, [0, 'share link'.length]);
  assert.equal(documentObject.areas[0].removed, true);
});

await check('missing async clipboard uses textarea copy', async () => {
  const documentObject = fakeDocument(true);
  await copyText('receipt', { navigatorObject: {}, documentObject });
  assert.equal(documentObject.areas[0].value, 'receipt');
  assert.equal(documentObject.areas[0].removed, true);
});

await check('failed fallback rejects instead of reporting success', async () => {
  const documentObject = fakeDocument(false);
  await assert.rejects(
    copyText('snippet', { navigatorObject: {}, documentObject }),
    /clipboard unavailable/,
  );
  assert.equal(documentObject.areas[0].removed, true);
});

await check('no clipboard path rejects', async () => {
  await assert.rejects(
    copyText('brief', { navigatorObject: {}, documentObject: null }),
    /clipboard unavailable/,
  );
});

console.log(`\nclipboard: ${passed} passed, 0 failed`);
