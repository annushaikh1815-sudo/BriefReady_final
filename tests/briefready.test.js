import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { verifyExtractedItems, findQuoteInMessage } from '../src/verifier.js';
import { extractRequirements } from '../src/extractor.js';

function createTestServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'briefready-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const server = createApp({ dbPath });
  return { server, tmpDir };
}

async function startServer(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

test('Test 1: Invented quote returned -> Rejected; point not auto-confirmed', () => {
  const message = 'I want a website for my bakery.';
  const { verifiedItems, rejectedItems } = verifyExtractedItems(
    [
      {
        category: 'deadline',
        title: 'Deadline',
        state: 'Confirmed',
        value: '1 December',
        quotes: ['must be live by 1 December'],
        blocking: true
      }
    ],
    message
  );

  assert.equal(rejectedItems.length, 1);
  assert.equal(verifiedItems[0].state, 'Rejected');
  assert.notEqual(verifiedItems[0].state, 'Confirmed');
  assert.equal(verifiedItems[0].evidence.length, 0);
});

test('Test 2 & 3: Worked example ("ASAP", missing pages and content owner)', async () => {
  const { server } = createTestServer();
  const baseUrl = await startServer(server);
  try {
    const res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'I want an online shopping website for my clothing business. It should look modern, have customer login and product browsing, and should be completed ASAP. I also want customers to make payments.'
      })
    });
    const data = await res.json();
    assert.equal(res.status, 201);
    assert.equal(data.ok, true);
    assert.equal(data.readiness.ready, false);

    const deadline = data.requirements.find((r) => r.category === 'deadline');
    assert.equal(deadline.state, 'Unclear');
    assert.match(deadline.question, /date/i);

    const pages = data.requirements.find((r) => r.category === 'pages');
    const resp = data.requirements.find((r) => r.category === 'responsibilities');
    assert.equal(pages.state, 'Missing');
    assert.equal(resp.state, 'Missing');
  } finally {
    server.close();
  }
});

test('Test 4 & 5: Reply loop updates deadline with history; post-approval change flagged as Added', async () => {
  const { server } = createTestServer();
  const baseUrl = await startServer(server);
  try {
    // 1. Initial request
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'I want an online shopping website for my clothing business. It should look modern, have customer login and product browsing, and should be completed ASAP. I also want customers to make payments.'
      })
    });
    const created = await createRes.json();
    const projectId = created.project.id;

    // 2. Client reply gives launch date
    const replyRes = await fetch(`${baseUrl}/api/projects/${projectId}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Please launch by 15 January. Use Stripe and PayPal. Pages: Home, Shop, Cart, Checkout. We will supply all product photos and text. Done means live on our domain.'
      })
    });
    const replied = await replyRes.json();
    const deadline = replied.requirements.find((r) => r.category === 'deadline');
    assert.equal(deadline.state, 'Confirmed');
    assert.equal(deadline.value, '15 January');
    assert.ok(deadline.history.some((h) => h.note.includes('old value kept')));
    assert.equal(replied.readiness.ready, true);

    // 3. Approve brief v1
    const approveRes = await fetch(`${baseUrl}/api/projects/${projectId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    const approved = await approveRes.json();
    assert.equal(approved.project.approved_version, 1);
    assert.equal(approved.versions.length, 1);

    // 4. Post-approval message: "Add order tracking."
    const postRes = await fetch(`${baseUrl}/api/projects/${projectId}/post-approval-message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Add order tracking.' })
    });
    const postData = await postRes.json();
    assert.equal(postData.changeAlerts.length, 1);
    assert.equal(postData.changeAlerts[0].change_type, 'ADDED');
    assert.equal(postData.changeAlerts[0].status, 'pending');

    // 5. Accept change -> creates v2, keeps v1 unchanged
    const acceptRes = await fetch(
      `${baseUrl}/api/change-alerts/${postData.changeAlerts[0].id}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'accept' })
      }
    );
    const accepted = await acceptRes.json();
    assert.equal(accepted.project.approved_version, 2);
    assert.equal(accepted.versions.length, 2);
    assert.ok(accepted.requirements.some((r) => r.title === 'Order tracking' && r.state === 'Confirmed'));
  } finally {
    server.close();
  }
});

test('Test 6: AI service fails -> Retry once, then input kept and fallback clearly shown', async () => {
  let callCount = 0;
  const mockFetch = async () => {
    callCount++;
    return { ok: false, status: 503, json: async () => ({}) };
  };

  const res = await extractRequirements(
    'I need a portfolio website completed ASAP.',
    { apiKey: 'test-key', fetchFn: mockFetch }
  );

  assert.equal(callCount, 2); // retried once
  assert.equal(res.fallbackUsed, true);
  assert.ok(res.aiError);
  assert.ok(res.items.some((i) => i.category === 'deadline' && i.state === 'Unclear'));
});

test('Difficult inputs: empty/unrelated text, conflicting statements, No payments needed, User note', async () => {
  const { server } = createTestServer();
  const baseUrl = await startServer(server);
  try {
    // Empty / unrelated text
    const emptyRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello there!' })
    });
    const emptyData = await emptyRes.json();
    assert.equal(emptyData.noProjectRequest, true);

    // Conflicting statements + No payments needed
    const conflictRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Build a booking website for our dental clinic. No payments needed. Launch by 1 March. Actually launch by 15 April.'
      })
    });
    const conflictData = await conflictRes.json();
    const deadline = conflictData.requirements.find((r) => r.category === 'deadline');
    assert.equal(deadline.state, 'Unclear');
    assert.equal(deadline.evidence.length, 2);

    const exclusion = conflictData.requirements.find((r) => r.state === 'Excluded');
    assert.ok(exclusion);
    assert.match(exclusion.value, /no payments needed/i);

    // User edit marked as User note
    const editRes = await fetch(`${baseUrl}/api/requirements/${deadline.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'edit', value: '20 April (tentative)' })
    });
    const edited = await editRes.json();
    const editedDeadline = edited.requirements.find((r) => r.id === deadline.id);
    assert.equal(editedDeadline.state, 'User note');
    assert.equal(editedDeadline.user_note, true);
  } finally {
    server.close();
  }
});

test('Quote verification normalises spaces and case', () => {
  const match = findQuoteInMessage('We want   Customer\nLogin   please.', 'customer login');
  assert.ok(match);
  assert.equal(match.matchedText, 'Customer\nLogin');
});


test('Proof Intelligence Engine: confidence scoring, contradictions, and readiness score', async () => {
  const { server } = createTestServer();
  const baseUrl = await startServer(server);
  try {
    const res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Build a booking website for our clinic. No payments needed, but also add Stripe checkout. Launch by 1 March or 15 April. Budget $2,000 or $5,000.'
      })
    });
    const data = await res.json();
    assert.equal(data.ok, true);

    // Every requirement has a confidence score & level
    for (const req of data.requirements) {
      assert.equal(typeof req.confidence?.score, 'number');
      assert.ok(['High', 'Medium', 'Low'].includes(req.confidence?.level));
    }

    // Contradictions detected for deadline, payments, and budget
    assert.ok(data.contradictions.length >= 2);
    assert.equal(typeof data.readiness.score, 'number');
    assert.equal(data.readiness.ready, false);
    assert.ok(data.readiness.score < 85);
  } finally {
    server.close();
  }
});

test('Predictive Scope Impact Engine: dependency graph, negotiation, and simulation', async () => {
  const { server } = createTestServer();
  const baseUrl = await startServer(server);
  try {
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Build an online shopping website with customer login, product browsing, and customer payments via Stripe. Pages: Home, Shop, Cart, Checkout. Launch by 15 January. We will provide photos and text. Done means live on our domain.'
      })
    });
    const created = await createRes.json();
    const projectId = created.project.id;

    // Dependency graph has nodes and edges
    assert.ok(created.impact.graph.nodes.length >= 5);
    assert.ok(created.impact.graph.edges.length >= 3);

    // Update hourly rate
    const rateRes = await fetch(`${baseUrl}/api/projects/${projectId}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hourly_rate: 100 })
    });
    const rated = await rateRes.json();
    assert.equal(rated.project.hourly_rate, 100);

    // Simulate What-If scope change
    const simRes = await fetch(`${baseUrl}/api/projects/${projectId}/simulate-impact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Order tracking', change_type: 'ADDED' })
    });
    const sim = await simRes.json();
    assert.equal(sim.ok, true);
    assert.equal(sim.analysis.hourlyRate, 100);
    assert.ok(sim.analysis.effortHours.min > 0);
    assert.ok(sim.analysis.costImpact.min >= 1000);
    assert.ok(sim.analysis.deadlineShiftDays > 0);
    assert.match(sim.analysis.negotiationDraft, /Order tracking/i);

    // Approve and trigger post-approval change alert with negotiation
    await fetch(`${baseUrl}/api/projects/${projectId}/approve`, { method: 'POST', body: '{}' });
    const postRes = await fetch(`${baseUrl}/api/projects/${projectId}/post-approval-message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Add order tracking.' })
    });
    const postData = await postRes.json();
    assert.equal(postData.alertsCreated, 1);
    assert.equal(postData.impact.negotiations.length, 1);
    assert.equal(postData.impact.negotiations[0].hourlyRate, 100);

    // Accept alert once; second resolve attempt returns 409 (idempotency guard)
    const alertId = postData.changeAlerts[0].id;
    const accRes = await fetch(`${baseUrl}/api/change-alerts/${alertId}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'accept' })
    });
    assert.equal(accRes.status, 200);

    const dupRes = await fetch(`${baseUrl}/api/change-alerts/${alertId}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'accept' })
    });
    assert.equal(dupRes.status, 409);
  } finally {
    server.close();
  }
});

test('Smart Client Agreement & Persistence across DB/server restart', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'briefready-persist-'));
  const dbPath = path.join(tmpDir, 'persist.db');

  let projectId;
  let shareToken;

  // Session 1: Create brief, share link, client replies, client signs off
  {
    const server1 = createApp({ dbPath });
    await new Promise((resolve) => server1.listen(0, '127.0.0.1', resolve));
    const port1 = server1.address().port;
    const baseUrl1 = `http://127.0.0.1:${port1}`;

    try {
      const createRes = await fetch(`${baseUrl1}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'I want an online shopping website for my clothing business. Launch ASAP. I also want customers to make payments.'
        })
      });
      const created = await createRes.json();
      projectId = created.project.id;

      const shareRes = await fetch(`${baseUrl1}/api/projects/${projectId}/share`, {
        method: 'POST',
        body: '{}'
      });
      const shareData = await shareRes.json();
      shareToken = shareData.share.token;
      assert.ok(shareToken);

      // Client replies via Client Portal endpoint
      const clientReplyRes = await fetch(`${baseUrl1}/api/client/${shareToken}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Launch by 15 January. Use Stripe and PayPal. Pages: Home, Shop, Cart, Checkout. We will supply all product photos and text. Done means live on our domain.'
        })
      });
      const replied = await clientReplyRes.json();
      assert.equal(replied.readiness.ready, true);

      // Client digitally signs off
      const signRes = await fetch(`${baseUrl1}/api/client/${shareToken}/signoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientName: 'Sarah Chen', note: 'Approved for v1 launch' })
      });
      const signed = await signRes.json();
      assert.equal(signed.ok, true);
      assert.equal(signed.clientSignoffs.length, 1);
      assert.equal(signed.clientSignoffs[0].client_name, 'Sarah Chen');
      assert.ok(signed.activityLog.some((a) => a.actor === 'Client' && a.action_type === 'client_signoff'));
    } finally {
      server1.db.close();
      server1.close();
    }
  }

  // Session 2: Restart server with the SAME dbPath and verify full persistence
  {
    const server2 = createApp({ dbPath });
    await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
    const port2 = server2.address().port;
    const baseUrl2 = `http://127.0.0.1:${port2}`;

    try {
      const fetchRes = await fetch(`${baseUrl2}/api/projects/${projectId}`);
      const reloaded = await fetchRes.json();
      assert.equal(reloaded.project.approved_version, 1);
      assert.equal(reloaded.clientSignoffs.length, 1);
      assert.equal(reloaded.clientSignoffs[0].client_name, 'Sarah Chen');
      assert.equal(reloaded.clientShare.token, shareToken);
      assert.ok(reloaded.activityLog.length >= 4);
      assert.equal(reloaded.readiness.ready, true);
    } finally {
      server2.db.close();
      server2.close();
    }
  }
});


test('5-User Testing Feedback Tracker & Expanded Domain Extraction', async () => {
  const { server } = createTestServer();
  const baseUrl = await startServer(server);
  try {
    // Expanded domain extraction: Admin dashboard + API integration + Notifications
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Build a SaaS web app with an admin dashboard, API integration, and email notifications. Launch by 10 May.'
      })
    });
    const created = await createRes.json();
    assert.equal(created.ok, true);
    const titles = created.requirements.map((r) => r.title);
    assert.ok(titles.includes('Admin dashboard'));
    assert.ok(titles.includes('API integration'));
    assert.ok(titles.includes('Notifications & alerts'));

    // Record 2 user test sessions
    for (const [name, rating] of [['Alice', 5], ['Bob', 4]]) {
      const fbRes = await fetch(`${baseUrl}/api/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project_id: created.project.id,
          tester_name: name,
          role: 'Client',
          rating,
          clarity_score: 5,
          task_completed: true,
          notes: 'Very easy to understand'
        })
      });
      assert.equal(fbRes.status, 201);
    }

    const listRes = await fetch(`${baseUrl}/api/feedback`);
    const listData = await listRes.json();
    assert.equal(listData.summary.count, 2);
    assert.equal(listData.summary.avgRating, 4.5);
    assert.equal(listData.summary.completionRate, 100);

    // Delete one entry
    const delRes = await fetch(`${baseUrl}/api/feedback/${listData.feedback[0].id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
  } finally {
    server.db.close();
    server.close();
  }
});

test('Direct Workspace Access (No Passcode Prompt) & Frontend E2E Asset Integrity', async () => {
  const { server } = createTestServer();
  const baseUrl = await startServer(server);

  try {
    // 1. Auth status reports open access with no password prompt
    const authStatus = await (await fetch(`${baseUrl}/api/auth/status`)).json();
    assert.equal(authStatus.authRequired, false);
    assert.equal(authStatus.authenticated, true);

    const projRes = await fetch(`${baseUrl}/api/projects`);
    assert.equal(projRes.status, 200);

    // 2. Verify frontend assets serve with security headers and key UI IDs (and no auth-lock-modal)
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    const html = await htmlRes.text();
    assert.equal(html.includes('id="auth-lock-modal"'), false);
    for (const id of [
      'readiness-score-pill',
      'contradictions-box',
      'dependency-graph-wrap',
      'sim-run-btn',
      'export-md-btn',
      'feedback-form',
      'client-portal-section'
    ]) {
      assert.ok(html.includes(`id="${id}"`), `Missing UI element #${id}`);
    }
  } finally {
    server.db.close();
    server.close();
  }
});

test('Webhook configuration, test delivery, and approval notification', async () => {
  const receivedWebhooks = [];
  const mockFetch = async (url, opts) => {
    receivedWebhooks.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200 };
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'briefready-hook-'));
  const dbPath = path.join(tmpDir, 'hook.db');
  const server = createApp({
    dbPath,
    fetchFn: mockFetch,
    dnsLookupFn: async () => [{ address: '93.184.216.34' }]
  });
  const baseUrl = await startServer(server);

  try {
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Build a portfolio website. Pages: Home, About. Launch by 15 January. We will supply all photos. Done means live on our domain.'
      })
    });
    const created = await createRes.json();
    const projectId = created.project.id;

    // Save webhook URL
    const saveRes = await fetch(`${baseUrl}/api/projects/${projectId}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhook_url: 'https://hooks.example.com/briefready' })
    });
    assert.equal(saveRes.status, 200);

    // Send test notification
    const testRes = await fetch(`${baseUrl}/api/projects/${projectId}/webhook-test`, {
      method: 'POST',
      body: '{}'
    });
    assert.equal(testRes.status, 200);
    assert.equal(receivedWebhooks.length, 1);
    assert.equal(receivedWebhooks[0].body.event, 'webhook_test');

    // Approve brief -> triggers brief_approved webhook
    const appRes = await fetch(`${baseUrl}/api/projects/${projectId}/approve`, {
      method: 'POST',
      body: '{}'
    });
    assert.equal(appRes.status, 200);
    assert.equal(receivedWebhooks.length, 2);
    assert.equal(receivedWebhooks[1].body.event, 'brief_approved');
  } finally {
    server.db.close();
    server.close();
  }
});


test('Security hardening: CSRF, SSRF webhook blocking, CSP header, and 1 MB body cap', async () => {
  const { server } = createTestServer();
  const baseUrl = await startServer(server);
  try {
    // 1. CSP header present
    const homeRes = await fetch(`${baseUrl}/`);
    assert.ok(homeRes.headers.get('content-security-policy')?.includes("default-src 'self'"));

    // 2. CSRF blocks cross-site POST
    const csrfRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example.com'
      },
      body: JSON.stringify({ text: 'Build a website' })
    });
    assert.equal(csrfRes.status, 403);

    // 3. 1 MB request body cap returns 413
    const hugeBody = JSON.stringify({ text: 'a'.repeat(1024 * 1024 + 500) });
    const hugeRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: hugeBody
    });
    assert.equal(hugeRes.status, 413);

    // 4. Create project & test SSRF blocking on webhook_url
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Build a portfolio website with contact form.' })
    });
    const created = await createRes.json();
    const pid = created.project.id;

    for (const badUrl of [
      'http://hooks.example.com/hook',
      'https://localhost/hook',
      'https://127.0.0.1/hook',
      'https://10.0.0.5/hook',
      'https://192.168.1.10/hook',
      'https://169.254.169.254/latest/meta-data'
    ]) {
      const badRes = await fetch(`${baseUrl}/api/projects/${pid}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ webhook_url: badUrl })
      });
      assert.equal(badRes.status, 400, `Expected SSRF block for ${badUrl}`);
    }

    // 5. Estimates config endpoint & improved non-project rejection
    const estRes = await fetch(`${baseUrl}/api/estimates-config`);
    const estData = await estRes.json();
    assert.equal(estData.ok, true);
    assert.ok(Array.isArray(estData.config.rules));
    assert.ok(estData.config.rules.length >= 5);

    const nonProjectRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'I want coffee and need some sleep today.' })
    });
    const nonProj = await nonProjectRes.json();
    assert.equal(nonProj.noProjectRequest, true);
  } finally {
    server.db.close();
    server.close();
  }
});


test('Conditional & Future requirements are never Confirmed and include Evidence Tiers', async () => {
  const { server } = createTestServer();
  const baseUrl = await startServer(server);
  try {
    const res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Build an online store for our bakery. If budget allows, add order tracking. Maybe later add multi-language support in phase 2.'
      })
    });
    const data = await res.json();
    assert.equal(data.ok, true);

    const conditional = data.requirements.find((r) => r.title === 'Conditional requirement');
    assert.ok(conditional);
    assert.equal(conditional.state, 'Unclear');
    assert.equal(conditional.confidence.needsHumanReview, true);

    const future = data.requirements.find((r) => r.title === 'Future / Phase 2 item');
    assert.ok(future);
    assert.equal(future.state, 'Excluded');

    // Ensure order tracking & multi-language from conditional/future sentences were NOT Confirmed
    assert.equal(
      data.requirements.some((r) => r.title === 'Order tracking' && r.state === 'Confirmed'),
      false
    );
    assert.equal(
      data.requirements.some((r) => r.title === 'Multi-language support' && r.state === 'Confirmed'),
      false
    );
  } finally {
    server.db.close();
    server.close();
  }
});

test('Webhook DNS failure & redirect blocking (SSRF protection)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'briefready-ssrf-'));
  const dbPath = path.join(tmpDir, 'ssrf.db');
  let failDns = true;
  const server = createApp({
    dbPath,
    dnsLookupFn: async () => {
      if (failDns) throw new Error('ENOTFOUND');
      return [{ address: '93.184.216.34' }];
    },
    fetchFn: async () => ({ ok: false, status: 302, type: 'opaqueredirect' })
  });
  const baseUrl = await startServer(server);

  try {
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Build a portfolio website with contact form.' })
    });
    const created = await createRes.json();
    const pid = created.project.id;

    // 1. DNS failure fails closed (400)
    const dnsFailRes = await fetch(`${baseUrl}/api/projects/${pid}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhook_url: 'https://nonexistent.invalid/hook' })
    });
    assert.equal(dnsFailRes.status, 400);

    // 2. DNS succeeds -> save webhook -> redirect response is blocked
    failDns = false;
    const saveRes = await fetch(`${baseUrl}/api/projects/${pid}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhook_url: 'https://hooks.example.com/redirect' })
    });
    assert.equal(saveRes.status, 200);

    const testRes = await fetch(`${baseUrl}/api/projects/${pid}/webhook-test`, {
      method: 'POST',
      body: '{}'
    });
    const testData = await testRes.json();
    assert.equal(testData.blocked, true);
    assert.match(testData.reason, /redirects are disabled/i);
  } finally {
    server.db.close();
    server.close();
  }
});

test('Client link expiration, revocation, regeneration, duplicate sign-off, INR scope & multi-project isolation', async () => {
  const { server } = createTestServer();
  const baseUrl = await startServer(server);
  try {
    // Create Project A & Project B
    const p1Res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Build a portfolio website. Pages: Home, About. Launch by 15 January. We will supply all photos. Done means live on our domain.'
      })
    });
    const p1 = await p1Res.json();
    const p2Res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Build an e-commerce store with customer login.' })
    });
    const p2 = await p2Res.json();

    // INR Currency & Scope Simulation
    const currRes = await fetch(`${baseUrl}/api/projects/${p1.project.id}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currency: 'INR', hourly_rate: 2000 })
    });
    assert.equal(currRes.status, 200);

    const simRes = await fetch(`${baseUrl}/api/projects/${p1.project.id}/simulate-impact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Order tracking', change_type: 'ADDED' })
    });
    const sim = await simRes.json();
    assert.equal(sim.analysis.currency, 'INR');
    assert.match(sim.analysis.costImpact.label, /₹/);
    assert.ok(['Low', 'Medium', 'High'].includes(sim.analysis.riskLevel));
    assert.ok(Array.isArray(sim.analysis.directDependencies));
    assert.ok(Array.isArray(sim.analysis.indirectDependencies));

    // Share link -> Revoke -> 403
    const share1 = await (await fetch(`${baseUrl}/api/projects/${p1.project.id}/share`, { method: 'POST', body: '{}' })).json();
    const tok1 = share1.share.token;

    await fetch(`${baseUrl}/api/projects/${p1.project.id}/share`, { method: 'DELETE' });
    const revRes = await fetch(`${baseUrl}/api/client/${tok1}`);
    assert.equal(revRes.status, 403);

    // Regenerate -> new token works, and Project A token only returns Project A (isolated from Project B)
    const share2 = await (
      await fetch(`${baseUrl}/api/projects/${p1.project.id}/share`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ regenerate: true })
      })
    ).json();
    const tok2 = share2.share.token;
    assert.notEqual(tok1, tok2);

    const clientData = await (await fetch(`${baseUrl}/api/client/${tok2}`)).json();
    assert.equal(clientData.project.id, p1.project.id);
    assert.notEqual(clientData.project.id, p2.project.id);

    // Sign off once -> 200; duplicate sign-off on same version -> 409
    const sign1 = await fetch(`${baseUrl}/api/client/${tok2}/signoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientName: 'Aarav Mehta' })
    });
    assert.equal(sign1.status, 200);

    const sign2 = await fetch(`${baseUrl}/api/client/${tok2}/signoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientName: 'Aarav Mehta' })
    });
    assert.equal(sign2.status, 409);

    // Expired link -> 410
    server.db
      .prepare('UPDATE client_shares SET expires_at = ? WHERE project_id = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), p1.project.id);
    const expRes = await fetch(`${baseUrl}/api/client/${tok2}`);
    assert.equal(expRes.status, 410);
  } finally {
    server.db.close();
    server.close();
  }
});
