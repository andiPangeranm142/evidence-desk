/**
 * Actions Evidence Desk shares with other agent sites through its bridge.
 *
 * All actions are the same read-only snapshot and evidence tools the site's own page
 * uses (js/site-actions.js), with the same names and inputs, so the
 * network's instructions fit local and cross-site calls alike. The data is
 * the public news snapshot, so any caller origin may use them. Nothing
 * here reads visitor data, keys, or page state.
 */
import { createSiteActions } from '../js/site-actions.js';

export function registerActions(actions) {
  const snapshotUrl = new URL('../data/news-snapshot.json', import.meta.url).href;
  for (const action of createSiteActions({ snapshotUrl })) {
    actions.register({
      name: action.name,
      description: action.description,
      effect: 'read',
      availability: 'bridge',
      callerOrigins: ['*'],
      inputSchema: {
        ...action.parameters,
        additionalProperties: false,
      },
      execute: (args) => action.handler(args || {}),
    });
  }
}
