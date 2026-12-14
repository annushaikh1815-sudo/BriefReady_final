import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function initDb(dbPath) {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      approved_version INTEGER DEFAULT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      text TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('request', 'reply', 'post_approval')),
      time_received TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS requirements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      value TEXT,
      state TEXT NOT NULL CHECK (state IN ('Confirmed', 'Unclear', 'Missing', 'Excluded', 'User note', 'Rejected')),
      priority INTEGER NOT NULL DEFAULT 6,
      blocking INTEGER NOT NULL DEFAULT 0,
      question TEXT,
      why_ranks_here TEXT,
      user_note INTEGER NOT NULL DEFAULT 0,
      vague_terms TEXT DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS evidence (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      requirement_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      quote TEXT NOT NULL,
      start_pos INTEGER NOT NULL,
      end_pos INTEGER NOT NULL,
      verified INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      FOREIGN KEY (requirement_id) REFERENCES requirements(id) ON DELETE CASCADE,
      FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      requirement_id INTEGER NOT NULL,
      old_state TEXT,
      new_state TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      old_quote TEXT,
      new_quote TEXT,
      note TEXT,
      changed_at TEXT NOT NULL,
      FOREIGN KEY (requirement_id) REFERENCES requirements(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      number INTEGER NOT NULL,
      approved_time TEXT NOT NULL,
      requirement_snapshot TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS change_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      requirement_id INTEGER,
      change_type TEXT NOT NULL CHECK (change_type IN ('ADDED', 'CHANGED', 'REMOVED')),
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      proposed_value TEXT,
      quote TEXT NOT NULL,
      start_pos INTEGER NOT NULL DEFAULT -1,
      end_pos INTEGER NOT NULL DEFAULT -1,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'dismissed')),
      created_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      actor TEXT NOT NULL DEFAULT 'System',
      action_type TEXT NOT NULL,
      summary TEXT NOT NULL,
      details TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS client_shares (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL UNIQUE,
      token TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS client_signoffs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      version_number INTEGER NOT NULL,
      client_name TEXT NOT NULL,
      note TEXT,
      signed_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS user_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER,
      tester_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'Client / Tester',
      rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
      clarity_score INTEGER NOT NULL DEFAULT 5 CHECK (clarity_score >= 1 AND clarity_score <= 5),
      task_completed INTEGER NOT NULL DEFAULT 1,
      notes TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
  `);

  // Safe migration for existing databases
  const projCols = db.prepare('PRAGMA table_info(projects)').all().map((c) => c.name);
  if (!projCols.includes('hourly_rate')) {
    db.exec('ALTER TABLE projects ADD COLUMN hourly_rate INTEGER NOT NULL DEFAULT 75;');
  }
  if (!projCols.includes('webhook_url')) {
    db.exec('ALTER TABLE projects ADD COLUMN webhook_url TEXT DEFAULT NULL;');
  }
  if (!projCols.includes('currency')) {
    db.exec("ALTER TABLE projects ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD';");
  }

  const shareCols = db.prepare('PRAGMA table_info(client_shares)').all().map((c) => c.name);
  if (!shareCols.includes('expires_at')) {
    db.exec('ALTER TABLE client_shares ADD COLUMN expires_at TEXT DEFAULT NULL;');
  }
  if (!shareCols.includes('revoked')) {
    db.exec('ALTER TABLE client_shares ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0;');
  }
  if (!shareCols.includes('revoked_at')) {
    db.exec('ALTER TABLE client_shares ADD COLUMN revoked_at TEXT DEFAULT NULL;');
  }

  return db;
}

export function checkpointDb(db) {
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch {
    // Ignore if database is already closed or read-only
  }
}

export function logActivity(db, projectId, { actor = 'System', actionType, summary, details = null, createdAt = new Date().toISOString() }) {
  db.prepare(
    `INSERT INTO activity_log (project_id, actor, action_type, summary, details, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(projectId, actor, actionType, summary, details ? JSON.stringify(details) : null, createdAt);
}

export function getProjectFull(db, projectId) {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  if (!project) return null;

  const messages = db
    .prepare('SELECT * FROM messages WHERE project_id = ? ORDER BY id ASC')
    .all(projectId);

  const requirements = db
    .prepare('SELECT * FROM requirements WHERE project_id = ? ORDER BY priority ASC, id ASC')
    .all(projectId);

  const reqIds = requirements.map((r) => r.id);
  const evidenceByReq = new Map();
  const historyByReq = new Map();

  if (reqIds.length > 0) {
    const allEvidence = db
      .prepare(
        `SELECT e.*, m.type as message_type, m.time_received as message_time
         FROM evidence e
         JOIN messages m ON e.message_id = m.id
         WHERE m.project_id = ?
         ORDER BY e.id ASC`
      )
      .all(projectId);

    for (const ev of allEvidence) {
      if (!evidenceByReq.has(ev.requirement_id)) {
        evidenceByReq.set(ev.requirement_id, []);
      }
      evidenceByReq.get(ev.requirement_id).push(ev);
    }

    const allHistory = db
      .prepare(
        `SELECT h.*
         FROM history h
         JOIN requirements r ON h.requirement_id = r.id
         WHERE r.project_id = ?
         ORDER BY h.id ASC`
      )
      .all(projectId);

    for (const h of allHistory) {
      if (!historyByReq.has(h.requirement_id)) {
        historyByReq.set(h.requirement_id, []);
      }
      historyByReq.get(h.requirement_id).push(h);
    }
  }

  const enrichedRequirements = requirements.map((r) => ({
    ...r,
    blocking: Boolean(r.blocking),
    user_note: Boolean(r.user_note),
    vague_terms: safeJsonParse(r.vague_terms, []),
    evidence: evidenceByReq.get(r.id) || [],
    history: historyByReq.get(r.id) || []
  }));

  const versions = db
    .prepare('SELECT * FROM versions WHERE project_id = ? ORDER BY number DESC')
    .all(projectId)
    .map((v) => ({
      ...v,
      requirement_snapshot: safeJsonParse(v.requirement_snapshot, [])
    }));

  const changeAlerts = db
    .prepare('SELECT * FROM change_alerts WHERE project_id = ? ORDER BY id ASC')
    .all(projectId);

  const activityLog = db
    .prepare('SELECT * FROM activity_log WHERE project_id = ? ORDER BY id DESC LIMIT 100')
    .all(projectId)
    .map((a) => ({
      ...a,
      details: safeJsonParse(a.details, null)
    }));

  const rawShare = db
    .prepare('SELECT token, created_at, expires_at, revoked, revoked_at FROM client_shares WHERE project_id = ?')
    .get(projectId);
  const clientShare = rawShare
    ? {
        ...rawShare,
        revoked: Boolean(rawShare.revoked),
        expired: Boolean(rawShare.expires_at && Date.parse(rawShare.expires_at) <= Date.now())
      }
    : null;

  const clientSignoffs = db
    .prepare('SELECT * FROM client_signoffs WHERE project_id = ? ORDER BY id DESC')
    .all(projectId);

  return {
    project,
    messages,
    requirements: enrichedRequirements,
    versions,
    changeAlerts,
    activityLog,
    clientShare,
    clientSignoffs
  };
}

function safeJsonParse(str, fallback) {
  try {
    return str ? JSON.parse(str) : fallback;
  } catch {
    return fallback;
  }
}
