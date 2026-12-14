import { sendJson, readJsonBody } from '../http.js';
import { logActivity } from '../db.js';

function validateShareToken(db, res, token) {
  const share = db
    .prepare('SELECT project_id, expires_at, revoked FROM client_shares WHERE token = ?')
    .get(token);

  if (!share) {
    sendJson(res, 404, { error: 'Invalid client link' });
    return null;
  }
  if (share.revoked) {
    sendJson(res, 403, { error: 'This client link has been revoked. Please request a new link.' });
    return null;
  }
  if (share.expires_at && Date.parse(share.expires_at) <= Date.now()) {
    sendJson(res, 410, { error: 'This client link has expired. Please request a new link.' });
    return null;
  }
  return share;
}

export async function handleClientRoutes(req, res, pathname, ctx) {
  const { db, buildFullResponse, applyClientReply, dispatchWebhook } = ctx;

  // Client Portal: Load brief by share token
  const clientGetMatch = pathname.match(/^\/api\/client\/([a-f0-9]+)$/);
  if (clientGetMatch && req.method === 'GET') {
    const share = validateShareToken(db, res, clientGetMatch[1]);
    if (!share) return true;

    const full = buildFullResponse(share.project_id);
    sendJson(res, 200, {
      ok: true,
      project: full.project,
      readiness: full.readiness,
      contradictions: full.contradictions,
      outputs: full.outputs,
      requirements: full.requirements,
      versions: full.versions,
      clientSignoffs: full.clientSignoffs
    });
    return true;
  }

  // Client Portal: Submit reply directly as Client
  const clientReplyMatch = pathname.match(/^\/api\/client\/([a-f0-9]+)\/reply$/);
  if (clientReplyMatch && req.method === 'POST') {
    const share = validateShareToken(db, res, clientReplyMatch[1]);
    if (!share) return true;

    const body = await readJsonBody(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) {
      sendJson(res, 400, { error: 'Reply text is required' });
      return true;
    }

    const result = applyClientReply(share.project_id, text, 'Client');
    sendJson(res, 200, result);
    return true;
  }

  // Client Portal: Digital Sign-off (with version-specific duplicate approval prevention)
  const clientSignoffMatch = pathname.match(/^\/api\/client\/([a-f0-9]+)\/signoff$/);
  if (clientSignoffMatch && req.method === 'POST') {
    const share = validateShareToken(db, res, clientSignoffMatch[1]);
    if (!share) return true;

    const body = await readJsonBody(req);
    const clientName = typeof body.clientName === 'string' ? body.clientName.trim() : '';
    if (!clientName) {
      sendJson(res, 400, { error: 'Client name is required for sign-off' });
      return true;
    }
    const note = typeof body.note === 'string' ? body.note.trim() : '';

    const full = buildFullResponse(share.project_id);
    if (!full.readiness.ready) {
      sendJson(res, 400, {
        error: 'All blocking questions and contradictions must be resolved before sign-off.'
      });
      return true;
    }

    const now = new Date().toISOString();
    let versionNum = full.project.approved_version;
    if (!versionNum) {
      versionNum = 1;
      db.prepare(
        'INSERT INTO versions (project_id, number, approved_time, requirement_snapshot) VALUES (?, ?, ?, ?)'
      ).run(share.project_id, versionNum, now, JSON.stringify(full.requirements));
      db.prepare('UPDATE projects SET approved_version = ?, updated_at = ? WHERE id = ?').run(
        versionNum,
        now,
        share.project_id
      );
    }

    // Prevent duplicate sign-offs for the same approved version
    const existingSignoff = db
      .prepare('SELECT id, client_name, signed_at FROM client_signoffs WHERE project_id = ? AND version_number = ?')
      .get(share.project_id, versionNum);
    if (existingSignoff) {
      sendJson(res, 409, {
        error: `Version ${versionNum} has already been signed off by ${existingSignoff.client_name}.`
      });
      return true;
    }

    db.prepare(
      'INSERT INTO client_signoffs (project_id, version_number, client_name, note, signed_at) VALUES (?, ?, ?, ?, ?)'
    ).run(share.project_id, versionNum, clientName, note || null, now);

    logActivity(db, share.project_id, {
      actor: 'Client',
      actionType: 'client_signoff',
      summary: `Client "${clientName}" signed off Version ${versionNum}`,
      details: note ? { note } : null,
      createdAt: now
    });

    await dispatchWebhook(share.project_id, 'client_signoff', {
      clientName,
      version: versionNum,
      note: note || null
    });

    sendJson(res, 200, { ok: true, ...buildFullResponse(share.project_id) });
    return true;
  }

  return false;
}
