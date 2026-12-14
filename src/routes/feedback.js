import { sendJson, readJsonBody } from '../http.js';
import { logActivity } from '../db.js';

export async function handleFeedbackRoutes(req, res, pathname, { db }) {
  if (pathname === '/api/feedback' && req.method === 'GET') {
    const rows = db
      .prepare('SELECT * FROM user_feedback ORDER BY id DESC')
      .all()
      .map((r) => ({ ...r, task_completed: Boolean(r.task_completed) }));
    const count = rows.length;
    const avgRating = count > 0 ? Number((rows.reduce((s, r) => s + r.rating, 0) / count).toFixed(1)) : 0;
    const avgClarity = count > 0 ? Number((rows.reduce((s, r) => s + r.clarity_score, 0) / count).toFixed(1)) : 0;
    const completionRate = count > 0 ? Math.round((rows.filter((r) => r.task_completed).length / count) * 100) : 0;
    sendJson(res, 200, {
      feedback: rows,
      summary: { count, target: 5, avgRating, avgClarity, completionRate }
    });
    return true;
  }

  if (pathname === '/api/feedback' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const testerName = typeof body.tester_name === 'string' ? body.tester_name.trim() : '';
    if (!testerName) {
      sendJson(res, 400, { error: 'Tester name is required' });
      return true;
    }

    const rating = Math.min(5, Math.max(1, Math.round(Number(body.rating) || 5)));
    const clarity = Math.min(5, Math.max(1, Math.round(Number(body.clarity_score) || 5)));
    const taskCompleted = body.task_completed === false ? 0 : 1;
    const role = typeof body.role === 'string' && body.role.trim() ? body.role.trim() : 'Client / Tester';
    const notes = typeof body.notes === 'string' ? body.notes.trim() : '';
    const projectId = Number(body.project_id) || null;
    const now = new Date().toISOString();

    const info = db
      .prepare(
        `INSERT INTO user_feedback (project_id, tester_name, role, rating, clarity_score, task_completed, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(projectId, testerName, role, rating, clarity, taskCompleted, notes || null, now);

    if (projectId) {
      const exists = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
      if (exists) {
        logActivity(db, projectId, {
          actor: 'System',
          actionType: 'user_testing',
          summary: `Recorded user test feedback from ${testerName} (${rating}/5)`,
          createdAt: now
        });
      }
    }

    sendJson(res, 201, { ok: true, id: Number(info.lastInsertRowid) });
    return true;
  }

  const feedbackDelMatch = pathname.match(/^\/api\/feedback\/(\d+)$/);
  if (feedbackDelMatch && req.method === 'DELETE') {
    const id = Number(feedbackDelMatch[1]);
    const info = db.prepare('DELETE FROM user_feedback WHERE id = ?').run(id);
    if (info.changes === 0) {
      sendJson(res, 404, { error: 'Feedback entry not found' });
      return true;
    }
    sendJson(res, 200, { ok: true, deletedId: id });
    return true;
  }

  return false;
}
