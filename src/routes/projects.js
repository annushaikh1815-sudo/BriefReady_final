import crypto from 'node:crypto';
import { sendJson, readJsonBody, validateWebhookUrl } from '../http.js';
import { getProjectFull, logActivity } from '../db.js';
import { verifyExtractedItems, findQuoteInMessage } from '../verifier.js';
import { extractRequirements, detectPostApprovalChanges } from '../extractor.js';
import { analyzeScopeImpact, loadEstimatesConfig } from '../impact.js';

export async function handleProjectRoutes(req, res, pathname, ctx) {
  const { db, buildFullResponse, applyClientReply, dispatchWebhook, getGeminiKey, dnsLookupFn } = ctx;

  if (pathname === '/api/projects' && req.method === 'GET') {
    const projects = db
      .prepare('SELECT id, title, approved_version, created_at, updated_at FROM projects ORDER BY id DESC')
      .all();
    sendJson(res, 200, { projects });
    return true;
  }

  if (pathname === '/api/projects' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const text = typeof body.text === 'string' ? body.text : '';

    const extraction = await extractRequirements(text, {
      apiKey: getGeminiKey(),
      simulateAiFailure: Boolean(body.simulateAiFailure),
      forceFallback: Boolean(body.forceFallback)
    });

    if (!extraction.isProjectRequest) {
      sendJson(res, 200, {
        ok: false,
        noProjectRequest: true,
        reason:
          extraction.noRequestReason ||
          'No project request was found. No requirements were created.',
        inputKept: text,
        fallbackUsed: extraction.fallbackUsed,
        aiError: extraction.aiError
      });
      return true;
    }

    const { verifiedItems, rejectedItems } = verifyExtractedItems(extraction.items, text);
    const now = new Date().toISOString();
    const projectReq = verifiedItems.find((i) => i.category === 'project' && i.value);
    const title = body.title?.trim() || projectReq?.value || 'Untitled Brief';
    const defaultRate = loadEstimatesConfig().defaultHourlyRate || 75;

    const projResult = db
      .prepare(
        'INSERT INTO projects (title, approved_version, hourly_rate, created_at, updated_at) VALUES (?, NULL, ?, ?, ?)'
      )
      .run(title, defaultRate, now, now);
    const projectId = Number(projResult.lastInsertRowid);

    const msgResult = db
      .prepare('INSERT INTO messages (project_id, text, type, time_received) VALUES (?, ?, ?, ?)')
      .run(projectId, text, 'request', now);
    const messageId = Number(msgResult.lastInsertRowid);

    const insertReq = db.prepare(
      `INSERT INTO requirements
       (project_id, category, title, value, state, priority, blocking, question, why_ranks_here, user_note, vague_terms, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
    );
    const insertEv = db.prepare(
      `INSERT INTO evidence (requirement_id, message_id, quote, start_pos, end_pos, verified, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    const insertHist = db.prepare(
      `INSERT INTO history (requirement_id, old_state, new_state, old_value, new_value, old_quote, new_quote, note, changed_at)
       VALUES (?, NULL, ?, NULL, ?, NULL, ?, ?, ?)`
    );

    for (const item of verifiedItems) {
      const reqRes = insertReq.run(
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
        insertEv.run(reqId, messageId, ev.quote, ev.start_pos, ev.end_pos, 1, now);
      }

      insertHist.run(
        reqId,
        item.state,
        item.value,
        item.evidence[0]?.quote || null,
        item.state === 'Rejected'
          ? `Rejected invented quote: "${item.rejectedQuote}"`
          : 'Extracted from initial client request',
        now
      );
    }

    logActivity(db, projectId, {
      actor: 'System',
      actionType: 'brief_created',
      summary: `Created brief "${title}" with ${verifiedItems.length} requirement(s)`,
      details: { source: extraction.source, rejectedCount: rejectedItems.length },
      createdAt: now
    });

    const full = buildFullResponse(projectId);
    sendJson(res, 201, {
      ok: true,
      ...full,
      extractionMeta: {
        source: extraction.source,
        fallbackUsed: extraction.fallbackUsed,
        aiError: extraction.aiError,
        rejectedItems
      }
    });
    return true;
  }

  const projectMatch = pathname.match(/^\/api\/projects\/(\d+)$/);
  if (projectMatch && req.method === 'GET') {
    const projectId = Number(projectMatch[1]);
    const full = buildFullResponse(projectId);
    if (!full) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    sendJson(res, 200, full);
    return true;
  }

  if (projectMatch && req.method === 'DELETE') {
    const projectId = Number(projectMatch[1]);
    const info = db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
    if (info.changes === 0) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    sendJson(res, 200, { ok: true, deletedId: projectId });
    return true;
  }

  const replyMatch = pathname.match(/^\/api\/projects\/(\d+)\/reply$/);
  if (replyMatch && req.method === 'POST') {
    const projectId = Number(replyMatch[1]);
    const body = await readJsonBody(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) {
      sendJson(res, 400, { error: 'Reply text is required' });
      return true;
    }

    const result = applyClientReply(projectId, text, 'You');
    if (!result) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    sendJson(res, 200, result);
    return true;
  }

  const reqPatchMatch = pathname.match(/^\/api\/requirements\/(\d+)$/);
  if (reqPatchMatch && req.method === 'PATCH') {
    const reqId = Number(reqPatchMatch[1]);
    const existing = db.prepare('SELECT * FROM requirements WHERE id = ?').get(reqId);
    if (!existing) {
      sendJson(res, 404, { error: 'Requirement not found' });
      return true;
    }

    const body = await readJsonBody(req);
    const now = new Date().toISOString();
    const action = body.action || 'edit';

    if (action === 'correct_label') {
      const allowed = new Set(['Confirmed', 'Unclear', 'Missing', 'Excluded', 'User note']);
      const nextState = allowed.has(body.state) ? body.state : existing.state;
      db.prepare('UPDATE requirements SET state = ?, updated_at = ? WHERE id = ?').run(
        nextState,
        now,
        reqId
      );
      db.prepare(
        `INSERT INTO history (requirement_id, old_state, new_state, old_value, new_value, old_quote, new_quote, note, changed_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)`
      ).run(reqId, existing.state, nextState, existing.value, existing.value, 'User corrected label while keeping quote visible', now);
    } else {
      const newValue = typeof body.value === 'string' ? body.value.trim() : existing.value;
      db.prepare(
        `UPDATE requirements
         SET value = ?, state = 'User note', user_note = 1, updated_at = ?
         WHERE id = ?`
      ).run(newValue, now, reqId);
      db.prepare(
        `INSERT INTO history (requirement_id, old_state, new_state, old_value, new_value, old_quote, new_quote, note, changed_at)
         VALUES (?, ?, 'User note', ?, ?, NULL, NULL, ?, ?)`
      ).run(reqId, existing.state, existing.value, newValue, 'Edited by user (marked as User note — not client-confirmed without a client quote)', now);
    }

    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, existing.project_id);
    logActivity(db, existing.project_id, {
      actor: 'You',
      actionType: action === 'correct_label' ? 'label_corrected' : 'user_note_saved',
      summary:
        action === 'correct_label'
          ? `Updated "${existing.title}" label to ${body.state}`
          : `Saved User note for "${existing.title}"`,
      createdAt: now
    });
    sendJson(res, 200, { ok: true, ...buildFullResponse(existing.project_id) });
    return true;
  }

  const approveMatch = pathname.match(/^\/api\/projects\/(\d+)\/approve$/);
  if (approveMatch && req.method === 'POST') {
    const projectId = Number(approveMatch[1]);
    const full = getProjectFull(db, projectId);
    if (!full) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }

    const now = new Date().toISOString();
    const nextVersion = (full.project.approved_version || 0) + 1;

    db.prepare(
      'INSERT INTO versions (project_id, number, approved_time, requirement_snapshot) VALUES (?, ?, ?, ?)'
    ).run(projectId, nextVersion, now, JSON.stringify(full.requirements));

    db.prepare('UPDATE projects SET approved_version = ?, updated_at = ? WHERE id = ?').run(
      nextVersion,
      now,
      projectId
    );

    logActivity(db, projectId, {
      actor: 'You',
      actionType: 'brief_approved',
      summary: `Approved Brief as Version ${nextVersion}`,
      createdAt: now
    });

    await dispatchWebhook(projectId, 'brief_approved', { version: nextVersion });

    sendJson(res, 200, { ok: true, ...buildFullResponse(projectId) });
    return true;
  }

  const postApprovalMatch = pathname.match(/^\/api\/projects\/(\d+)\/post-approval-message$/);
  if (postApprovalMatch && req.method === 'POST') {
    const projectId = Number(postApprovalMatch[1]);
    const full = getProjectFull(db, projectId);
    if (!full) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (!full.project.approved_version) {
      sendJson(res, 400, { error: 'Brief must be approved before flagging post-approval scope changes' });
      return true;
    }

    const body = await readJsonBody(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) {
      sendJson(res, 400, { error: 'Message text is required' });
      return true;
    }

    const now = new Date().toISOString();
    const msgRes = db
      .prepare('INSERT INTO messages (project_id, text, type, time_received) VALUES (?, ?, ?, ?)')
      .run(projectId, text, 'post_approval', now);
    const messageId = Number(msgRes.lastInsertRowid);

    const alerts = detectPostApprovalChanges(text, full.requirements);
    for (const alert of alerts) {
      const qMatch = findQuoteInMessage(text, alert.quote);
      db.prepare(
        `INSERT INTO change_alerts
         (project_id, message_id, requirement_id, change_type, category, title, proposed_value, quote, start_pos, end_pos, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
      ).run(
        projectId,
        messageId,
        alert.requirement_id,
        alert.change_type,
        alert.category,
        alert.title,
        alert.proposed_value,
        qMatch ? qMatch.matchedText : alert.quote,
        qMatch ? qMatch.start : -1,
        qMatch ? qMatch.end : -1,
        now
      );
    }

    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, projectId);
    logActivity(db, projectId, {
      actor: 'Client',
      actionType: 'post_approval_message',
      summary:
        alerts.length > 0
          ? `Post-approval message flagged ${alerts.length} scope change(s)`
          : 'Post-approval message logged (no scope changes)',
      createdAt: now
    });
    if (alerts.length > 0) {
      await dispatchWebhook(projectId, 'scope_change_flagged', {
        alertsCreated: alerts.length,
        alerts: alerts.map((a) => ({ type: a.change_type, title: a.title }))
      });
    }
    sendJson(res, 200, {
      ok: true,
      alertsCreated: alerts.length,
      ...buildFullResponse(projectId)
    });
    return true;
  }

  const resolveAlertMatch = pathname.match(/^\/api\/change-alerts\/(\d+)\/resolve$/);
  if (resolveAlertMatch && req.method === 'POST') {
    const alertId = Number(resolveAlertMatch[1]);
    const alert = db.prepare('SELECT * FROM change_alerts WHERE id = ?').get(alertId);
    if (!alert) {
      sendJson(res, 404, { error: 'Change alert not found' });
      return true;
    }
    if (alert.status !== 'pending') {
      sendJson(res, 409, { error: `Change alert already ${alert.status}` });
      return true;
    }

    const body = await readJsonBody(req);
    const decision = body.decision === 'accept' ? 'accept' : 'dismiss';
    const now = new Date().toISOString();

    if (decision === 'dismiss') {
      db.prepare("UPDATE change_alerts SET status = 'dismissed' WHERE id = ?").run(alertId);
      logActivity(db, alert.project_id, {
        actor: 'You',
        actionType: 'change_dismissed',
        summary: `Dismissed scope change: ${alert.title}`,
        createdAt: now
      });
      sendJson(res, 200, { ok: true, ...buildFullResponse(alert.project_id) });
      return true;
    }

    if (alert.change_type === 'ADDED') {
      const reqRes = db
        .prepare(
          `INSERT INTO requirements
           (project_id, category, title, value, state, priority, blocking, question, why_ranks_here, user_note, vague_terms, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'Confirmed', 3, 1, NULL, 'Added after approval', 0, '[]', ?, ?)`
        )
        .run(alert.project_id, alert.category, alert.title, alert.proposed_value, now, now);
      const newReqId = Number(reqRes.lastInsertRowid);

      if (alert.start_pos >= 0) {
        db.prepare(
          'INSERT INTO evidence (requirement_id, message_id, quote, start_pos, end_pos, verified, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)'
        ).run(newReqId, alert.message_id, alert.quote, alert.start_pos, alert.end_pos, now);
      }

      db.prepare(
        `INSERT INTO history (requirement_id, old_state, new_state, old_value, new_value, old_quote, new_quote, note, changed_at)
         VALUES (?, NULL, 'Confirmed', NULL, ?, NULL, ?, 'Added via post-approval change alert', ?)`
      ).run(newReqId, alert.proposed_value, alert.quote, now);
    } else if (alert.change_type === 'CHANGED' && alert.requirement_id) {
      const existing = db.prepare('SELECT * FROM requirements WHERE id = ?').get(alert.requirement_id);
      if (existing) {
        db.prepare(
          `UPDATE requirements SET state = 'Confirmed', value = ?, updated_at = ? WHERE id = ?`
        ).run(alert.proposed_value, now, existing.id);

        if (alert.start_pos >= 0) {
          db.prepare(
            'INSERT INTO evidence (requirement_id, message_id, quote, start_pos, end_pos, verified, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)'
          ).run(existing.id, alert.message_id, alert.quote, alert.start_pos, alert.end_pos, now);
        }

        db.prepare(
          `INSERT INTO history (requirement_id, old_state, new_state, old_value, new_value, old_quote, new_quote, note, changed_at)
           VALUES (?, ?, 'Confirmed', ?, ?, NULL, ?, 'Changed via post-approval change alert', ?)`
        ).run(existing.id, existing.state, existing.value, alert.proposed_value, alert.quote, now);
      }
    } else if (alert.change_type === 'REMOVED' && alert.requirement_id) {
      const existing = db.prepare('SELECT * FROM requirements WHERE id = ?').get(alert.requirement_id);
      if (existing) {
        db.prepare(
          `UPDATE requirements SET state = 'Excluded', value = ?, blocking = 0, updated_at = ? WHERE id = ?`
        ).run(`Removed: ${existing.value || existing.title}`, now, existing.id);

        db.prepare(
          `INSERT INTO history (requirement_id, old_state, new_state, old_value, new_value, old_quote, new_quote, note, changed_at)
           VALUES (?, ?, 'Excluded', ?, 'Removed by client', NULL, ?, 'Removed via post-approval change alert', ?)`
        ).run(existing.id, existing.state, existing.value, alert.quote, now);
      }
    }

    db.prepare("UPDATE change_alerts SET status = 'accepted' WHERE id = ?").run(alertId);

    const updatedFull = getProjectFull(db, alert.project_id);
    const nextVersion = (updatedFull.project.approved_version || 0) + 1;
    db.prepare(
      'INSERT INTO versions (project_id, number, approved_time, requirement_snapshot) VALUES (?, ?, ?, ?)'
    ).run(alert.project_id, nextVersion, now, JSON.stringify(updatedFull.requirements));
    db.prepare('UPDATE projects SET approved_version = ?, updated_at = ? WHERE id = ?').run(
      nextVersion,
      now,
      alert.project_id
    );

    logActivity(db, alert.project_id, {
      actor: 'You',
      actionType: 'change_accepted',
      summary: `Accepted ${alert.change_type}: ${alert.title} -> Version ${nextVersion}`,
      createdAt: now
    });

    sendJson(res, 200, { ok: true, ...buildFullResponse(alert.project_id) });
    return true;
  }

  // Project settings (hourly rate, currency USD/INR, & SSRF-protected HTTPS webhook URL)
  const settingsMatch = pathname.match(/^\/api\/projects\/(\d+)\/settings$/);
  if (settingsMatch && req.method === 'PATCH') {
    const projectId = Number(settingsMatch[1]);
    const existing = db.prepare('SELECT id, hourly_rate, currency, webhook_url FROM projects WHERE id = ?').get(projectId);
    if (!existing) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }

    const body = await readJsonBody(req);
    let nextCurrency = existing.currency || 'USD';
    if (body.currency !== undefined) {
      const c = String(body.currency).toUpperCase();
      if (c !== 'USD' && c !== 'INR') {
        sendJson(res, 400, { error: 'Currency must be USD or INR' });
        return true;
      }
      nextCurrency = c;
    }

    let nextRate = existing.hourly_rate || 75;
    if (body.hourly_rate !== undefined) {
      const rate = Number(body.hourly_rate);
      const maxRate = nextCurrency === 'INR' ? 50000 : 2000;
      if (!Number.isFinite(rate) || rate < 10 || rate > maxRate) {
        sendJson(res, 400, { error: `Hourly rate must be between 10 and ${maxRate} ${nextCurrency}` });
        return true;
      }
      nextRate = Math.round(rate);
    }

    let nextWebhook = existing.webhook_url;
    if (body.webhook_url !== undefined) {
      const rawUrl = typeof body.webhook_url === 'string' ? body.webhook_url.trim() : '';
      if (rawUrl) {
        const check = await validateWebhookUrl(rawUrl, dnsLookupFn);
        if (!check.valid) {
          sendJson(res, 400, { error: check.error });
          return true;
        }
        nextWebhook = check.url;
      } else {
        nextWebhook = null;
      }
    }

    const now = new Date().toISOString();
    db.prepare('UPDATE projects SET hourly_rate = ?, currency = ?, webhook_url = ?, updated_at = ? WHERE id = ?').run(
      nextRate,
      nextCurrency,
      nextWebhook,
      now,
      projectId
    );
    sendJson(res, 200, { ok: true, ...buildFullResponse(projectId) });
    return true;
  }

  // Test Webhook Delivery
  const webhookTestMatch = pathname.match(/^\/api\/projects\/(\d+)\/webhook-test$/);
  if (webhookTestMatch && req.method === 'POST') {
    const projectId = Number(webhookTestMatch[1]);
    const existing = db.prepare('SELECT id, webhook_url FROM projects WHERE id = ?').get(projectId);
    if (!existing) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (!existing.webhook_url) {
      sendJson(res, 400, { error: 'Save a webhook URL before testing' });
      return true;
    }
    const result = await dispatchWebhook(projectId, 'webhook_test', {
      message: 'Test notification from BriefReady'
    });
    sendJson(res, result.sent ? 200 : 502, {
      ok: result.sent,
      ...result,
      ...buildFullResponse(projectId)
    });
    return true;
  }

  // What-If Scope Impact Simulator
  const simMatch = pathname.match(/^\/api\/projects\/(\d+)\/simulate-impact$/);
  if (simMatch && req.method === 'POST') {
    const projectId = Number(simMatch[1]);
    const full = getProjectFull(db, projectId);
    if (!full) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }

    const body = await readJsonBody(req);
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) {
      sendJson(res, 400, { error: 'Feature or change title is required' });
      return true;
    }

    const changeType = ['ADDED', 'CHANGED', 'REMOVED'].includes(body.change_type)
      ? body.change_type
      : 'ADDED';
    const analysis = analyzeScopeImpact(
      { title, proposed_value: title, change_type: changeType, category: body.category || 'features' },
      full.requirements,
      full.project.hourly_rate || 75,
      full.project.currency || 'USD'
    );
    sendJson(res, 200, { ok: true, analysis });
    return true;
  }

  // Client Collaboration: Generate, regenerate, or get active share link (with expiration)
  const shareMatch = pathname.match(/^\/api\/projects\/(\d+)\/share$/);
  if (shareMatch && req.method === 'POST') {
    const projectId = Number(shareMatch[1]);
    const existing = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
    if (!existing) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }

    const body = await readJsonBody(req);
    const regenerate = Boolean(body.regenerate);
    const expiresInHours = Math.min(720, Math.max(1, Number(body.expiresInHours) || 168)); // default 7 days

    let share = db
      .prepare('SELECT token, created_at, expires_at, revoked, revoked_at FROM client_shares WHERE project_id = ?')
      .get(projectId);

    const isExpired = share?.expires_at && Date.parse(share.expires_at) <= Date.now();
    if (!share || regenerate || share.revoked || isExpired) {
      const token = crypto.randomBytes(24).toString('hex');
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + expiresInHours * 3600 * 1000).toISOString();

      if (share) {
        db.prepare(
          'UPDATE client_shares SET token = ?, created_at = ?, expires_at = ?, revoked = 0, revoked_at = NULL WHERE project_id = ?'
        ).run(token, now, expiresAt, projectId);
      } else {
        db.prepare(
          'INSERT INTO client_shares (project_id, token, created_at, expires_at, revoked, revoked_at) VALUES (?, ?, ?, ?, 0, NULL)'
        ).run(projectId, token, now, expiresAt);
      }
      share = { token, created_at: now, expires_at: expiresAt, revoked: false, expired: false };
      logActivity(db, projectId, {
        actor: 'You',
        actionType: regenerate ? 'share_regenerated' : 'share_created',
        summary: regenerate
          ? 'Regenerated client collaboration link (previous link invalidated)'
          : 'Generated client collaboration & sign-off link',
        createdAt: now
      });
    } else {
      share = {
        ...share,
        revoked: Boolean(share.revoked),
        expired: false
      };
    }

    sendJson(res, 200, { ok: true, share });
    return true;
  }

  // Client Collaboration: Revoke active share link
  if (shareMatch && req.method === 'DELETE') {
    const projectId = Number(shareMatch[1]);
    const existing = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
    if (!existing) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    const now = new Date().toISOString();
    const info = db
      .prepare('UPDATE client_shares SET revoked = 1, revoked_at = ? WHERE project_id = ? AND revoked = 0')
      .run(now, projectId);
    if (info.changes > 0) {
      logActivity(db, projectId, {
        actor: 'You',
        actionType: 'share_revoked',
        summary: 'Revoked client collaboration link',
        createdAt: now
      });
    }
    sendJson(res, 200, { ok: true, ...buildFullResponse(projectId) });
    return true;
  }

  return false;
}
