import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendJson, readJsonBody } from '../http.js';
import { loadVagueTerms } from '../verifier.js';
import { loadEstimatesConfig, saveEstimatesConfig } from '../impact.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST_REQUESTS_PATH = path.join(__dirname, '..', '..', 'data', 'test_requests.json');

export async function handleSettingsRoutes(req, res, pathname, ctx) {
  if (pathname === '/api/config' && req.method === 'GET') {
    const testRequests = safeReadJson(TEST_REQUESTS_PATH, []);
    const vagueTerms = loadVagueTerms();
    sendJson(res, 200, {
      aiConfigured: Boolean(ctx.getGeminiKey()),
      authRequired: ctx.authRequired,
      testRequests,
      vagueTermsCount: vagueTerms.length
    });
    return true;
  }

  if (pathname === '/api/settings/ai' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const key = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    ctx.setGeminiKey(key);
    sendJson(res, 200, {
      ok: true,
      aiConfigured: Boolean(ctx.getGeminiKey())
    });
    return true;
  }

  if (pathname === '/api/estimates-config' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, config: loadEstimatesConfig() });
    return true;
  }

  if (pathname === '/api/estimates-config' && req.method === 'PUT') {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') {
      sendJson(res, 400, { error: 'Invalid estimates configuration payload' });
      return true;
    }
    const saved = saveEstimatesConfig(body);
    sendJson(res, 200, { ok: true, config: saved });
    return true;
  }

  return false;
}

function safeReadJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}
