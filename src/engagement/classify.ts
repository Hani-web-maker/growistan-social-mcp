/**
 * Comment and review triage (#35): pure rules, no model calls, so the server, not the model,
 * decides what may be answered automatically. English plus common Roman Urdu terms (the agency
 * serves the US, UK, Singapore and Pakistan). A false "negative" only costs a human approval;
 * the word lists err that way on purpose. Design: docs/design/manager.md
 */

export type Classification =
  'legal' | 'sensitive' | 'negative' | 'question' | 'positive' | 'neutral' | 'spam';

/** Always drafted for a human, whatever the policy says. */
export const HUMAN_ONLY: readonly Classification[] = ['legal', 'sensitive', 'negative'];

const LEGAL = [
  'lawyer',
  'lawsuit',
  'sue',
  'suing',
  'sued',
  'court',
  'legal action',
  'legal notice',
  'attorney',
  'solicitor',
  'small claims',
  'trading standards',
  'consumer court',
  'ombudsman',
  'fir',
  'police',
  'compensation',
  'breach of contract',
  'defamation',
  'report you',
  'wakeel',
  'adalat',
  'muqadma',
  'case karunga',
  'case karenge',
];
const SENSITIVE = [
  'injury',
  'injured',
  'hurt',
  'accident',
  'died',
  'death',
  'dead',
  'hospital',
  'unsafe',
  'danger',
  'dangerous',
  'collapse',
  'collapsed',
  'fire',
  'electrocut*',
  'gas leak',
  'harass*',
  'discriminat*',
  'racis*',
  'abuse',
  'threat',
  'suicide',
  'pregnan*',
  'religio*',
  'politic*',
  'zakhmi',
  'hadsa',
  'maut',
];
const NEGATIVE = [
  'bad',
  'worst',
  'terrible',
  'awful',
  'horrible',
  'poor',
  'scam',
  'fraud',
  'cheat',
  'cheated',
  'rip off',
  'ripoff',
  'disappoint*',
  'never again',
  'rude',
  'unprofessional',
  'late',
  'delay',
  'delayed',
  'broken',
  'leak',
  'leaking',
  'crack',
  'cracked',
  'refund',
  'complaint',
  'complain',
  'not happy',
  'unhappy',
  'waste',
  'useless',
  'overpriced',
  'avoid',
  'no response',
  'not responding',
  'ignored',
  'still waiting',
  'bekaar',
  'bakwas',
  'ghatiya',
  'dhoka',
  'fazool',
  'nakli',
  'paisay wapis',
];
const POSITIVE = [
  'great',
  'amazing',
  'awesome',
  'excellent',
  'love',
  'loved',
  'beautiful',
  'stunning',
  'perfect',
  'fantastic',
  'wonderful',
  'recommend*',
  'thank*',
  'best',
  'nice',
  'good',
  'happy',
  'well done',
  'impressed',
  'professional',
  'zabardast',
  'behtareen',
  'kamaal',
  'shandar',
  'bohat acha',
  'bahut acha',
  'mashallah',
  'masha allah',
  'shukriya',
];
const QUESTION_START = [
  'how',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'can',
  'could',
  'do you',
  'does',
  'is there',
  'are you',
  'price',
  'cost',
  'quote',
  'rate',
  'kitna',
  'kitne',
  'kab',
  'kahan',
  'kya',
  'kaise',
  'kaun',
];
const SPAM = [
  'dm me',
  'dm for',
  'check my profile',
  'check my page',
  'followers',
  'crypto',
  'bitcoin',
  'forex',
  'investment opportunity',
  'earn money',
  'work from home',
  'whatsapp me',
  'promo code',
  'click the link',
  'free iphone',
];

const NEGATIONS = ['not', 'never', 'no', "isn't", "wasn't", "don't", "didn't", 'nahi', 'nahin'];

function words(text: string): string {
  return ` ${text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'?]+/gu, ' ')
    .trim()} `;
}

/** Whole words or phrases; a term ending in "*" matches any word starting with it. */
function hits(hay: string, terms: readonly string[]): string[] {
  return terms.filter((t) =>
    t.endsWith('*') ? hay.includes(` ${t.slice(0, -1)}`) : hay.includes(` ${t} `),
  );
}

/** "not good" / "not happy" read as negative: a positive word right after a negation. */
function negatedPositive(hay: string): boolean {
  return POSITIVE.some((p) => NEGATIONS.some((n) => hits(hay, [`${n} ${p}`]).length > 0));
}

export interface Triage {
  classification: Classification;
  /** The words that decided it, for the human looking at the inbox. */
  signals: string[];
}

/**
 * Classify one comment or review. Order matters: legal and sensitive win over everything; a
 * review's star rating decides negative/positive unless its text is legal or sensitive.
 */
export function classify(text: string, rating?: number): Triage {
  const hay = words(text);
  const legal = hits(hay, LEGAL);
  if (legal.length) return { classification: 'legal', signals: legal };
  const sensitive = hits(hay, SENSITIVE);
  if (sensitive.length) return { classification: 'sensitive', signals: sensitive };
  if (typeof rating === 'number' && rating > 0) {
    if (rating <= 2) return { classification: 'negative', signals: [`${rating} stars`] };
    if (rating === 3) {
      const neg = hits(hay, NEGATIVE);
      return neg.length
        ? { classification: 'negative', signals: ['3 stars', ...neg] }
        : { classification: 'neutral', signals: ['3 stars'] };
    }
  }
  const spam = hits(hay, SPAM);
  if (spam.length || /(https?:\/\/|www\.)\S+/i.test(text)) {
    if (!rating) return { classification: 'spam', signals: spam.length ? spam : ['link'] };
  }
  const neg = hits(hay, NEGATIVE);
  if (neg.length || negatedPositive(hay))
    return { classification: 'negative', signals: neg.length ? neg : ['negated praise'] };
  const question = text.includes('?') || QUESTION_START.some((q) => hay.startsWith(` ${q} `));
  if (question) return { classification: 'question', signals: ['question'] };
  const pos = hits(hay, POSITIVE);
  if (pos.length || (typeof rating === 'number' && rating >= 4))
    return { classification: 'positive', signals: pos.length ? pos : [`${rating} stars`] };
  return { classification: 'neutral', signals: [] };
}

/**
 * Needs a reply: questions, complaints, legal and sensitive items always; reviews always (a
 * business should answer every review); plain praise and neutral comments are optional; spam,
 * hidden items and our own comments never.
 */
export function needsReply(
  c: Classification,
  kind: 'comment' | 'review',
  state: { mine: boolean; hidden: boolean; replied: boolean },
): boolean {
  if (state.mine || state.hidden || state.replied || c === 'spam') return false;
  if (kind === 'review') return true;
  return c === 'question' || c === 'negative' || c === 'legal' || c === 'sensitive';
}
