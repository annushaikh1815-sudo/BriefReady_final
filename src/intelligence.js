/**
 * Proof Intelligence Engine:
 * 1. Per-requirement confidence scoring (0-100%)
 * 2. Cross-message & intra-message contradiction detection
 * 3. Weighted Project Readiness Score (0-100%)
 */

export function computeRequirementConfidence(req) {
  const reasons = [];
  const hasEvidence = Array.isArray(req.evidence) && req.evidence.length > 0;
  const isConflicting = /conflicting/i.test(req.title || '');
  const vagueCount = Array.isArray(req.vague_terms) ? req.vague_terms.length : 0;

  let score = 0;

  if (req.state === 'Rejected') {
    score = 0;
    reasons.push('Invented quote rejected — no valid proof');
  } else if (req.state === 'Missing') {
    score = 0;
    reasons.push('No client quote provided yet');
  } else if (req.state === 'User note' || req.user_note) {
    score = hasEvidence ? 45 : 35;
    reasons.push('Edited by user — not client-confirmed with a quote');
  } else if (req.state === 'Unclear') {
    score = hasEvidence ? 40 : 20;
    if (isConflicting) {
      score = 25;
      reasons.push('Conflicting statements detected');
    } else if (vagueCount > 0) {
      reasons.push(`Vague wording detected (${req.vague_terms.join(', ')})`);
    } else if (hasEvidence) {
      reasons.push('Quote found, but concrete details are still unclear');
    }
  } else if (req.state === 'Excluded') {
    score = hasEvidence ? 95 : 40;
    reasons.push(hasEvidence ? 'Explicit client exclusion verified by quote' : 'Exclusion lacks quote');
  } else if (req.state === 'Confirmed') {
    if (!hasEvidence) {
      score = 30;
      reasons.push('Marked confirmed, but lacks verified client quote');
    } else {
      score = 78;
      reasons.push('Exact client quote verified');
      if (req.value && String(req.value).trim().length >= 3) {
        score += 14;
        reasons.push('Concrete deliverable value captured');
      }
      if (req.evidence.length > 1) {
        score += 8;
        reasons.push('Corroborated across multiple client messages');
      }
      if (vagueCount > 0) {
        score -= 22;
        reasons.push(`Contains vague term(s): ${req.vague_terms.join(', ')}`);
      }
      if (isConflicting) {
        score -= 35;
        reasons.push('Conflicting statements need resolution');
      }
    }
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const level = score >= 80 ? 'High' : score >= 50 ? 'Medium' : 'Low';
  const needsHumanReview =
    !hasEvidence ||
    req.state === 'Unclear' ||
    req.state === 'Missing' ||
    req.state === 'Rejected' ||
    req.state === 'User note' ||
    Boolean(req.user_note) ||
    score < 70;

  let tier = 'No Proof';
  if (req.state === 'Rejected') tier = 'Rejected (Invalid Proof)';
  else if (!hasEvidence) tier = 'No Proof (Human Review)';
  else if (!needsHumanReview && score >= 80) tier = 'Strong Evidence';
  else if (score >= 45) tier = 'Partial Evidence';
  else tier = 'Needs Human Review';

  return {
    score,
    level,
    tier,
    needsHumanReview,
    reasons
  };
}

/**
 * Detect contradictions across all client messages and current requirements.
 */
export function detectContradictions(messages = [], requirements = []) {
  const contradictions = [];
  const combinedText = messages.map((m) => m.text).join('\n');

  // 1. Conflicting deadlines (if deadline requirement is not yet resolved as Confirmed)
  const deadlineReq = requirements.find((r) => r.category === 'deadline');
  if (deadlineReq && deadlineReq.state !== 'Confirmed') {
    const dateMatches = [
      ...combinedText.matchAll(
        /\b(\d{1,2}\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)|(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2})\b/gi
      )
    ];
    const uniqueDates = [...new Set(dateMatches.map((m) => m[0].trim()))];
    if (uniqueDates.length >= 2) {
      contradictions.push({
        id: 'contradiction-deadline',
        type: 'deadline',
        severity: 'high',
        title: 'Conflicting Launch Deadlines',
        description: `Client mentioned multiple different dates: ${uniqueDates.join(' vs ')}.`,
        quotes: uniqueDates,
        resolutionQuestion: `You mentioned ${uniqueDates.join(' and ')}. Which exact date is the final launch deadline?`
      });
    }
  }

  // 2. Conflicting payment statements ("no payments needed" vs payment gateway/checkout)
  const noPayMatch = combinedText.match(/no\s+payments?\s+(?:needed|required|wanted)/i);
  const yesPayMatch = combinedText.match(
    /\b(?:stripe|paypal|razorpay|apple\s*pay|online\s+payments?|customers?\s+to\s+make\s+payments?|checkout)\b/i
  );
  if (noPayMatch && yesPayMatch) {
    const paymentReq = requirements.find(
      (r) => r.title.toLowerCase().includes('payment') && r.state === 'Confirmed'
    );
    const excludedReq = requirements.find(
      (r) => r.title.toLowerCase().includes('payment') && r.state === 'Excluded'
    );
    // Only flag if not already clearly resolved in a later reply
    if (!(paymentReq && !excludedReq)) {
      contradictions.push({
        id: 'contradiction-payments',
        type: 'scope',
        severity: 'high',
        title: 'Conflicting Payment Scope',
        description: `Client stated "${noPayMatch[0]}" but also referenced "${yesPayMatch[0]}".`,
        quotes: [noPayMatch[0], yesPayMatch[0]],
        resolutionQuestion: 'Please confirm whether online payments are excluded or required in v1.'
      });
    }
  }

  // 3. Conflicting login / auth statements
  const noLoginMatch = combinedText.match(/no\s+(?:customer\s+|user\s+)?login\s+(?:needed|required|wanted)/i);
  const yesLoginMatch = combinedText.match(/\b(?:customer\s+login|user\s+login|client\s+portal\s+login)\b/i);
  if (noLoginMatch && yesLoginMatch) {
    contradictions.push({
      id: 'contradiction-login',
      type: 'scope',
      severity: 'medium',
      title: 'Conflicting Login Requirement',
      description: `Client stated "${noLoginMatch[0]}" but also mentioned "${yesLoginMatch[0]}".`,
      quotes: [noLoginMatch[0], yesLoginMatch[0]],
      resolutionQuestion: 'Should v1 include customer login or remain public without accounts?'
    });
  }

  // 4. Conflicting budget numbers
  const budgetMatches = [
    ...combinedText.matchAll(/(?:budget|under|around|max)\s*([$£€]\s*\d[\d,]*)/gi)
  ];
  const uniqueBudgets = [...new Set(budgetMatches.map((m) => m[1].replace(/\s+/g, '')))];
  if (uniqueBudgets.length >= 2) {
    contradictions.push({
      id: 'contradiction-budget',
      type: 'constraints',
      severity: 'medium',
      title: 'Conflicting Budget Figures',
      description: `Multiple budget targets detected: ${uniqueBudgets.join(' vs ')}.`,
      quotes: budgetMatches.map((m) => m[0].trim()),
      resolutionQuestion: `Which budget figure (${uniqueBudgets.join(' or ')}) should we plan around?`
    });
  }

  return contradictions;
}

/**
 * Compute weighted Project Readiness Score (0-100%) alongside Readiness Gate.
 */
export function computeProjectReadinessScore(requirements = [], contradictions = []) {
  const blockers = requirements.filter(
    (r) =>
      r.blocking &&
      (r.state === 'Unclear' || r.state === 'Missing' || r.state === 'Rejected')
  );

  const breakdown = {
    total: requirements.length,
    confirmed: 0,
    excluded: 0,
    unclear: 0,
    missing: 0,
    userNote: 0,
    rejected: 0,
    contradictions: contradictions.length
  };

  let totalWeight = 0;
  let earnedWeight = 0;

  for (const r of requirements) {
    const w = r.blocking ? 2 : 1;
    totalWeight += w;

    if (r.state === 'Confirmed') {
      breakdown.confirmed++;
      earnedWeight += w;
    } else if (r.state === 'Excluded') {
      breakdown.excluded++;
      earnedWeight += w;
    } else if (r.state === 'User note' || r.user_note) {
      breakdown.userNote++;
      earnedWeight += w * 0.35;
    } else if (r.state === 'Unclear') {
      breakdown.unclear++;
      earnedWeight += w * 0.35;
    } else if (r.state === 'Rejected') {
      breakdown.rejected++;
    } else {
      breakdown.missing++;
    }
  }

  const rawScore = totalWeight > 0 ? (earnedWeight / totalWeight) * 100 : 0;
  const penalty = contradictions.length * 12;
  const score = Math.max(0, Math.min(100, Math.round(rawScore - penalty)));

  const ready = blockers.length === 0 && requirements.length > 0 && contradictions.length === 0;

  let grade = 'Early Draft';
  if (ready && score >= 85) grade = 'Ready to Approve';
  else if (score >= 65) grade = 'Almost Ready';
  else if (score >= 40) grade = 'Needs Clarification';

  const summary = ready
    ? 'All blocking requirements are verified with client quotes and zero contradictions.'
    : `${blockers.length} blocking item(s) and ${contradictions.length} contradiction(s) need resolution before sign-off.`;

  return {
    ready,
    score,
    grade,
    summary,
    blockerCount: blockers.length,
    blockers: blockers.map((b) => ({
      id: b.id,
      category: b.category,
      title: b.title,
      state: b.state,
      question: b.question
    })),
    breakdown
  };
}
