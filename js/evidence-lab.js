/**
 * Deterministic evidence tools shared by the page, site actions, bridge,
 * benchmark script, and offline tests.
 *
 * The stance labels in this module are lexical signals over a headline or
 * snippet. They help a reader inspect agreement and conflict before a model
 * runs, but they are not a verdict and they do not read the full article.
 */

import { hostOf, matchCitation, searchItems, stem, tokenize } from './coverage.js';

const NEGATION = /\b(no|not|never|none|neither|nor|without|denies|denied|deny|refuses|refused|fails|failed)\b|n't\b/i;
const MODAL = /\b(?:may|might|could|would|will|shall)\b|\b(?:plans?|planned|proposes?|proposed|considering|expected|likely|aims?|seeks?|set to|due to|scheduled to)\b/i;
const QUESTION = /\?\s*$|^\s*(?:will|would|could|should|can|is|are|was|were|has|have|did|does|do)\b/i;
const APPROXIMATE = /\b(?:about|around|roughly|nearly|almost|approximately|approx\.?|some)\s+(?:\d[\d,.]*|one|two|three|four|five|six|seven|eight|nine|ten)\b/i;
const ACTION_FAMILIES = [
  ['ban', 'banned'], ['allow', 'allowed'], ['approve', 'approved', 'approves'],
  ['reject', 'rejected', 'rejects'], ['release', 'released', 'relea', 'releases'],
  ['publish', 'published'], ['execute', 'executed', 'executes'], ['sentence', 'sentenced'],
  ['convict', 'convicted'], ['acquit', 'acquitted'], ['hold', 'holds', 'held'],
  ['raise', 'raised', 'raises'], ['cut', 'cuts'], ['increase', 'increased', 'increases'],
  ['decrease', 'decreased', 'decreases'], ['rise', 'rises', 'rose'], ['fall', 'falls', 'fell'],
  ['win', 'wins', 'won'], ['lose', 'loses', 'lost'], ['open', 'opened', 'opens'],
  ['close', 'closed', 'closes'], ['start', 'started', 'starts'], ['end', 'ended', 'ends'],
  ['agree', 'agreed', 'agrees'], ['announce', 'announced', 'announces'],
  ['confirm', 'confirmed', 'confirms'], ['deny', 'denied', 'denies'],
  ['reinstate', 'reinstated', 'reinstates'], ['dismiss', 'dismissed'],
  ['destroy', 'destroyed', 'destroys'], ['support', 'supported', 'supports'],
  ['oppose', 'opposed', 'opposes'], ['hire', 'hired'], ['fire', 'fired'],
  ['expand', 'expanded'], ['shrink', 'shrank'], ['launch', 'launched'],
  ['cancel', 'cancelled', 'canceled'], ['delay', 'delayed'], ['sign', 'signed'],
  ['pass', 'passed'], ['fail', 'failed'],
  ['attack', 'attacks', 'attacked', 'strike', 'strikes', 'struck', 'hammer', 'hammers', 'bombard', 'bombards'],
  ['kill', 'kills', 'killed', 'dead', 'death', 'die', 'dies', 'died', 'fatal'],
  ['return', 'returns', 'returned', 'comeback'],
  ['surpass', 'surpasses', 'surpassed', 'top', 'tops', 'topped', 'exceed', 'exceeds', 'exceeded'],
  ['protest', 'protests', 'protested', 'demonstration', 'demonstrations'],
  ['resign', 'resigns', 'resigned', 'quit', 'quits'],
];
function actionFamiliesIn(text) {
  const tokens = new Set(tokenize(text));
  return ACTION_FAMILIES
    .map((family, index) => family.some((term) => tokens.has(stem(term))) ? index : -1)
    .filter((index) => index >= 0);
}
const ANTONYMS = [
  ['rise', 'fall'], ['rises', 'falls'], ['rose', 'fell'], ['rose', 'fall'], ['rise', 'fell'], ['increase', 'decrease'],
  ['increases', 'decreases'], ['increased', 'decreased'], ['expanded', 'shrank'], ['rose', 'dropped'], ['grew', 'shrank'], ['approve', 'reject'], ['approved', 'rejected'],
  ['allow', 'ban'], ['allowed', 'banned'], ['win', 'lose'], ['won', 'lost'],
  ['guilty', 'innocent'], ['convicted', 'acquitted'], ['alive', 'dead'],
  ['open', 'close'], ['opened', 'closed'], ['start', 'end'], ['started', 'ended'],
  ['support', 'oppose'], ['supports', 'opposes'], ['confirm', 'deny'],
  ['confirmed', 'denied'], ['hire', 'fire'], ['hired', 'fired'],
  ['reinstate', 'dismiss'], ['reinstated', 'dismissed'], ['expand', 'shrink'],
  ['higher', 'lower'], ['more', 'less'], ['before', 'after'],
];

function cleanText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function numbersOf(text) {
  // Day-of-month and duration numbers are dates and spans of time, not
  // counts: "Dec 31" and "48-hour" must not read as a rival figure.
  const cleaned = String(text || '')
    .replace(/\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?\b/gi, ' ')
    .replace(/\b\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b/gi, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\s*-\s*(?:hour|day|week|month|year)s?\b/gi, ' ');
  return [...new Set((cleaned.match(/\b\d+(?:[.,]\d+)?%?\b/g) || [])
    .map((n) => n.replace(/,/g, '')))];
}

function datesOf(text) {
  const months = 'January|February|March|April|May|June|July|August|September|October|November|December';
  const found = String(text || '').match(new RegExp(`\\b(?:${months})\\s+\\d{4}\\b|\\b\\d{4}-\\d{2}-\\d{2}\\b|\\b(?:19|20)\\d{2}\\b`, 'gi')) || [];
  return [...new Set(found.map(cleanText))];
}

function monthsOf(text) {
  const months = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  const found = String(text || '').toLowerCase().match(new RegExp(`\\b(?:${months.join('|')})\\b`, 'g')) || [];
  return [...new Set(found)];
}

function numericValues(text) {
  return numbersOf(text).map((n) => Number(n.replace('%', ''))).filter(Number.isFinite);
}

const EACH_SIDE = /\b(?:each|apiece|per side|on each side|both sides)\b/i;
const TOTAL_COUNT = /\b(?:total|in all|combined|altogether)\b/i;
const CUMULATIVE = /\b(?:this week|so far|to date|in total|total number)\b/i;
const TWO_PARTY = /\b(?:exchange|exchanged|swap|swapped|trade|traded|each other|both sides|two sides)\b/i;

function numbersCompatible(claimText, evidenceText) {
  const claim = numericValues(claimText);
  const evidence = numericValues(evidenceText);
  if (!claim.length || !evidence.length) return true;
  const claimEach = EACH_SIDE.test(claimText);
  const evidenceEach = EACH_SIDE.test(evidenceText);
  const claimTotal = TOTAL_COUNT.test(claimText);
  const evidenceTotal = TOTAL_COUNT.test(evidenceText);
  const twoParty = TWO_PARTY.test(claimText) || TWO_PARTY.test(evidenceText);
  // Per-side and total counts describe the same two-party exchange:
  // 350 POWs each is 700 exchanged, and a cumulative weekly total that is
  // a whole multiple of the two-sided figure does not contradict it.
  if (twoParty && claimEach && !evidenceEach
    && claim.some((n) => evidence.some((m) => m === 2 * n
      || (evidenceTotal && CUMULATIVE.test(evidenceText) && m > 2 * n && m % (2 * n) === 0)))) return true;
  if (twoParty && evidenceEach && !claimEach
    && evidence.some((n) => claim.some((m) => m === 2 * n
      || (claimTotal && CUMULATIVE.test(claimText) && m > 2 * n && m % (2 * n) === 0)))) return true;
  // An explicit total equal to the per-side figure is a different count.
  if (twoParty && ((claimEach && evidenceTotal && !evidenceEach)
    || (evidenceEach && claimTotal && !claimEach))) return false;
  if (claim.some((n) => evidence.includes(n))) return true;
  if (!(APPROXIMATE.test(claimText) || APPROXIMATE.test(evidenceText))) return false;
  return claim.some((n) => evidence.some((m) => n > 0 && Math.abs(m - n) / n <= 0.1));
}

// Negation inside an adjunct does not reverse the claimed action:
// "approved without conditions" and "no longer delayed" agree with an
// approval claim, while "did not approve" and "denied" still contradict.
function actionNegated(text) {
  const stripped = String(text || '')
    .replace(/\bwithout\b[^,;.()]*/gi, ' ')
    .replace(/\bno longer\b/gi, ' ')
    .replace(/\bnot only\b/gi, ' ')
    .replace(/\bno doubt\b/gi, ' ');
  return NEGATION.test(stripped);
}

function displayEntities(text) {
  const words = cleanText(text).split(/[^A-Za-zÀ-ÿ0-9'-]+/).filter(Boolean);
  const capitalised = words.filter((w) => /^[A-ZÀ-Þ]/.test(w)).length;
  const titleCase = words.length && capitalised / words.length > 0.6;
  const out = [];
  words.forEach((word, index) => {
    const acronym = /^[A-Z]{2,}$/.test(word);
    const innerCap = /[a-z][A-Z]/.test(word);
    const proper = !titleCase && index > 0 && /^[A-ZÀ-Þ][a-zà-ÿ]{2,}$/.test(word);
    if ((acronym || innerCap || proper) && !out.includes(word)) out.push(word);
  });
  return out;
}

function clauseParts(text) {
  return cleanText(text)
    .replace(/[“”]/g, '"')
    .split(/(?<=[.!?])\s+/)
    .flatMap((sentence) => sentence.split(/\s*;\s*|\s+but\s+|\s+while\s+|\s+although\s+/i))
    .flatMap((part) => {
      // Split a long coordinated clause only when both sides carry enough
      // content to be checked on their own. Short noun phrases stay intact.
      const pieces = part.split(/,\s+and\s+|\s+and\s+(?=[A-Z][a-z]+\s+(?:will|has|have|was|were|is|are|said|announced|approved|rejected|banned|allowed)\b)/);
      return pieces.length > 1 && pieces.every((p) => tokenize(p).length >= 3) ? pieces : [part];
    })
    .map((part) => part.replace(/^["']|["'.!?]+$/g, '').trim())
    .filter((part) => tokenize(part).length >= 3);
}

/**
 * Break a claim into checkable parts without a model. Compound claims split
 * at clause boundaries. A single statement still exposes its named actors,
 * numbers, and dates as separate checks, so a judge can see which detail the
 * coverage does or does not carry.
 */
export function decomposeClaim(claim) {
  const original = cleanText(claim).slice(0, 4000);
  if (!original) return { claim: '', subclaims: [], facets: { entities: [], numbers: [], dates: [], negated: false, modal: false } };
  const clauses = [...new Set(clauseParts(original))].slice(0, 6);
  const entities = displayEntities(original).slice(0, 8);
  const numbers = numbersOf(original);
  const dates = datesOf(original);
  const subclaims = clauses.map((text, index) => ({
    id: `subclaim-${index + 1}`,
    kind: clauses.length > 1 ? 'clause' : 'statement',
    text,
    entities: displayEntities(text).slice(0, 6),
    numbers: numbersOf(text),
    dates: datesOf(text),
    negated: NEGATION.test(text),
    modal: MODAL.test(text),
  }));

  return {
    claim: original,
    subclaims: subclaims.slice(0, 6),
    facets: { entities, numbers, dates, negated: NEGATION.test(original), modal: MODAL.test(original) },
    method: 'Deterministic clause, entity, number, and date extraction. No model ran.',
  };
}

const SYNONYMS = new Map(Object.entries({
  ceasefire: 'ceasefire', truce: 'ceasefire', hammer: 'attack', strike: 'attack', struck: 'attack',
  bombard: 'attack', russian: 'russia', ukrainian: 'ukraine', drc: 'congo', elderly: 'people',
  blaze: 'fire', comeback: 'return', tops: 'surpass', top: 'surpass', exceed: 'surpass',
  surpass: 'surpass', fatal: 'death', dead: 'death', died: 'death', die: 'death',
}));
function canonicalTokens(text) {
  const raw = cleanText(text).toLowerCase();
  const tokens = tokenize(text).map((t) => SYNONYMS.get(t) || t);
  if (/cease[- ]?fire/.test(raw)) tokens.push('ceasefire');
  if (/\bdr congo\b|\bdrc\b|democratic republic of (?:the )?congo/.test(raw)) tokens.push('congo');
  return [...new Set(tokens)];
}
function overlapRatio(claim, evidence) {
  const claimTokens = canonicalTokens(claim);
  if (!claimTokens.length) return { ratio: 0, matched: [], claimTokens };
  const evidenceTokens = new Set(canonicalTokens(evidence));
  const matched = claimTokens.filter((t) => evidenceTokens.has(t));
  return { ratio: matched.length / claimTokens.length, matched, claimTokens };
}

function antonymConflict(claim, evidence) {
  const c = ` ${cleanText(claim).toLowerCase()} `;
  const e = ` ${cleanText(evidence).toLowerCase()} `;
  return ANTONYMS.some(([a, b]) =>
    (new RegExp(`\\b${a}\\b`).test(c) && new RegExp(`\\b${b}\\b`).test(e))
    || (new RegExp(`\\b${b}\\b`).test(c) && new RegExp(`\\b${a}\\b`).test(e)));
}

/**
 * Classify one evidence span against one subclaim. The output names the
 * reason and confidence band so the interface never presents this lexical
 * signal as a fact-check verdict.
 */
export function classifyEvidenceSpan(subclaim, span) {
  const claimText = typeof subclaim === 'string' ? subclaim : subclaim?.text || '';
  const evidenceText = cleanText(span);
  const { ratio, matched } = overlapRatio(claimText, evidenceText);
  const claimNegated = actionNegated(claimText);
  const evidenceNegated = actionNegated(evidenceText);
  const claimNumbers = numbersOf(claimText);
  const evidenceNumbers = numbersOf(evidenceText);
  const numberConflict = claimNumbers.length > 0 && evidenceNumbers.length > 0
    && !numbersCompatible(claimText, evidenceText);
  const claimMonths = monthsOf(claimText);
  const evidenceMonths = monthsOf(evidenceText);
  const monthConflict = claimMonths.length > 0 && evidenceMonths.length > 0
    && !claimMonths.some((m) => evidenceMonths.includes(m));
  const NON_ACTOR_ENTITIES = new Set(['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday','Christmas','Boxing','Day','PM','AM','New','Year']);
  const claimEntities = displayEntities(claimText)
    .filter((entity) => !monthsOf(entity).length && !NON_ACTOR_ENTITIES.has(entity));
  const evidenceTokens = new Set(tokenize(evidenceText));
  const evidenceWords = new Set(cleanText(evidenceText).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const canonicalEvidence = new Set(canonicalTokens(evidenceText));
  const missingEntities = claimEntities.filter((entity) =>
    !canonicalTokens(entity).some((token) => canonicalEvidence.has(token) || evidenceTokens.has(token))
    && !evidenceWords.has(entity.toLowerCase()));
  const evidenceEntities = displayEntities(evidenceText);
  const missingAcronym = missingEntities.some((entity) => /^[A-Z]{2,}$/.test(entity));
  const firstEntitySwapped = claimEntities.length > 0
    && missingEntities.includes(claimEntities[0])
    && evidenceEntities.length > 0
    && !evidenceEntities.includes(claimEntities[0]);
  const entityMismatch = ratio >= 0.3 && claimEntities.length > 0
    && (missingEntities.length === claimEntities.length || missingAcronym || firstEntitySwapped);
  const evidenceQuestion = QUESTION.test(evidenceText) && !QUESTION.test(claimText);
  const evidenceProspective = MODAL.test(evidenceText)
    || /\b(?:tomorrow|next week|next month|next year)\b/i.test(evidenceText)
    || /^[A-Z][^.!?]{0,80}\bto\s+(?:ban|allow|approve|reject|release|publish|open|close|start|end|launch|cancel|delay|sign|raise|cut|increase|decrease)\b/.test(evidenceText);
  const claimProspective = MODAL.test(claimText)
    || /\b(?:tomorrow|next week|next month|next year)\b/i.test(claimText);

  let stance = 'unclear';
  let reason = 'The span shares too little specific wording with the subclaim.';
  if (ratio >= 0.3 && (evidenceQuestion || QUESTION.test(claimText))) {
    reason = 'A question is not evidence that the claimed event did or did not happen.';
  } else if (ratio >= 0.4 && claimNegated !== evidenceNegated
    && !(/\b(?:must|should|ought)\b/i.test(evidenceText) && !/\b(?:must|should|ought)\b/i.test(claimText))) {
    stance = 'contradicting';
    reason = 'The span covers the same subject but reverses its negation.';
  } else if (ratio >= 0.3 && antonymConflict(claimText, evidenceText)) {
    stance = 'contradicting';
    reason = 'The span covers the same subject with an opposing action or direction.';
  } else if (ratio >= 0.45 && (numberConflict || monthConflict)) {
    stance = 'contradicting';
    reason = monthConflict && !numberConflict
      ? 'The span covers the same subject but gives a different month.'
      : 'The span covers the same subject but gives a different number or date.';
  } else if (entityMismatch) {
    reason = `The span does not carry the named actor or detail in the subclaim (${missingEntities.join(', ')}), so a similar action by someone else is not support.`;
  } else if (ratio >= 0.45 && evidenceProspective && !claimProspective) {
    reason = 'The span is prospective or conditional, while the subclaim is stated as settled.';
  } else if (ratio >= 0.45 && actionFamiliesIn(claimText).length
    && !actionFamiliesIn(claimText).some((family) => actionFamiliesIn(evidenceText).includes(family))) {
    reason = 'The span names the same subject but does not carry the claimed action.';
  } else if (ratio >= 0.45) {
    stance = 'supporting';
    reason = 'The span carries the same specific actors, action, or details.';
  } else if (ratio >= 0.38
    && claimEntities.length > 0 && missingEntities.length < claimEntities.length
    && actionFamiliesIn(claimText).some((family) => actionFamiliesIn(evidenceText).includes(family))) {
    stance = 'supporting';
    reason = 'The span carries the same named actor and the same action in different words.';
  } else if (ratio >= 0.3) {
    reason = 'The span is related, but the overlap is not specific enough to call support.';
  }

  return {
    stance,
    reason,
    overlap: Number(ratio.toFixed(3)),
    matchedTerms: matched,
    span: evidenceText,
    signal: 'lexical stance signal, not a verdict',
    facetChecks: {
      entitiesInClaim: claimEntities,
      entitiesMissingFromSpan: missingEntities,
      numbersInClaim: claimNumbers,
      numbersInSpan: evidenceNumbers,
      numberConflict,
      monthsInClaim: claimMonths,
      monthsInSpan: evidenceMonths,
      monthConflict,
      question: evidenceQuestion,
      prospective: evidenceProspective && !claimProspective,
    },
  };
}

function bestSpan(item, subclaimText) {
  const candidates = [
    ['headline', item.title],
    ['snippet', item.snippet],
  ].filter(([, text]) => text)
    .flatMap(([source, text]) => cleanText(text).split(/(?<=[.!?])\s+/)
      .map((span) => ({ source, span: cleanText(span) })))
    .filter(({ span }) => span)
    .map(({ source, span }) => ({ ...classifyEvidenceSpan(subclaimText, span), spanSource: source }));
  if (!candidates.length) {
    return { ...classifyEvidenceSpan(subclaimText, item.title || ''), spanSource: 'headline', mixedSignals: false };
  }
  const decisive = candidates.filter((c) => c.overlap >= 0.45 && c.stance !== 'unclear');
  const supporting = decisive.filter((c) => c.stance === 'supporting')
    .sort((a, b) => b.overlap - a.overlap)[0];
  const contradicting = decisive.filter((c) => c.stance === 'contradicting')
    .sort((a, b) => b.overlap - a.overlap)[0];
  if (supporting && contradicting) {
    return {
      ...contradicting,
      stance: 'unclear',
      reason: 'This item carries both supporting and contradicting lexical signals in different spans, so the desk does not cherry-pick one sentence.',
      contextSpan: supporting.span,
      contextSpanSource: supporting.spanSource,
      mixedSignals: true,
    };
  }
  const ranked = [...candidates].sort((a, b) => {
    const score = (c) => c.overlap
      + (c.stance === 'contradicting' ? 0.04 : c.stance === 'supporting' ? 0.02 : 0)
      + (c.facetChecks.entitiesInClaim.length - c.facetChecks.entitiesMissingFromSpan.length) * 0.01;
    return score(b) - score(a);
  });
  return { ...ranked[0], mixedSignals: false };
}

function independenceKey(item) {
  return hostOf(item.link) || cleanText(item.source).toLowerCase() || 'unknown';
}

/**
 * Build the no-key evidence graph for a claim: subclaims, real snapshot
 * spans, stance signals, and the outlet/domain/story structure that decides
 * whether apparently many sources are actually independent.
 *
 * Count reconciliation is part of the result. Direct search matches are
 * capped per subclaim (12 by default, the same cap as the explorer), then
 * every other member of a detected story touched by those matches is added
 * and labelled as a story member rather than a direct match. That keeps the
 * graph, the story cards, and the matching-coverage panel on the same
 * evidence universe instead of silently dropping a domain such as the ninth
 * outlet on a story. Direct matches beyond the cap that are not recovered
 * through a detected story are counted and named in `reconciliation`.
 */
export function buildEvidenceGraph(snapshot, claim, { perSubclaim = 12 } = {}) {
  const items = snapshot?.items || [];
  const decomposition = decomposeClaim(claim);
  const clusterById = new Map((snapshot?.clusters || []).map((c) => [c.id, c]));
  const nodeMap = new Map();
  const edges = [];
  const addNode = (node) => {
    if (!nodeMap.has(node.id)) nodeMap.set(node.id, node);
    return nodeMap.get(node.id);
  };
  const addEdge = (from, to, kind) => {
    const key = `${from}|${to}|${kind}`;
    if (!edges.some((e) => e.key === key)) edges.push({ key, from, to, kind });
  };

  const subclaims = decomposition.subclaims.map((subclaim) => {
    const query = subclaim.kind === 'statement' || subclaim.kind === 'clause'
      ? subclaim.text
      : `${decomposition.claim} ${subclaim.entities.join(' ')} ${subclaim.numbers.join(' ')} ${subclaim.dates.join(' ')}`;
    const allDirectHits = searchItems(items, query, { limit: Math.max(items.length, 1) });
    const directHits = allDirectHits.slice(0, perSubclaim);
    const touchedStoryIds = [...new Set(directHits.map((h) => h.item.cluster_id).filter(Boolean))];
    const directLinks = new Set(directHits.map((h) => h.item.link));
    const storyMembers = items
      .filter((item) => item.cluster_id && touchedStoryIds.includes(item.cluster_id) && !directLinks.has(item.link))
      .sort((a, b) => (Date.parse(b.published || '') || 0) - (Date.parse(a.published || '') || 0));
    const candidates = [
      ...directHits.map(({ item, score, matched }) => ({
        item, score, matched, inclusion: 'direct-search',
      })),
      ...storyMembers.map((item) => ({
        item, score: null, matched: [], inclusion: 'detected-story',
      })),
    ];
    const evidence = candidates.map(({ item, score, matched, inclusion }) => {
      const domain = independenceKey(item);
      const outlet = item.source || domain;
      const storyId = item.cluster_id || null;
      const span = bestSpan(item, subclaim.text);
      const itemNode = addNode({
        id: `item:${item.link}`, kind: 'item', label: item.title, domain, outlet,
        storyId, link: item.link, published: item.published || '',
      });
      addNode({ id: `domain:${domain}`, kind: 'domain', label: domain });
      addEdge(itemNode.id, `domain:${domain}`, 'published by');
      if (storyId) {
        const story = clusterById.get(storyId);
        addNode({
          id: `story:${storyId}`, kind: 'story', label: story?.title || storyId,
          outlets: story?.outlets?.length || 1,
        });
        addEdge(itemNode.id, `story:${storyId}`, 'same detected story');
        addEdge(`domain:${domain}`, `story:${storyId}`, 'covers');
      }
      return {
        title: item.title,
        link: item.link,
        source: outlet,
        domain,
        published: item.published || '',
        category: item.category || '',
        sourceKind: item.source_kind === 'primary' ? 'primary' : 'news',
        storyId,
        storyOutlets: storyId ? (clusterById.get(storyId)?.outlets?.length || 1) : 1,
        inclusion,
        searchScore: score === null ? null : Number(score.toFixed(3)),
        matchedTerms: matched,
        span: span.span,
        spanSource: span.spanSource,
        contextSpan: span.contextSpan || '',
        contextSpanSource: span.contextSpanSource || '',
        mixedSignals: Boolean(span.mixedSignals),
        facetChecks: span.facetChecks,
        stance: span.stance,
        stanceReason: span.reason,
        overlap: span.overlap,
      };
    });

    const evidenceLinks = new Set(evidence.map((e) => e.link));
    const omittedDirect = allDirectHits
      .filter((h) => !evidenceLinks.has(h.item.link))
      .map((h) => ({
        title: h.item.title,
        link: h.item.link,
        domain: independenceKey(h.item),
        reason: `direct search match beyond the top ${perSubclaim} for this subclaim and not a member of a detected story already shown`,
      }));
    const independentDomains = [...new Set(evidence.map((e) => e.domain))];
    const stanceDomainCounts = {
      supporting: new Set(evidence.filter((e) => e.stance === 'supporting').map((e) => e.domain)).size,
      contradicting: new Set(evidence.filter((e) => e.stance === 'contradicting').map((e) => e.domain)).size,
      unclear: new Set(evidence.filter((e) => e.stance === 'unclear').map((e) => e.domain)).size,
    };
    const stanceRowCounts = {
      supporting: evidence.filter((e) => e.stance === 'supporting').length,
      contradicting: evidence.filter((e) => e.stance === 'contradicting').length,
      unclear: evidence.filter((e) => e.stance === 'unclear').length,
    };
    return {
      ...subclaim,
      evidence,
      independentDomains,
      stanceCounts: stanceDomainCounts,
      stanceDomainCounts,
      stanceRowCounts,
      reconciliation: {
        directSearchMatches: allDirectHits.length,
        directSearchShown: directHits.length,
        storyMembersAdded: storyMembers.length,
        evidenceRows: evidence.length,
        independentDomains: independentDomains.length,
        omittedDirectMatches: omittedDirect.length,
        omittedDomains: [...new Set(omittedDirect.map((o) => o.domain))],
        omitted: omittedDirect,
      },
      coverage: evidence.length === 0
        ? 'no matching snapshot evidence'
        : independentDomains.length >= 2
          ? `covered by ${independentDomains.length} independent domains`
          : 'single-domain coverage',
    };
  });

  const allEvidence = subclaims.flatMap((s) => s.evidence);
  const domains = [...new Set(allEvidence.map((e) => e.domain))];
  const stories = [...new Set(allEvidence.map((e) => e.storyId).filter(Boolean))];
  const domainCounts = new Map();
  for (const ev of allEvidence) domainCounts.set(ev.domain, (domainCounts.get(ev.domain) || 0) + 1);
  const reconciliation = {
    directSearchMatches: subclaims.reduce((n, s) => n + s.reconciliation.directSearchMatches, 0),
    directSearchShown: subclaims.reduce((n, s) => n + s.reconciliation.directSearchShown, 0),
    storyMembersAdded: subclaims.reduce((n, s) => n + s.reconciliation.storyMembersAdded, 0),
    evidenceRows: allEvidence.length,
    independentDomains: domains.length,
    omittedDirectMatches: subclaims.reduce((n, s) => n + s.reconciliation.omittedDirectMatches, 0),
    omittedDomains: [...new Set(subclaims.flatMap((s) => s.reconciliation.omittedDomains))],
    note: 'Evidence rows are counted per subclaim. The matching-coverage panel counts each snapshot item once for the whole claim, so a compound claim can show the same item under more than one part.',
  };

  const briefParts = subclaims.map(evidenceBriefForSubclaim);
  return {
    claim: decomposition.claim,
    decomposition,
    subclaims,
    brief: {
      kind: 'no-key evidence brief, not a verdict',
      parts: briefParts,
      states: Object.fromEntries([...new Set(briefParts.map((p) => p.state))]
        .map((state) => [state, briefParts.filter((p) => p.state === state).length])),
    },
    graph: {
      nodes: [...nodeMap.values()],
      edges: edges.map(({ key, ...edge }) => edge),
      independentDomains: domains,
      storyClusters: stories,
      repeatedDomains: [...domainCounts.entries()]
        .filter(([, count]) => count > 1)
        .map(([domain, count]) => ({ domain, evidenceRows: count })),
    },
    summary: {
      subclaims: subclaims.length,
      evidenceRows: allEvidence.length,
      independentDomains: domains.length,
      storyClusters: stories.length,
      supportingDomains: new Set(allEvidence.filter((e) => e.stance === 'supporting').map((e) => e.domain)).size,
      contradictingDomains: new Set(allEvidence.filter((e) => e.stance === 'contradicting').map((e) => e.domain)).size,
      unclearDomains: new Set(allEvidence.filter((e) => e.stance === 'unclear').map((e) => e.domain)).size,
      primaryDomains: new Set(allEvidence.filter((e) => e.sourceKind === 'primary').map((e) => e.domain)).size,
      supportingRows: allEvidence.filter((e) => e.stance === 'supporting').length,
      contradictingRows: allEvidence.filter((e) => e.stance === 'contradicting').length,
      unclearRows: allEvidence.filter((e) => e.stance === 'unclear').length,
    },
    reconciliation,
    limits: [
      'Lexical stance signal, not a verdict. Unclear can describe the same event in different words.',
      'Domain independence does not prove editorial independence or rule out shared wire copy.',
      'Recent headlines and snippets only. Primary-source rows are institution feed snippets, not the full primary document.',
    ],
  };
}

function evidenceBriefForSubclaim(subclaim) {
  const counts = subclaim.stanceDomainCounts;
  let state = 'unclear-signals-only';
  let reading = 'Coverage exists, but signals do not settle this part.';
  let nextCheck = 'Read the linked full reports.';
  if (!subclaim.evidence.length) {
    state = 'no-evidence';
    reading = 'No matching headline or snippet in this snapshot covers this part.';
    nextCheck = 'Unverifiable here, not false. Check a primary document or older reporting.';
  } else if (subclaim.independentDomains.length === 1) {
    state = 'single-domain';
    reading = 'Only one domain covers this part.';
    nextCheck = 'Find a second outlet domain or primary document.';
  } else if (counts.supporting > 0 && counts.contradicting > 0) {
    state = 'conflicting-signals';
    reading = 'Supporting and contradicting signals both appear.';
    nextCheck = 'Compare contradicting spans: negation, numbers, dates, event.';
  } else if (counts.supporting >= 2 && counts.contradicting === 0) {
    state = 'supporting-signals';
    reading = 'At least two domains support; none contradict.';
    nextCheck = 'Open sources. Shared wire copy can look independent.';
  } else if (counts.contradicting >= 2 && counts.supporting === 0) {
    state = 'contradicting-signals';
    reading = 'At least two domains contradict; none support.';
    nextCheck = 'Check for reversed negation, number, date, or direction.';
  } else if (counts.supporting === 1 || counts.contradicting === 1) {
    state = 'thin-signals';
    reading = 'One decisive signal; the rest are unclear.';
    nextCheck = 'Unclear is not agreement.';
  }
  const missingFacets = [
    ...new Set(subclaim.evidence.flatMap((e) => e.facetChecks?.entitiesMissingFromSpan || [])),
  ].filter((entity) => subclaim.evidence.every((e) =>
    (e.facetChecks?.entitiesMissingFromSpan || []).includes(entity)));
  return {
    subclaimId: subclaim.id,
    text: subclaim.text,
    state,
    reading,
    nextCheck,
    independentDomains: subclaim.independentDomains.length,
    primaryDomains: new Set(subclaim.evidence.filter((e) => e.sourceKind === 'primary').map((e) => e.domain)).size,
    supportingDomains: counts.supporting,
    contradictingDomains: counts.contradicting,
    unclearDomains: counts.unclear,
    missingNamedDetails: missingFacets,
  };
}

export function evidenceBriefMarkdown(graph, snapshotGeneratedAt = '') {
  const lines = [
    '# Evidence Desk no-key evidence brief',
    '',
    `Claim: ${graph.claim}`,
    snapshotGeneratedAt ? `Coverage snapshot: ${snapshotGeneratedAt}` : '',
    '',
    'This is structured evidence inspection, not a verdict. Stance labels are lexical signals over headlines and snippets.',
    '',
  ].filter((line, index) => line || index < 3);
  for (const part of graph.brief.parts) {
    lines.push(`## ${part.text}`, '');
    lines.push(`- State: ${part.state}`);
    lines.push(`- Reading: ${part.reading}`);
    lines.push(`- Independent domains: ${part.independentDomains}; supporting-signal domains: ${part.supportingDomains}; contradicting-signal domains: ${part.contradictingDomains}; unclear-signal domains: ${part.unclearDomains}; primary-source domains: ${part.primaryDomains || 0}.`);
    if (part.missingNamedDetails.length) {
      lines.push(`- Named details not carried by any shown span: ${part.missingNamedDetails.join(', ')}.`);
    }
    lines.push(`- Next check: ${part.nextCheck}`, '');
  }
  lines.push('Limits: headlines and snippets only, not full articles. A primary-source row is the issuing institution feed snippet, not the full primary document. Domain independence does not prove editorial independence or rule out shared wire copy.');
  return lines.join('\n');
}

/**
 * Citation firewall for other agentic websites. It accepts citations a model
 * or another site proposes, checks each one against this desk's public
 * snapshot, returns canonical accepted citations, and explains every refusal.
 * It never upgrades a citation into a truth claim.
 */
export function validateCitations(citations, snapshot, { maxCitations = 50 } = {}) {
  const items = snapshot?.items || [];
  const input = Array.isArray(citations) ? citations.slice(0, maxCitations) : [];
  const accepted = [];
  const rejected = [];
  const seen = new Set();

  input.forEach((citation, index) => {
    const title = cleanText(citation?.title).slice(0, 300);
    const link = cleanText(citation?.link).slice(0, 500);
    const stance = ['supports', 'refutes', 'context'].includes(citation?.supports)
      ? citation.supports : 'context';
    if (!title && !link) {
      rejected.push({ index, title, link, reason: 'missing title and link' });
      return;
    }
    const match = matchCitation({ title, link }, items);
    if (!match) {
      const citedHost = hostOf(link);
      rejected.push({
        index, title, link,
        reason: citedHost
          ? 'no snapshot item matches this link or headline on the cited domain'
          : 'no snapshot item matches this headline',
      });
      return;
    }
    if (seen.has(match.item.link)) {
      rejected.push({ index, title, link, reason: 'duplicate of an accepted citation' });
      return;
    }
    seen.add(match.item.link);
    accepted.push({
      index,
      title: match.item.title,
      link: match.item.link,
      source: match.item.source || hostOf(match.item.link),
      domain: independenceKey(match.item),
      published: match.item.published || '',
      category: match.item.category || '',
      sourceKind: match.item.source_kind === 'primary' ? 'primary' : 'news',
      storyId: match.item.cluster_id || null,
      supports: stance,
      matchedBy: match.how,
    });
  });

  const independentDomains = [...new Set(accepted.map((c) => c.domain))];
  const stanceDomains = (stance) => new Set(
    accepted.filter((c) => c.supports === stance).map((c) => c.domain),
  ).size;
  const decision = accepted.length === 0
    ? 'block'
    : rejected.length > 0 || independentDomains.length < 2 ? 'review' : 'pass';
  const decisionReason = decision === 'block'
    ? 'No citation matched this snapshot. None can be used.'
    : decision === 'pass'
      ? 'Every citation matched, across at least two domains. Claim truth is not proven.'
      : `Review means ${[
          rejected.length ? `${rejected.length} citation${rejected.length === 1 ? ' was' : 's were'} rejected` : '',
          independentDomains.length < 2
            ? `only ${independentDomains.length} independent domain${independentDomains.length === 1 ? '' : 's'} accepted, while a supported or refuted claim needs at least two`
            : '',
        ].filter(Boolean).join(' and ')}.`;

  return {
    ok: decision !== 'block',
    decision,
    decisionReason,
    snapshotGeneratedAt: snapshot?.generated_at || '',
    submitted: input.length,
    accepted,
    rejected,
    independentDomains,
    primaryDomains: [...new Set(accepted.filter((c) => c.sourceKind === 'primary').map((c) => c.domain))],
    stanceDomains: {
      supports: stanceDomains('supports'),
      refutes: stanceDomains('refutes'),
      context: stanceDomains('context'),
    },
    rule: 'A supported or refuted claim needs accepted citations from at least two independent domains in that stance.',
    limit: 'Citation exists here; this does not prove claim truth.',
  };
}

function metric(correct, total) {
  return { correct, total, rate: total ? Number((correct / total).toFixed(4)) : null };
}


const PERTURB_MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const PERTURB_ACRONYMS = ['NASA','ESA','FDA','CDC','ECB','NATO','WHO'];

/**
 * Snapshot perturbation checks: cases built mechanically from real current
 * headlines, so the expected label is known by construction rather than
 * hand-labelled by the same author as the stance rules. An unchanged
 * headline should support itself; changing its only number or its month
 * should contradict; swapping a named institution acronym should stop
 * being support. This is a regression check on real wording, not a
 * human-labelled accuracy score.
 */
export function snapshotPerturbationChecks(items, { perType = 40 } = {}) {
  const cases = [];
  const usable = (items || []).filter((i) => i && i.title && i.title.length >= 40
    && tokenize(i.title).length >= 6 && !QUESTION.test(i.title));
  for (const item of usable) {
    if (cases.filter((c) => c.type === 'identical').length >= perType) break;
    cases.push({ type: 'identical', claim: item.title, evidence: item.title, expected: 'supporting' });
  }
  for (const item of usable) {
    if (cases.filter((c) => c.type === 'number-changed').length >= perType) break;
    const nums = numbersOf(item.title);
    if (nums.length !== 1 || APPROXIMATE.test(item.title)) continue;
    const value = Number(nums[0].replace('%', ''));
    if (!Number.isFinite(value) || (value >= 1900 && value <= 2100)) continue;
    const changed = String(value + 7);
    const claim = item.title.replace(new RegExp(`\\b${nums[0].replace(/[.*+?^${'{}'}()|[\]\\]/g, '\\$&')}\\b`), changed);
    if (claim !== item.title) cases.push({ type: 'number-changed', claim, evidence: item.title, expected: 'contradicting' });
  }
  for (const item of usable) {
    if (cases.filter((c) => c.type === 'month-changed').length >= perType) break;
    const month = PERTURB_MONTHS.find((m) => new RegExp(`\\b${m}\\b`).test(item.title));
    if (!month) continue;
    const next = PERTURB_MONTHS[(PERTURB_MONTHS.indexOf(month) + 1) % 12];
    cases.push({ type: 'month-changed', claim: item.title.replace(month, next), evidence: item.title, expected: 'contradicting' });
  }
  for (const item of usable) {
    if (cases.filter((c) => c.type === 'institution-swapped').length >= perType) break;
    const found = PERTURB_ACRONYMS.find((a) => new RegExp(`\\b${a}\\b`).test(item.title));
    if (!found) continue;
    const other = PERTURB_ACRONYMS.find((a) => a !== found && !new RegExp(`\\b${a}\\b`).test(item.title));
    cases.push({ type: 'institution-swapped', claim: item.title.replace(new RegExp(`\\b${found}\\b`), other), evidence: item.title, expected: 'unclear' });
  }
  const byType = {};
  const failures = [];
  let correct = 0;
  for (const testCase of cases) {
    const got = classifyEvidenceSpan(testCase.claim, testCase.evidence).stance;
    byType[testCase.type] ||= { correct: 0, total: 0 };
    byType[testCase.type].total += 1;
    if (got === testCase.expected) { correct += 1; byType[testCase.type].correct += 1; }
    else if (failures.length < 10) failures.push({ ...testCase, got });
  }
  for (const value of Object.values(byType)) {
    value.rate = value.total ? Number((value.correct / value.total).toFixed(4)) : null;
  }
  return { ...metric(correct, cases.length), byType, failures };
}

/**
 * Open benchmark over labelled stance and decomposition cases plus live
 * snapshot retrieval and citation-firewall cases. It deliberately does not
 * report verdict accuracy: no model verdict is run here.
 */
export function runEvidenceBenchmark(snapshot, labels) {
  const items = snapshot?.items || [];
  const stanceCases = labels?.stance || [];
  const stanceFailures = [];
  const stanceByCategory = {};
  let stanceCorrect = 0;
  for (const testCase of stanceCases) {
    const got = classifyEvidenceSpan(testCase.subclaim, testCase.evidence).stance;
    const category = testCase.category || 'core';
    stanceByCategory[category] ||= { correct: 0, total: 0 };
    stanceByCategory[category].total += 1;
    if (got === testCase.expected) {
      stanceCorrect += 1;
      stanceByCategory[category].correct += 1;
    } else {
      stanceFailures.push({
        id: testCase.id, category, expected: testCase.expected, got,
        subclaim: testCase.subclaim, evidence: testCase.evidence,
      });
    }
  }
  for (const value of Object.values(stanceByCategory)) {
    value.rate = value.total ? Number((value.correct / value.total).toFixed(4)) : null;
  }

  const decompositionCases = labels?.decomposition || [];
  const decompositionFailures = [];
  let decompositionCorrect = 0;
  for (const testCase of decompositionCases) {
    const result = decomposeClaim(testCase.claim);
    const text = result.subclaims.map((s) => s.text.toLowerCase()).join(' | ');
    const termsFound = (testCase.expectedTerms || []).filter((term) => text.includes(term.toLowerCase()));
    const ok = result.subclaims.length >= testCase.minSubclaims
      && termsFound.length === (testCase.expectedTerms || []).length;
    if (ok) decompositionCorrect += 1;
    else decompositionFailures.push({
      id: testCase.id, subclaims: result.subclaims.length,
      expectedTerms: testCase.expectedTerms || [], termsFound,
    });
  }

  const real = items.slice(0, 6);
  const firewallCases = [
    ...real.slice(0, 3).map((item) => ({ title: item.title, link: item.link, supports: 'supports', expect: 'accept' })),
    ...(real[3] ? [{ title: real[3].title, link: `${real[3].link}${real[3].link.includes('?') ? '&' : '?'}utm_source=benchmark`, supports: 'supports', expect: 'accept' }] : []),
    ...(real[4] ? [{ title: real[4].title, link: real[4].link.replace(/.$/, 'x'), supports: 'supports', expect: 'accept' }] : []),
    { title: 'Officials confirm the announcement in a joint statement', link: 'https://apnews.example/article/joint-statement-123', supports: 'supports', expect: 'reject' },
    { title: 'Markets and leaders react to the historic agreement', link: 'https://reuters.example/world/reaction-456', supports: 'supports', expect: 'reject' },
    ...(real[5] ? [{ title: real[5].title, link: 'https://somewhere-else.example/copied', supports: 'supports', expect: 'reject' }] : []),
    { title: 'Exclusive internal documents reveal the full timeline', link: 'https://investigations.example/exclusive-timeline', supports: 'supports', expect: 'reject' },
    { title: '', link: '', supports: 'supports', expect: 'reject' },
  ];
  const firewall = validateCitations(firewallCases, snapshot);
  const acceptedIndexes = new Set(firewall.accepted.map((c) => c.index));
  const firewallCorrect = firewallCases.filter((c, index) =>
    acceptedIndexes.has(index) === (c.expect === 'accept')).length;

  const clusters = snapshot?.clusters || [];
  const multi = clusters.filter((c) => (c.outlets || []).length >= 2);
  let retrievalTrials = 0;
  let retrievalTop8 = 0;
  let retrievalTop3 = 0;
  for (const cluster of multi) {
    const members = items.filter((i) => i.cluster_id === cluster.id);
    for (const member of members) {
      retrievalTrials += 1;
      const results = searchItems(items, member.title, { limit: 12 })
        .map((h) => h.item)
        .filter((i) => i.link !== member.link);
      const sameStory = (i) => i.cluster_id === cluster.id && i.source !== member.source;
      if (results.slice(0, 8).some(sameStory)) retrievalTop8 += 1;
      if (results.slice(0, 3).some(sameStory)) retrievalTop3 += 1;
    }
  }

  const outsideClaims = labels?.outsideCoverage || [];
  const outsideEmpty = outsideClaims.filter((claim) => searchItems(items, claim).length === 0).length;

  return {
    snapshotGeneratedAt: snapshot?.generated_at || '',
    corpus: {
      items: items.length,
      outlets: snapshot?.quality?.outlets
        || new Set(items.map((i) => i.source || hostOf(i.link)).filter(Boolean)).size,
      multiOutletStories: multi.length,
      primaryItems: items.filter((i) => i.source_kind === 'primary').length,
      primaryOutlets: new Set(items.filter((i) => i.source_kind === 'primary').map((i) => i.source || hostOf(i.link))).size,
    },
    stance: { ...metric(stanceCorrect, stanceCases.length), byCategory: stanceByCategory, failures: stanceFailures },
    decomposition: {
      ...metric(decompositionCorrect, decompositionCases.length),
      failures: decompositionFailures,
    },
    citationFirewall: metric(firewallCorrect, firewallCases.length),
    crossOutletRetrieval: {
      trials: retrievalTrials,
      top8: metric(retrievalTop8, retrievalTrials),
      top3: metric(retrievalTop3, retrievalTrials),
    },
    outsideCoverage: metric(outsideEmpty, outsideClaims.length),
    snapshotPerturbation: snapshotPerturbationChecks(items),
    method: [
      'Stance and decomposition use labelled cases, including entity swaps, questions, prospective wording, numbers, dates, and paraphrases.',
      'Firewall cases mix real, mistyped, tracking-parameter, and fabricated citations.',
      'Retrieval removes the query item, then checks for another outlet on the same story.',
      'Outside-coverage claims should return no snapshot evidence.',
      'Perturbation checks alter real headlines; labels known by construction.',
    ],
    limits: [
      'This benchmark does not measure model verdict accuracy.',
      'Clustering and search share a tokeniser, so retrieval is an upper bound.',
      'Stance tests short spans, not full articles. Paraphrases pass by staying unclear.',
      'Perturbation labels are constructed, not human judged. Regression check, not accuracy.',
    ],
  };
}
