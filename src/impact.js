/**
 * Predictive Scope Impact Engine:
 * 1. Semantic Dependency Graph between features, pages, responsibilities, and deadline
 * 2. Smart Scope Negotiation (effort hours, cost impact, deadline shift, client proposal draft)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ESTIMATES_CONFIG_PATH = path.join(__dirname, '..', 'data', 'estimates_config.json');

const DEFAULT_CONFIG = {
  defaultHourlyRate: 75,
  fallbackRule: {
    effort: [5, 8],
    shiftDays: 1,
    dependsOn: ['pages'],
    affects: ['Pages', 'Definition of done', 'Deadline']
  },
  rules: []
};

export function loadEstimatesConfig(configPath = ESTIMATES_CONFIG_PATH) {
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      defaultHourlyRate: Number(parsed.defaultHourlyRate) || 75,
      fallbackRule: parsed.fallbackRule || DEFAULT_CONFIG.fallbackRule,
      rules: Array.isArray(parsed.rules) ? parsed.rules : []
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

export function saveEstimatesConfig(config, configPath = ESTIMATES_CONFIG_PATH) {
  const sanitized = {
    defaultHourlyRate: Math.min(1000, Math.max(10, Math.round(Number(config.defaultHourlyRate) || 75))),
    fallbackRule: config.fallbackRule || DEFAULT_CONFIG.fallbackRule,
    rules: Array.isArray(config.rules)
      ? config.rules.map((r) => ({
          id: String(r.id || r.label || 'rule').toLowerCase().replace(/[^a-z0-9-]+/g, '-'),
          label: String(r.label || 'Feature Rule').trim(),
          pattern: String(r.pattern || '').trim(),
          effort: [
            Math.max(1, Math.round(Number(r.effort?.[0]) || 4)),
            Math.max(1, Math.round(Number(r.effort?.[1]) || 8))
          ],
          shiftDays: Math.max(0, Math.round(Number(r.shiftDays) || 1)),
          dependsOn: Array.isArray(r.dependsOn) ? r.dependsOn.map(String) : ['pages'],
          affects: Array.isArray(r.affects) ? r.affects.map(String) : ['Pages', 'Deadline']
        }))
      : []
  };
  fs.writeFileSync(configPath, JSON.stringify(sanitized, null, 2), 'utf8');
  return sanitized;
}

function classifyScopeItem(text = '') {
  const cfg = loadEstimatesConfig();
  for (const rule of cfg.rules) {
    if (!rule.pattern) continue;
    try {
      const regex = new RegExp(rule.pattern, 'i');
      if (regex.test(text)) return rule;
    } catch {
      // Skip invalid regex pattern
    }
  }
  return cfg.fallbackRule;
}

/**
 * Build a directed dependency graph from current requirements and pending change alerts.
 */
export function buildDependencyGraph(requirements = [], changeAlerts = []) {
  const nodes = [];
  const edges = [];
  const nodeByTitle = new Map();
  const nodeByCategory = new Map();

  for (const req of requirements) {
    const node = {
      id: `req-${req.id}`,
      reqId: req.id,
      label: req.title,
      value: req.value || null,
      category: req.category,
      state: req.state,
      isPendingChange: false,
      changeType: null
    };
    nodes.push(node);
    nodeByTitle.set(req.title.toLowerCase(), node);
    if (!nodeByCategory.has(req.category)) nodeByCategory.set(req.category, []);
    nodeByCategory.get(req.category).push(node);
  }

  // Add pending ADDED alerts as proposed nodes
  const pendingAlerts = changeAlerts.filter((a) => a.status === 'pending');
  for (const alert of pendingAlerts) {
    if (alert.change_type === 'ADDED') {
      const node = {
        id: `alert-${alert.id}`,
        alertId: alert.id,
        label: alert.title,
        value: alert.proposed_value,
        category: alert.category,
        state: 'Proposed',
        isPendingChange: true,
        changeType: 'ADDED'
      };
      nodes.push(node);
      nodeByTitle.set(alert.title.toLowerCase(), node);
    } else if (alert.requirement_id) {
      const target = nodes.find((n) => n.reqId === alert.requirement_id);
      if (target) {
        target.isPendingChange = true;
        target.changeType = alert.change_type;
      }
    }
  }

  const edgeSet = new Set();
  const addEdge = (fromNode, toNode, label) => {
    if (!fromNode || !toNode || fromNode.id === toNode.id) return;
    const key = `${fromNode.id}->${toNode.id}`;
    if (edgeSet.has(key)) return;
    edgeSet.add(key);
    edges.push({ from: fromNode.id, to: toNode.id, label });
  };

  const deadlineNode = nodeByCategory.get('deadline')?.[0];
  const pagesNode = nodeByCategory.get('pages')?.[0];
  const dodNode = nodeByCategory.get('definition_of_done')?.[0];
  const respNode = nodeByCategory.get('responsibilities')?.[0];
  const paymentMethodNode = nodeByTitle.get('payment methods');
  const loginNode =
    nodeByTitle.get('customer login') ||
    nodeByTitle.get('client portal login') ||
    nodes.find((n) => /login/i.test(n.label));
  const paymentsNode =
    nodeByTitle.get('customer payments') ||
    nodes.find((n) => /payment/i.test(n.label) && n.category === 'features');

  for (const node of nodes) {
    const lower = node.label.toLowerCase();

    if (node.category === 'features' || node.changeType === 'ADDED') {
      if (pagesNode) addEdge(node, pagesNode, 'requires pages');
      if (dodNode) addEdge(node, dodNode, 'verified in DoD');
      if (deadlineNode) addEdge(node, deadlineNode, 'impacts timeline');
    }

    if (/payment|subscription|checkout/i.test(lower)) {
      if (paymentMethodNode) addEdge(node, paymentMethodNode, 'needs gateway');
      if (paymentsNode && paymentsNode.id !== node.id) addEdge(node, paymentsNode, 'extends payments');
      if (/subscription/i.test(lower) && loginNode) addEdge(node, loginNode, 'requires user account');
    }

    if (/order\s+tracking/i.test(lower)) {
      if (loginNode) addEdge(node, loginNode, 'requires customer login');
      if (paymentsNode) addEdge(node, paymentsNode, 'links to orders');
    }

    if (/browsing|gallery|catalog/i.test(lower) && respNode) {
      addEdge(respNode, node, 'supplies assets');
    }

    if (/profile|bios/i.test(lower) && respNode) {
      addEdge(respNode, node, 'supplies bios/photos');
    }
  }

  if (respNode && deadlineNode) {
    addEdge(respNode, deadlineNode, 'content delays launch');
  }

  return { nodes, edges };
}

function formatMoney(amount, currency = 'USD') {
  const sym = currency === 'INR' ? '₹' : '$';
  const locale = currency === 'INR' ? 'en-IN' : 'en-US';
  return `${sym}${Math.abs(Math.round(amount)).toLocaleString(locale)}`;
}

/**
 * Compute effort, cost, calendar-day delay, direct/indirect dependencies, risk level,
 * and a polite client negotiation draft for a scope change alert or What-If proposal.
 */
export function analyzeScopeImpact(change, requirements = [], hourlyRate = 75, currency = 'USD') {
  const curr = currency === 'INR' ? 'INR' : 'USD';
  const sym = curr === 'INR' ? '₹' : '$';
  const rate = Number(hourlyRate) > 0 ? Number(hourlyRate) : 75;
  const label = change.title || change.proposed_value || 'Scope change';
  const changeType = change.change_type || 'ADDED';

  let effortMin = 4;
  let effortMax = 8;
  let deadlineShiftDays = 1;
  let directDependencies = [];
  let indirectDependencies = [];
  let affectedFeatures = [];

  if (changeType === 'REMOVED') {
    const rule = classifyScopeItem(label);
    effortMin = -Math.round(rule.effort[1] * 0.6);
    effortMax = -Math.round(rule.effort[0] * 0.5);
    deadlineShiftDays = -Math.max(1, Math.floor(rule.shiftDays / 2));
    directDependencies = rule.dependsOn || [];
    indirectDependencies = ['Definition of done', 'Deadline'];
    affectedFeatures = rule.affects;
  } else if (changeType === 'CHANGED' && change.category === 'deadline') {
    effortMin = 4;
    effortMax = 10;
    deadlineShiftDays = 0;
    directDependencies = requirements
      .filter((r) => r.state === 'Confirmed' && r.category === 'features')
      .map((r) => r.title);
    indirectDependencies = ['QA & Test Checkout', 'Content & photos delivery'];
    affectedFeatures = directDependencies.length > 0 ? directDependencies : ['All v1 deliverables'];
  } else {
    const rule = classifyScopeItem(`${label} ${change.proposed_value || ''}`);
    effortMin = rule.effort[0];
    effortMax = rule.effort[1];
    deadlineShiftDays = rule.shiftDays;

    const directMatched = new Set();
    for (const req of requirements) {
      const rl = req.title.toLowerCase();
      if (rule.dependsOn.some((d) => rl.includes(d) || req.category === d)) {
        directMatched.add(req.title);
      }
    }
    directDependencies = directMatched.size > 0 ? [...directMatched] : rule.dependsOn;
    indirectDependencies = ['Pages & navigation', 'Definition of done', 'Launch deadline'];
    affectedFeatures = [...new Set([...directDependencies, ...rule.affects])];
  }

  const costMin = effortMin * rate;
  const costMax = effortMax * rate;

  // Suggest new target date if a confirmed deadline exists
  const deadlineReq = requirements.find((r) => r.category === 'deadline' && r.value);
  const suggestedDeadline = shiftDateLabel(deadlineReq?.value, deadlineShiftDays);

  const absEffMin = Math.abs(effortMin);
  const absEffMax = Math.abs(effortMax);

  const costText =
    costMin >= 0
      ? `+${formatMoney(costMin, curr)}–${formatMoney(costMax, curr)}`
      : `-${formatMoney(costMax, curr)}–${formatMoney(costMin, curr)} (savings)`;

  const effortText =
    effortMin >= 0
      ? `+${absEffMin}–${absEffMax} dev hrs`
      : `-${absEffMax}–${absEffMin} dev hrs`;

  const deadlineText =
    deadlineShiftDays > 0
      ? `+${deadlineShiftDays} calendar business day${deadlineShiftDays > 1 ? 's' : ''}${suggestedDeadline ? ` (target: ${suggestedDeadline})` : ''}`
      : deadlineShiftDays < 0
        ? `${deadlineShiftDays} calendar business day${Math.abs(deadlineShiftDays) > 1 ? 's' : ''} earlier`
        : 'Schedule review needed';

  const maxHrs = Math.max(absEffMin, absEffMax);
  const riskLevel =
    changeType === 'REMOVED'
      ? 'Low'
      : maxHrs >= 15 || deadlineShiftDays >= 3 || directDependencies.length >= 3
        ? 'High'
        : maxHrs >= 8 || deadlineShiftDays >= 2
          ? 'Medium'
          : 'Low';

  const explanation =
    `Estimated ${absEffMin}–${absEffMax} development hours at ${sym}${rate}/hr (${curr}), ` +
    `translating to ${Math.abs(deadlineShiftDays)} calendar business day(s) accounting for integration, QA, and ${directDependencies.length} direct dependency link(s).`;

  const negotiationDraft =
    changeType === 'REMOVED'
      ? `Thanks for letting us know about removing "${label}". Removing this reduces estimated development effort by ${absEffMax}–${absEffMin} dev hrs (${costText}) and frees up ${Math.abs(deadlineShiftDays)} calendar business day(s) in the schedule. Please confirm if you'd like us to update the approved brief to reflect this change.`
      : changeType === 'CHANGED' && change.category === 'deadline'
        ? `We noted your request to move the deadline to "${change.proposed_value}". Keeping all current features (${affectedFeatures.slice(0, 3).join(', ')}) on this timeline may require ${effortText} of expedited capacity (${costText}). Would you like to confirm this adjustment or prioritize a smaller v1 scope?`
        : `We'd be happy to add "${label}" to the project. Because it connects directly with ${directDependencies.slice(0, 3).join(', ')}, it adds an estimated ${effortText} (${costText} at ${sym}${rate}/hr) and shifts the launch target by ${deadlineText}. Please reply to approve this scope & timeline update.`;

  return {
    alertId: change.id ?? null,
    changeType,
    title: label,
    currency: curr,
    hourlyRate: rate,
    riskLevel,
    effortHours: { min: effortMin, max: effortMax, label: effortText },
    costImpact: { min: costMin, max: costMax, label: costText },
    calendarDelayDays: deadlineShiftDays,
    deadlineShiftDays,
    suggestedDeadline,
    deadlineLabel: deadlineText,
    directDependencies,
    indirectDependencies,
    affectedDeliverables: affectedFeatures,
    affectedFeatures,
    explanation,
    negotiationDraft
  };
}

function shiftDateLabel(dateStr, daysToAdd) {
  if (!dateStr || !daysToAdd) return null;
  const parsed = Date.parse(`${dateStr} ${new Date().getFullYear()}`);
  if (Number.isNaN(parsed)) return null;
  const d = new Date(parsed);
  d.setDate(d.getDate() + daysToAdd);
  return d.toLocaleDateString('en-US', { day: 'numeric', month: 'long' });
}

export function buildScopeImpactReport(requirements = [], changeAlerts = [], hourlyRate = 75, currency = 'USD') {
  const graph = buildDependencyGraph(requirements, changeAlerts);
  const pendingAlerts = changeAlerts.filter((a) => a.status === 'pending');
  const negotiations = pendingAlerts.map((alert) =>
    analyzeScopeImpact(alert, requirements, hourlyRate, currency)
  );

  return {
    graph,
    negotiations
  };
}
