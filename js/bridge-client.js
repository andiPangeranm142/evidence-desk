/**
 * Cross-site action bridge client.
 *
 * A peer network runs in this page on the visitor's model. Its own site
 * actions do not travel with the network definition: the peer publishes a
 * bridge page, and the caller loads that page in a hidden frame after the
 * visitor approves contact with the peer origin. The bridge announces
 * readiness, receives a MessageChannel port, serves the catalog it shares
 * with this caller, and executes shared actions on the peer origin.
 *
 * This client is deliberately read-only. It offers no write flow, sends no
 * API key, and accepts messages only from the exact frame and origin it
 * opened. Catalog filtering lives here too: an action is usable only when
 * the peer manifest names it in actions.agentTools, the bridge catalog
 * returns it to this caller, its availability is "bridge", and its effect
 * is "read".
 */

const PROTOCOL = 'nsdeploy-actions-v1';
// A peer bridge may load a full runtime module graph before it announces
// readiness. Ten seconds is too tight on a slow connection; thirty is still
// a hard bound and keeps a dead bridge from hanging the run.
export const BRIDGE_CONNECT_TIMEOUT_MS = 30000;

function isLoopback(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

export function normalizeBridgeCatalog(catalog, agentTools) {
  const allowed = new Set(Array.isArray(agentTools) ? agentTools : []);
  if (!Array.isArray(catalog)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of catalog) {
    if (!entry || typeof entry.name !== 'string' || !entry.name) continue;
    if (!allowed.has(entry.name) || seen.has(entry.name)) continue;
    if (entry.availability !== 'bridge' || entry.effect !== 'read') continue;
    seen.add(entry.name);
    const schema = entry.inputSchema || entry.parameters || { type: 'object', properties: {} };
    out.push({
      name: entry.name,
      description: typeof entry.description === 'string' && entry.description
        ? entry.description
        : `Run the peer site action ${entry.name}.`,
      effect: 'read',
      availability: 'bridge',
      inputSchema: schema && typeof schema === 'object' && !Array.isArray(schema)
        ? schema
        : { type: 'object', properties: {} },
    });
  }
  return out;
}

export async function connectBridge({
  bridgeUrl,
  origin,
  agentTools = [],
  timeoutMs = BRIDGE_CONNECT_TIMEOUT_MS,
  executeTimeoutMs = 30000,
  documentRef = typeof document !== 'undefined' ? document : null,
  windowRef = typeof window !== 'undefined' ? window : null,
  MessageChannelRef = typeof MessageChannel !== 'undefined' ? MessageChannel : null,
} = {}) {
  const url = new URL(bridgeUrl);
  if (url.origin !== origin) throw new Error('The peer bridge is not on the peer origin.');
  if (url.protocol !== 'https:' && !isLoopback(url.hostname)) {
    throw new Error('The peer bridge must use HTTPS.');
  }
  if (!documentRef || !windowRef || !MessageChannelRef) {
    throw new Error('This browser cannot open a peer action bridge.');
  }

  const iframe = documentRef.createElement('iframe');
  iframe.hidden = true;
  iframe.title = 'Peer action bridge';
  iframe.setAttribute('aria-hidden', 'true');
  iframe.src = url.href;

  let port = null;
  let nextId = 0;
  let requestCounter = 0;
  let closed = false;
  const pending = new Map();

  const close = () => {
    if (closed) return;
    closed = true;
    windowRef.removeEventListener('message', onReady);
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('The peer action bridge closed.'));
    }
    pending.clear();
    try { if (port) port.close(); } catch { /* already closed */ }
    try { iframe.remove(); } catch { /* already removed */ }
  };

  const request = (message, limitMs) => new Promise((resolve, reject) => {
    if (closed || !port) {
      reject(new Error('The peer action bridge is not connected.'));
      return;
    }
    nextId += 1;
    const id = nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('The peer action bridge did not answer in time.'));
    }, limitMs);
    pending.set(id, { resolve, reject, timer });
    port.postMessage({ id, ...message });
  });

  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const readyTimer = setTimeout(() => {
    rejectReady(new Error('The peer action bridge did not answer in time.'));
    close();
  }, timeoutMs);

  function onReady(event) {
    if (
      closed
      || event.source !== iframe.contentWindow
      || event.origin !== origin
      || !event.data
      || event.data.protocol !== PROTOCOL
      || event.data.type !== 'ready'
    ) return;
    windowRef.removeEventListener('message', onReady);
    const channel = new MessageChannelRef();
    port = channel.port1;
    port.onmessage = ({ data }) => {
      if (!data || !Number.isSafeInteger(data.id)) return;
      const waiter = pending.get(data.id);
      if (!waiter) return;
      pending.delete(data.id);
      clearTimeout(waiter.timer);
      if (data.ok) waiter.resolve(data.value);
      else waiter.reject(new Error(typeof data.error === 'string' ? data.error : 'The peer action failed.'));
    };
    if (typeof port.start === 'function') port.start();
    iframe.contentWindow.postMessage(
      { protocol: PROTOCOL, type: 'connect' },
      origin,
      [channel.port2],
    );
    clearTimeout(readyTimer);
    resolveReady();
  }

  windowRef.addEventListener('message', onReady);
  documentRef.body.appendChild(iframe);

  try {
    await ready;
    const rawCatalog = await request({ type: 'catalog' }, timeoutMs);
    const catalog = normalizeBridgeCatalog(rawCatalog, agentTools);
    return {
      catalog,
      async execute(name, args) {
        if (!catalog.some((entry) => entry.name === name)) {
          throw new Error(`Peer action "${name}" is not shared with this site.`);
        }
        requestCounter += 1;
        const requestId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `evidence-desk-${Date.now()}-${requestCounter}`;
        return request(
          { type: 'execute', name, args: args || {}, requestId },
          executeTimeoutMs,
        );
      },
      close,
    };
  } catch (err) {
    close();
    throw err;
  }
}
