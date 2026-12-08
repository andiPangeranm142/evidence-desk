/**
 * Sample-claim picker for the one-click on-device trial.
 *
 * The trial runs one of the four example claims through the on-device
 * model. Which one depends on what the current news snapshot actually
 * covers: the claim whose keywords appear in the most snapshot headlines
 * wins, so the trial usually shows real evidence instead of an honest
 * "unverifiable". Ties keep the earliest claim. When the snapshot is
 * unavailable or nothing matches, the first claim is used and the desk
 * still runs end to end (it will say unverifiable rather than invent
 * sources).
 *
 * Pure function, no DOM: covered by the offline tests.
 */

const STOPWORDS = new Set([
  'a', 'an', 'the', 'this', 'that', 'these', 'those',
  'is', 'are', 'was', 'were', 'has', 'have', 'had', 'does', 'did', 'do',
  'in', 'on', 'at', 'to', 'of', 'and', 'or', 'for', 'with', 'by', 'from',
  'as', 'it', 'its', 'not', 'no', 'but', 'if', 'so',
  'i', 'me', 'my', 'we', 'you', 'he', 'she', 'his', 'her', 'our', 'us',
  'they', 'them', 'their', 'there', 'which', 'while', 'when', 'where',
  'would', 'could', 'should', 'will', 'just', 'more', 'most', 'some',
  'such', 'only', 'own', 'same', 'very', 'even', 'much', 'many',
  'about', 'into', 'over', 'under', 'between', 'through', 'after',
  'before', 'during', 'then', 'than', 'also', 'been',
  'week', 'major', 'new', 'announced', 'struck', 'raised',
  'spreading', 'rapidly',
]);

function keywordsOf(claim) {
  return String(claim)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w));
}

export function pickSampleClaim(claims, items) {
  if (!claims || claims.length === 0) return null;
  const titles = (items || [])
    .filter((i) => i && typeof i.title === 'string')
    .map((i) => i.title.toLowerCase());
  if (titles.length === 0) return claims[0];
  let best = claims[0];
  let bestScore = -1;
  for (const claim of claims) {
    let score = 0;
    for (const word of keywordsOf(claim)) {
      if (titles.some((t) => t.includes(word))) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = claim;
    }
  }
  return best;
}
