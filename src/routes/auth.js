import { sendJson } from '../http.js';

export function createAuthHandler() {
  function isAuthenticated() {
    return true;
  }

  async function handleAuthRoutes(req, res, pathname) {
    if (pathname === '/api/auth/status' && req.method === 'GET') {
      sendJson(res, 200, {
        authRequired: false,
        authenticated: true
      });
      return true;
    }

    if (pathname === '/api/auth/login' && req.method === 'POST') {
      sendJson(res, 200, { ok: true, authRequired: false, authenticated: true });
      return true;
    }

    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      sendJson(res, 200, { ok: true, authenticated: true });
      return true;
    }

    return false;
  }

  return { authRequired: false, isAuthenticated, handleAuthRoutes };
}
