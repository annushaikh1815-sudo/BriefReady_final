import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDb, getProjectFull, logActivity } from './db.js';
import { SECURITY_HEADERS, HttpError, sendJson, verifyCsrf, validateWebhookUrl } from './http.js';
import { verifyExtractedItems, findQuoteInMessage, buildBriefOutputs } from './verifier.js';
import { extractReplyUpdates } from './extractor.js';
import { computeRequirementConfidence, detectContradictions, computeProjectReadinessScore } from './intelligence.js';
import { buildScopeImpactReport } from './impact.js';
import { createAuthHandler } from './routes/auth.js';
import { handleSettingsRoutes } from './routes/settings.js';
import { handleFeedbackRoutes } from './routes/feedback.js';
import { handleClientRoutes } from './routes/client.js';
import { handleProjectRoutes } from './routes/projects.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

export function createApp({
  dbPath = path.join(__dirname, '..', 'data', 'briefready.db'),
  passcode = process.env.BRIEFREADY_PASSCODE || '',
  fetchFn = fetch,
  dnsLookupFn
} = {}) {
  const db = initDb(dbPath);
  let runtimeGeminiKey = process.env.GEMINI_API_KEY || '';
  const auth = createAuthHandler({ db, passcode });

  function buildFullResponse(projectId) {
    const full = getProjectFull(db, projectId);
    if (!full) return null;

    const requirementsWithConfidence = full.requirements.map((r) => ({
      ...r,
      confidence: computeRequirementConfidence(r)
    }));
    const contradictions = detectContradictions(full.messages, requirementsWithConfidence);
    const readiness = computeProjectReadinessScore(requirementsWithConfidence, contradictions);
    const impact = buildScopeImpactReport(
      requirementsWithConfidence,
      full.changeAlerts,
      full.project.hourly_rate || 75,
      full.project.currency || 'USD'
    );

    return {
      ...full,
      requirements: requirementsWithConfidence,
      contradictions,
      readiness,
      outputs: buildBriefOutputs(requirementsWithConfidence),
      impact
    };
  }

  function applyClientReply(projectId, text, actor = 'You') {
    const full = getProjectFull(db, projectId);
    if (!full) return null;

    const now = new Date().toISOString();
    const msgRes = db
      .prepare('INSERT INTO messages (project_id, text, type, time_received) VALUES (?, ?, ?, ?)')
      .run(projectId, text, 'reply', now);
    const messageId = Number(msgRes.lastInsertRowid);

    const { updates, newItems } = extractReplyUpdates(text, full.requirements);

    for (const upd of updates) {
      const quoteMatch = findQuoteInMessage(text, upd.quote);
      if (!quoteMatch) continue;

      const existing = full.requirements.find((r) => r.id === upd.requirementId);
      if (!existing) continue;

      db.prepare(
        `UPDATE requirements SET state = ?, value = ?, question = NULL, user_note = 0, updated_at = ? WHERE id = ?`
      ).run(upd.newState, upd.newValue, now, existing.id);

      db.prepare(
        `INSERT INTO evidence (requirement_id, message_id, quote, start_pos, end_pos, verified, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`
      ).run(existing.id, messageId, quoteMatch.matchedText, quoteMatch.start, quoteMatch.end, now);

      db.prepare(
        `INSERT INTO history (requirement_id, old_state, new_state, old_value, new_value, old_quote, new_quote, note, changed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        existing.id,
        existing.state,
        upd.newState,
        existing.value,
        upd.newValue,
        existing.evidence?.[0]?.quote || null,
        quoteMatch.matchedText,
        upd.note,
        now
      );
    }

    const { verifiedItems } = verifyExtractedItems(newItems, text);
    let addedCount = 0;
    for (const item of verifiedItems) {
      if (item.state === 'Confirmed' && item.evidence.length > 0) {
        const reqRes = db
          .prepare(
            `INSERT INTO requirements
             (project_id, category, title, value, state, priority, blocking, question, why_ranks_here, user_note, vague_terms, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
          )
          .run(
            projectId,
            item.category,
            item.title,
            item.value,
            item.state,
            item.priority,
            item.blocking ? 1 : 0,
            item.question,
            item.why_ranks_here,
            JSON.stringify(item.vague_terms || []),
            now,
            now
          );
        const reqId = Number(reqRes.lastInsertRowid);
        for (const ev of item.evidence) {
          db.prepare(
            'INSERT INTO evidence (requirement_id, message_id, quote, start_pos, end_pos, verified, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)'
          ).run(reqId, messageId, ev.quote, ev.start_pos, ev.end_pos, now);
        }
        db.prepare(
          `INSERT INTO history (requirement_id, old_state, new_state, old_value, new_value, old_quote, new_quote, note, changed_at)
           VALUES (?, NULL, ?, NULL, ?, NULL, ?, 'Added from client reply', ?)`
        ).run(reqId, item.state, item.value, item.evidence[0]?.quote || null, now);
        addedCount++;
      }
    }

    const updatesApplied = updates.length + addedCount;
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, projectId);
    logActivity(db, projectId, {
      actor,
      actionType: 'reply_applied',
      summary: `Applied client reply (${updatesApplied} update(s))`,
      createdAt: now
    });

    return {
      ok: true,
      updatesApplied,
      ...buildFullResponse(projectId)
    };
  }

  async function dispatchWebhook(projectId, event, payload = {}) {
    try {
      const proj = db.prepare('SELECT id, title, webhook_url FROM projects WHERE id = ?').get(projectId);
      if (!proj?.webhook_url) return { sent: false, reason: 'No webhook configured' };

      const check = await validateWebhookUrl(proj.webhook_url, dnsLookupFn);
      if (!check.valid) {
        logActivity(db, projectId, {
          actor: 'System',
          actionType: 'webhook_blocked',
          summary: `Webhook "${event}" blocked: ${check.error}`
        });
        return { sent: false, reason: check.error };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      const body = JSON.stringify({
        source: 'BriefReady',
        event,
        projectId: proj.id,
        projectTitle: proj.title,
        timestamp: new Date().toISOString(),
        ...payload
      });

      const resp = await fetchFn(check.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        redirect: 'manual',
        signal: controller.signal
      });
      clearTimeout(timer);

      if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
        const msg = 'Redirects are disabled on webhook requests to prevent SSRF';
        logActivity(db, projectId, {
          actor: 'System',
          actionType: 'webhook_blocked',
          summary: `Webhook "${event}" blocked: ${msg}`
        });
        return { sent: false, blocked: true, reason: msg };
      }

      logActivity(db, projectId, {
        actor: 'System',
        actionType: 'webhook_sent',
        summary: `Webhook "${event}" delivered (HTTP ${resp.status})`
      });
      return { sent: resp.ok, status: resp.status };
    } catch (err) {
      logActivity(db, projectId, {
        actor: 'System',
        actionType: 'webhook_failed',
        summary: `Webhook "${event}" failed: ${err.message}`
      });
      return { sent: false, reason: err.message };
    }
  }

  const ctx = {
    db,
    authRequired: auth.authRequired,
    buildFullResponse,
    applyClientReply,
    dispatchWebhook,
    dnsLookupFn,
    getGeminiKey: () => runtimeGeminiKey,
    setGeminiKey: (key) => {
      runtimeGeminiKey = key;
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;

      // CSRF protection for all state-changing API requests
      if (pathname.startsWith('/api/') && !verifyCsrf(req)) {
        return sendJson(res, 403, { error: 'Cross-site request blocked by CSRF protection' });
      }

      if (await auth.handleAuthRoutes(req, res, pathname)) return;

      // Protect PM API routes when passcode is enabled (Client Portal /api/client/* uses its own share token)
      const isPublicApi = pathname === '/api/config' || pathname.startsWith('/api/client/');
      if (pathname.startsWith('/api/') && !isPublicApi && !auth.isAuthenticated(req)) {
        return sendJson(res, 401, { error: 'Passcode required', authRequired: true });
      }

      if (await handleSettingsRoutes(req, res, pathname, ctx)) return;
      if (await handleFeedbackRoutes(req, res, pathname, ctx)) return;
      if (await handleClientRoutes(req, res, pathname, ctx)) return;
      if (await handleProjectRoutes(req, res, pathname, ctx)) return;

      // Static file serving
      if (req.method === 'GET') {
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolvedPublic = path.resolve(PUBLIC_DIR);
        const filePath = path.resolve(resolvedPublic, relPath);
        if (!filePath.startsWith(resolvedPublic) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          return sendJson(res, 404, { error: 'Not found' });
        }
        const ext = path.extname(filePath);
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream'
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      sendJson(res, 404, { error: 'Route not found' });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, { error: err.message || 'Internal server error' });
    }
  });

  server.db = db;
  return server;
}
