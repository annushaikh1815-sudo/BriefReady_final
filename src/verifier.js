import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VAGUE_TERMS_PATH = path.join(__dirname, '..', 'data', 'vague_terms.json');

export function loadVagueTerms() {
  try {
    const raw = fs.readFileSync(VAGUE_TERMS_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed.terms) ? parsed.terms : [];
  } catch {
    return [];
  }
}

/**
 * Normalise whitespace and case for quote matching, while tracking original indices.
 * Returns { start, end, matchedText } or null if not found.
 */
export function findQuoteInMessage(messageText, quote) {
  if (!messageText || !quote || typeof quote !== 'string') {
    return null;
  }

  const trimmedQuote = quote.trim();
  if (!trimmedQuote) return null;

  // 1. Direct case-insensitive substring check first (fast path)
  const lowerMsg = messageText.toLowerCase();
  const lowerQuote = trimmedQuote.toLowerCase();
  const directIdx = lowerMsg.indexOf(lowerQuote);
  if (directIdx !== -1) {
    return {
      start: directIdx,
      end: directIdx + trimmedQuote.length,
      matchedText: messageText.slice(directIdx, directIdx + trimmedQuote.length)
    };
  }

  // 2. Normalised whitespace + case check, mapping back to original character offsets
  const normChars = [];
  const origIndices = [];
  let inSpace = true; // trim leading spaces

  for (let i = 0; i < messageText.length; i++) {
    const ch = messageText[i];
    if (/\s/.test(ch)) {
      if (!inSpace) {
        normChars.push(' ');
        origIndices.push(i);
        inSpace = true;
      }
    } else {
      normChars.push(ch.toLowerCase());
      origIndices.push(i);
      inSpace = false;
    }
  }
  if (normChars.length > 0 && normChars[normChars.length - 1] === ' ') {
    normChars.pop();
    origIndices.pop();
  }

  const normMsg = normChars.join('');
  const normQuote = trimmedQuote.replace(/\s+/g, ' ').toLowerCase();
  const normIdx = normMsg.indexOf(normQuote);

  if (normIdx === -1) {
    return null;
  }

  const start = origIndices[normIdx];
  const lastNormPos = normIdx + normQuote.length - 1;
  const end = origIndices[lastNormPos] + 1;

  return {
    start,
    end,
    matchedText: messageText.slice(start, end)
  };
}

/**
 * Detect vague terms from team-maintained vague_terms.json in a given text.
 */
export function detectVagueTerms(text, vagueTermsList = loadVagueTerms()) {
  if (!text) return [];
  const found = [];
  for (const item of vagueTermsList) {
    const escaped = item.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`\\b${escaped}\\b`, 'i');
    const match = text.match(regex);
    if (match) {
      found.push({
        ...item,
        matched: match[0],
        index: match.index
      });
    }
  }
  return found;
}

const CATEGORY_RANK_ORDER = {
  scope: 1,
  project: 1,
  pages: 1,
  deadline: 2,
  feature_detail: 3,
  features: 3,
  responsibilities: 4,
  definition_of_done: 5,
  design: 6,
  constraints: 7
};

const BLOCKING_CATEGORIES = new Set([
  'scope',
  'project',
  'pages',
  'deadline',
  'features',
  'feature_detail',
  'responsibilities',
  'definition_of_done'
]);

const DEFAULT_RANK_REASONS = {
  scope: 'Sets the scope',
  project: 'Sets the scope',
  pages: 'Sets the scope',
  deadline: 'Sets the plan',
  feature_detail: 'Affects a confirmed feature',
  features: 'Sets the scope',
  responsibilities: 'Can block delivery',
  definition_of_done: 'Sets the definition of done',
  design: 'Guides design',
  constraints: 'Second round: budget and platform'
};

/**
 * Verify extracted requirement proposals against the source message text.
 * Rejects invented quotes so a point cannot be auto-confirmed without proof.
 */
export function verifyExtractedItems(items, messageText, vagueTermsList = loadVagueTerms()) {
  const verifiedItems = [];
  const rejectedItems = [];

  for (const raw of items) {
    const category = String(raw.category || 'scope').toLowerCase();
    const title = String(raw.title || category).trim();
    const proposedState = normalizeState(raw.state);
    const blocking =
      typeof raw.blocking === 'boolean'
        ? raw.blocking
        : BLOCKING_CATEGORIES.has(category);
    const priority =
      typeof raw.priority === 'number'
        ? raw.priority
        : CATEGORY_RANK_ORDER[category] ?? 6;
    const whyRanksHere =
      raw.why_ranks_here || DEFAULT_RANK_REASONS[category] || 'Clarifies requirements';

    // Handle quote verification
    const quotesInput = Array.isArray(raw.quotes)
      ? raw.quotes
      : raw.quote
        ? [raw.quote]
        : [];

    const verifiedQuotes = [];
    let hasInventedQuote = false;

    for (const q of quotesInput) {
      if (!q || typeof q !== 'string') continue;
      const match = findQuoteInMessage(messageText, q);
      if (match) {
        verifiedQuotes.push({
          quote: match.matchedText,
          start_pos: match.start,
          end_pos: match.end,
          verified: true
        });
      } else {
        hasInventedQuote = true;
      }
    }

    // Rule: Invented quote is rejected; point cannot be Confirmed
    if (hasInventedQuote && verifiedQuotes.length === 0) {
      rejectedItems.push({
        category,
        title,
        attemptedState: proposedState,
        inventedQuote: quotesInput.join('; '),
        reason: 'Invented quote rejected: quote not found in source message.'
      });

      verifiedItems.push({
        category,
        title,
        value: null,
        state: 'Rejected',
        priority,
        blocking,
        question:
          raw.question ||
          `Please confirm ${title.toLowerCase()} directly — no verified client quote was found.`,
        why_ranks_here: whyRanksHere,
        vague_terms: [],
        evidence: [],
        rejectedQuote: quotesInput.join('; ')
      });
      continue;
    }

    // Rule: Without verified quote, a point cannot be Confirmed or Excluded
    let finalState = proposedState;
    let finalValue = raw.value ?? null;

    if ((finalState === 'Confirmed' || finalState === 'Excluded') && verifiedQuotes.length === 0) {
      finalState = 'Missing';
      finalValue = null;
    }

    // Check vague terms in quotes/value
    const textToCheckForVague = [
      ...verifiedQuotes.map((vq) => vq.quote),
      finalValue || ''
    ].join(' ');
    const matchedVague = detectVagueTerms(textToCheckForVague, vagueTermsList).filter(
      (vt) => vt.category === category || category === 'design' || category === 'deadline'
    );

    if (finalState === 'Confirmed' && matchedVague.length > 0 && !raw.hasConcreteValue) {
      finalState = 'Unclear';
    }

    // Rule: never fill a Missing value
    if (finalState === 'Missing') {
      finalValue = null;
    }

    verifiedItems.push({
      category,
      title,
      value: finalValue,
      state: finalState,
      priority,
      blocking,
      question: raw.question || (matchedVague[0]?.question ?? null),
      why_ranks_here: whyRanksHere,
      vague_terms: matchedVague.map((m) => m.matched),
      evidence: verifiedQuotes
    });
  }

  return { verifiedItems, rejectedItems };
}

function normalizeState(state) {
  const s = String(state || '').trim().toLowerCase();
  if (s === 'confirmed') return 'Confirmed';
  if (s === 'unclear') return 'Unclear';
  if (s === 'excluded') return 'Excluded';
  if (s === 'rejected') return 'Rejected';
  return 'Missing';
}

/**
 * Compute Readiness Gate: Ready only when no blocking requirement is Unclear, Missing, or Rejected.
 */
export function computeReadiness(requirements) {
  const blockers = requirements.filter(
    (r) =>
      r.blocking &&
      (r.state === 'Unclear' || r.state === 'Missing' || r.state === 'Rejected')
  );

  return {
    ready: blockers.length === 0 && requirements.length > 0,
    blockerCount: blockers.length,
    blockers: blockers.map((b) => ({
      id: b.id,
      category: b.category,
      title: b.title,
      state: b.state,
      question: b.question
    }))
  };
}

/**
 * Build the Editable Brief, Deliverables Checklist, and Prioritised Questions from requirements.
 */
export function buildBriefOutputs(requirements) {
  const byCat = (cats) =>
    requirements.filter((r) => cats.includes(r.category));

  const formatField = (reqs) => {
    if (reqs.length === 0) return { content: 'To be confirmed', state: 'Missing' };

    const confirmed = reqs.filter((r) => r.state === 'Confirmed');
    const excluded = reqs.filter((r) => r.state === 'Excluded');
    const userNotes = reqs.filter((r) => r.state === 'User note' || r.user_note);
    const unclear = reqs.filter((r) => r.state === 'Unclear');
    const missing = reqs.filter((r) => r.state === 'Missing' || r.state === 'Rejected');

    const parts = [];
    for (const r of confirmed) {
      parts.push(r.value || r.title);
    }
    for (const r of excluded) {
      parts.push(`Excluded: ${r.value || r.title}`);
    }
    for (const r of userNotes) {
      parts.push(`${r.value || r.title} [User note - not client-confirmed]`);
    }
    for (const r of unclear) {
      const q = r.evidence?.[0]?.quote ? `"${r.evidence[0].quote}"` : r.title;
      parts.push(`${q}; To be confirmed`);
    }

    let state = 'Missing';
    if (unclear.length > 0 || missing.length > 0) {
      state = confirmed.length > 0 || unclear.length > 0 ? 'Unclear' : 'Missing';
    } else if (userNotes.length > 0 && confirmed.length === 0) {
      state = 'User note';
    } else if (confirmed.length > 0) {
      state = 'Confirmed';
    } else if (excluded.length > 0) {
      state = 'Excluded';
    }

    return {
      content: parts.length > 0 ? parts.join('; ') : 'To be confirmed',
      state
    };
  };

  const editableBrief = [
    { field: 'Project', ...formatField(byCat(['project', 'scope'])) },
    { field: 'Features', ...formatField(byCat(['features', 'feature_detail'])) },
    { field: 'Design', ...formatField(byCat(['design'])) },
    { field: 'Deadline', ...formatField(byCat(['deadline'])) },
    { field: 'Constraints (budget, platform)', ...formatField(byCat(['constraints'])) },
    { field: 'Responsibilities (content, photos)', ...formatField(byCat(['responsibilities'])) },
    { field: 'Definition of done', ...formatField(byCat(['definition_of_done'])) }
  ];

  // Deliverables checklist
  const checklist = [];
  for (const r of requirements) {
    if (r.category === 'project' || r.category === 'features' || r.category === 'pages') {
      if (r.state === 'Confirmed') {
        const detailOpen = requirements.some(
          (d) =>
            d.category === 'feature_detail' &&
            (d.state === 'Missing' || d.state === 'Unclear')
        );
        const suffix =
          r.title.toLowerCase().includes('payment') && detailOpen
            ? ' (confirmed; method To be confirmed)'
            : ' (confirmed)';
        checklist.push({
          id: r.id,
          label: `${r.value || r.title}${suffix}`,
          confirmed: true
        });
      } else if (r.state === 'Excluded') {
        checklist.push({
          id: r.id,
          label: `${r.value || r.title} (excluded by client)`,
          confirmed: true
        });
      } else if (r.state === 'User note') {
        checklist.push({
          id: r.id,
          label: `${r.value || r.title} (User note — To be confirmed by client)`,
          confirmed: false
        });
      } else {
        checklist.push({
          id: r.id,
          label: `${r.title}: To be confirmed`,
          confirmed: false
        });
      }
    }
  }

  const openNonFeature = requirements.filter(
    (r) =>
      !['project', 'features', 'pages'].includes(r.category) &&
      (r.state === 'Unclear' || r.state === 'Missing' || r.state === 'Rejected')
  );
  if (openNonFeature.length > 0) {
    const openNames = openNonFeature.map((r) => r.title.toLowerCase()).slice(0, 3).join(', ');
    checklist.push({
      id: 'open-decisions',
      label: `${openNames}: To be confirmed`,
      confirmed: false
    });
  }

  // Prioritised client questions (first round of 6, then second round)
  const openQuestions = requirements
    .filter(
      (r) =>
        (r.state === 'Unclear' || r.state === 'Missing' || r.state === 'Rejected') &&
        r.question
    )
    .sort((a, b) => a.priority - b.priority || a.id - b.id);

  const firstRound = openQuestions.slice(0, 6).map((r, idx) => ({
    priority: idx + 1,
    requirementId: r.id,
    category: r.category,
    question: r.question,
    whyRanksHere: r.why_ranks_here || DEFAULT_RANK_REASONS[r.category] || 'Clarifies scope',
    blocking: Boolean(r.blocking)
  }));

  const secondRound = openQuestions.slice(6).map((r, idx) => ({
    priority: idx + 7,
    requirementId: r.id,
    category: r.category,
    question: r.question,
    whyRanksHere: r.why_ranks_here || 'Second round follow-up',
    blocking: Boolean(r.blocking)
  }));

  return {
    editableBrief,
    checklist,
    questions: {
      firstRound,
      secondRound
    }
  };
}
