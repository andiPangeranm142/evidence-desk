/**
 * Action bridge server for Evidence Desk (original implementation).
 *
 * A calling agent site loads bridge/action-bridge.html in a hidden frame
 * before running this site's network. This page announces readiness, takes
 * the caller's MessageChannel port, serves the catalog of shared actions,
 * and executes shared reads on this origin. Only actions registered by
 * bridge-actions.js with availability "bridge" and a callerOrigins entry
 * matching the caller (or "*") are exposed. All shared actions here are
 * reads over public data; writes are refused outright.
 */

const PROTOCOL = 'nsdeploy-actions-v1';

function validateArgs(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('Action arguments must be an object.');
  }
  const properties = schema.properties || {};
  for (const key of Object.keys(args)) {
    if (!(key in properties)) throw new Error(`Unknown argument: ${key}.`);
  }
  for (const key of schema.required || []) {
    if (!(key in args)) throw new Error(`Missing argument: ${key}.`);
  }
  for (const [key, value] of Object.entries(args)) {
    const rule = properties[key] || {};
    if (rule.type === 'string') {
      if (typeof value !== 'string' || value.length > 500) {
        throw new Error(`Argument ${key} must be a short string.`);
      }
    } else if (rule.type === 'integer') {
      if (!Number.isInteger(value)) throw new Error(`Argument ${key} must be an integer.`);
      if (rule.minimum !== undefined && value < rule.minimum) {
        throw new Error(`Argument ${key} is below its minimum.`);
      }
      if (rule.maximum !== undefined && value > rule.maximum) {
        throw new Error(`Argument ${key} is above its maximum.`);
      }
    }
  }
}

async function loadSharedActions() {
  const manifestUrl = new URL('./agent-manifest.json', import.meta.url);
  const response = await fetch(manifestUrl);
  if (!response.ok) throw new Error('Cannot load the bridge manifest.');
  const manifest = await response.json();
  if (!manifest.actions || manifest.actions.version !== 1 || !manifest.actions.module) {
    throw new Error('The bridge manifest declares no action module.');
  }
  const moduleUrl = new URL(manifest.actions.module, manifestUrl);
  if (moduleUrl.origin !== location.origin) {
    throw new Error('The bridge action module must be same-origin.');
  }
  const module = await import(moduleUrl.href);
  if (typeof module.registerActions !== 'function') {
    throw new Error('The bridge action module must export registerActions.');
  }
  const registered = [];
  module.registerActions({ register: (definition) => registered.push(definition) });
  return registered.filter(
    (entry) => entry && entry.availability === 'bridge' && entry.effect === 'read',
  );
}

async function serve() {
  const shared = await loadSharedActions();
  const peer = window.opener || (window.parent !== window ? window.parent : null);
  if (!peer) {
    document.body.textContent = 'Open this page through an agent action.';
    return;
  }
  let connected = false;
  const announce = () => {
    if (!connected) peer.postMessage({ protocol: PROTOCOL, type: 'ready' }, '*');
  };
  const interval = setInterval(announce, 250);
  announce();
  window.addEventListener('pagehide', () => clearInterval(interval), { once: true });
  window.addEventListener('message', (event) => {
    if (
      connected ||
      event.source !== peer ||
      event.origin === 'null' ||
      !event.data ||
      event.data.protocol !== PROTOCOL ||
      event.data.type !== 'connect' ||
      event.ports.length !== 1
    ) {
      return;
    }
    connected = true;
    clearInterval(interval);
    const caller = event.origin;
    const allowed = shared.filter(
      (entry) =>
        Array.isArray(entry.callerOrigins) &&
        (entry.callerOrigins.includes(caller) || entry.callerOrigins.includes('*')),
    );
    const port = event.ports[0];
    const seenRequestIds = new Set();
    let busy = false;
    port.onmessage = async ({ data }) => {
      const id = data && data.id;
      if (!Number.isSafeInteger(id)) return;
      try {
        if (data.type === 'catalog') {
          const value = allowed.map(({ name, description, inputSchema, effect, availability }) => ({
            name,
            description,
            inputSchema,
            effect,
            availability,
          }));
          port.postMessage({ id, ok: true, value });
          return;
        }
        if (data.type !== 'execute' || busy) {
          throw new Error('Invalid or concurrent action request.');
        }
        const entry = allowed.find((candidate) => candidate.name === data.name);
        if (!entry) throw new Error('Action is not exposed to this caller.');
        if (
          typeof data.requestId !== 'string' ||
          data.requestId.length > 200 ||
          seenRequestIds.has(data.requestId)
        ) {
          throw new Error('Invalid or repeated request ID.');
        }
        validateArgs(entry.inputSchema || {}, data.args || {});
        busy = true;
        try {
          seenRequestIds.add(data.requestId);
          const value = await entry.execute(data.args || {}, {
            requestId: data.requestId,
            callerOrigin: caller,
          });
          port.postMessage({ id, ok: true, value });
        } finally {
          busy = false;
        }
      } catch (error) {
        port.postMessage({ id, ok: false, error: String((error && error.message) || error) });
      }
    };
    port.start();
  });
}

serve().catch((error) => {
  document.body.textContent = `Action bridge error: ${error.message}`;
});
