/**
 * Copy text with the async Clipboard API first, then a textarea fallback.
 * Resolves only after a copy path reports success.
 */
export async function copyText(text, {
  navigatorObject = globalThis.navigator,
  documentObject = globalThis.document,
} = {}) {
  if (navigatorObject?.clipboard?.writeText) {
    try {
      await navigatorObject.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to the selection-based copy path.
    }
  }

  if (!documentObject?.body || !documentObject.createElement) {
    throw new Error('clipboard unavailable');
  }

  const area = documentObject.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  documentObject.body.appendChild(area);
  try {
    area.select();
    area.setSelectionRange(0, area.value.length);
    if (!documentObject.execCommand?.('copy')) {
      throw new Error('clipboard unavailable');
    }
  } finally {
    area.remove();
  }
}
