const state = {
  config: { aiConfigured: false, testRequests: [] },
  projects: [],
  current: null,
  selectedReqId: null,
  activeFilter: 'ALL',
  activeSampleId: '',
  currentStep: 1,
  confirmDelete: false,
  toastTimer: null
};

const el = (id) => document.getElementById(id);

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BriefReady' },
    ...options
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function showToast(message, type = 'info') {
  const toast = el('toast');
  toast.className = `toast ${type}`;
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 4200);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stateClass(s) {
  return `state-${String(s || 'Missing').replace(/\s+/g, '-')}`;
}

function initTheme() {
  const saved = localStorage.getItem('briefready_theme') || 'dark';
  applyTheme(saved);
  el('theme-toggle-btn').addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme') || 'dark';
    applyTheme(current === 'dark' ? 'light' : 'dark');
  });
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('briefready_theme', theme);
  el('theme-icon').textContent = theme === 'dark' ? '☀' : '☾';
}

async function init() {
  initTheme();
  const params = new URLSearchParams(window.location.search);
  const clientToken = params.get('client');
  if (clientToken) {
    await initClientPortal(clientToken);
    return;
  }

  const config = await api('/api/config');
  state.config = config;

  el('ai-mode-label').textContent = config.aiConfigured
    ? 'Gemini AI active (server-side)'
    : 'Offline rule-based verification active';

  const pillsWrap = el('sample-pills');
  pillsWrap.innerHTML = '';
  for (const sample of config.testRequests || []) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sample-pill';
    btn.textContent = sample.label;
    btn.addEventListener('click', () => {
      state.activeSampleId = sample.id;
      el('request-input').value = sample.request;
      for (const p of pillsWrap.querySelectorAll('.sample-pill')) {
        p.classList.toggle('active', p === btn);
      }
      el('request-input').focus();
    });
    pillsWrap.appendChild(btn);
  }

  bindEvents();

  await refreshProjectList();
  await refreshFeedback();
}

async function refreshProjectList(selectId = null) {
  const { projects } = await api('/api/projects');
  state.projects = projects;
  const select = el('project-select');
  select.innerHTML = '';

  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = projects.length ? 'Switch saved brief...' : 'No saved briefs';
  select.appendChild(placeholder);

  for (const p of projects) {
    const opt = document.createElement('option');
    opt.value = String(p.id);
    opt.textContent = p.approved_version ? `${p.title} (v${p.approved_version})` : p.title;
    select.appendChild(opt);
  }

  if (selectId) {
    select.value = String(selectId);
    await loadProject(selectId);
  }
}

async function loadProject(projectId) {
  const data = await api(`/api/projects/${projectId}`);
  state.current = data;
  state.selectedReqId = data.requirements[0]?.id ?? null;
  state.confirmDelete = false;
  resetDeleteButton();
  el('paste-section').hidden = true;
  el('workspace-section').hidden = false;
  el('delete-brief-btn').hidden = false;
  el('share-client-btn').hidden = false;
  el('hourly-rate-input').value = data.project.hourly_rate || 75;
  el('currency-select').value = data.project.currency || 'USD';
  el('sim-result').hidden = true;
  renderAll();
}

function showIntakeView() {
  state.current = null;
  state.selectedReqId = null;
  state.confirmDelete = false;
  resetDeleteButton();
  el('project-select').value = '';
  el('delete-brief-btn').hidden = true;
  el('share-client-btn').hidden = true;
  el('workspace-section').hidden = true;
  el('paste-section').hidden = false;
  el('request-input').value = '';
  el('request-input').focus();
  updateWorkflowSteps(1);
}

function setButtonLoading(btn, loading, loadingText = 'Working...') {
  if (!btn) return;
  if (loading) {
    btn.dataset.origText = btn.textContent;
    btn.textContent = loadingText;
    btn.disabled = true;
  } else {
    if (btn.dataset.origText) btn.textContent = btn.dataset.origText;
    btn.disabled = false;
  }
}

function updateShareModalView(share) {
  if (!share || share.revoked) {
    el('share-url-input').value = 'Link revoked — click Regenerate Link to issue a new URL';
    el('share-expiry-status').textContent = 'Status: Revoked';
    el('open-client-view-link').hidden = true;
    return;
  }
  const shareUrl = `${window.location.origin}/?client=${share.token}`;
  el('share-url-input').value = shareUrl;
  el('open-client-view-link').href = `/?client=${share.token}`;
  el('open-client-view-link').hidden = false;
  el('share-expiry-status').textContent = share.expires_at
    ? `Active • Expires ${new Date(share.expires_at).toLocaleString()}`
    : 'Active';
}

function resetDeleteButton() {
  const btn = el('delete-brief-btn');
  btn.textContent = 'Delete';
}

function bindEvents() {
  el('project-select').addEventListener('change', async (e) => {
    const id = e.target.value;
    if (id) await loadProject(Number(id));
  });

  el('new-brief-btn').addEventListener('click', showIntakeView);

  el('delete-brief-btn').addEventListener('click', async () => {
    if (!state.current) return;
    if (!state.confirmDelete) {
      state.confirmDelete = true;
      el('delete-brief-btn').textContent = 'Confirm Delete?';
      setTimeout(() => {
        state.confirmDelete = false;
        resetDeleteButton();
      }, 3500);
      return;
    }

    const id = state.current.project.id;
    await api(`/api/projects/${id}`, { method: 'DELETE' });
    await refreshProjectList();
    showIntakeView();
    showToast('Brief and all messages deleted.', 'info');
  });

  el('extract-btn').addEventListener('click', async () => {
    const text = el('request-input').value;
    const simulateAiFailure = el('simulate-ai-fail').checked;
    const btn = el('extract-btn');
    setButtonLoading(btn, true, 'Verifying Quotes...');
    try {
      const res = await api('/api/projects', {
        method: 'POST',
        body: JSON.stringify({ text, simulateAiFailure })
      });

      if (res.noProjectRequest) {
        showToast(res.reason, 'warning');
        return;
      }

      if (res.extractionMeta?.fallbackUsed) {
        showToast(
          `AI unavailable (${res.extractionMeta.aiError}). Showing fallback checklist; input kept.`,
          'warning'
        );
      } else if (res.extractionMeta?.rejectedItems?.length > 0) {
        showToast(
          `Rejected ${res.extractionMeta.rejectedItems.length} unverified quote(s).`,
          'warning'
        );
      } else {
        showToast('Quotes verified against original wording.', 'success');
      }

      await refreshProjectList(res.project.id);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // State filter chips
  el('state-filters').addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    state.activeFilter = btn.dataset.filter;
    for (const c of el('state-filters').querySelectorAll('.chip')) {
      c.classList.toggle('active', c === btn);
    }
    renderRequirements();
  });

  // Passport Edit & Label Correction
  el('edit-req-btn').addEventListener('click', () => {
    const req = getSelectedReq();
    if (!req) return;
    el('edit-req-value').value = req.value || '';
    el('edit-req-form').hidden = false;
    el('edit-req-value').focus();
  });

  el('cancel-edit-btn').addEventListener('click', () => {
    el('edit-req-form').hidden = true;
  });

  el('edit-req-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const req = getSelectedReq();
    if (!req) return;
    try {
      const updated = await api(`/api/requirements/${req.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ action: 'edit', value: el('edit-req-value').value })
      });
      el('edit-req-form').hidden = true;
      state.current = updated;
      renderAll();
      showToast('Saved as User note (not client-confirmed without a quote).', 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  el('correct-label-select').addEventListener('change', async (e) => {
    const req = getSelectedReq();
    if (!req) return;
    try {
      const updated = await api(`/api/requirements/${req.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ action: 'correct_label', state: e.target.value })
      });
      state.current = updated;
      renderAll();
      showToast('Label updated; original quote kept visible.', 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Output Tabs
  document.querySelector('.tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.tab');
    if (!tab) return;
    const target = tab.dataset.tab;
    for (const t of document.querySelectorAll('.tab')) {
      const active = t === tab;
      t.classList.toggle('active', active);
      t.setAttribute('aria-selected', String(active));
    }
    for (const panel of document.querySelectorAll('.tab-panel')) {
      panel.hidden = panel.id !== `tab-${target}`;
    }
  });

  // Copy buttons
  el('copy-brief-btn').addEventListener('click', () => copyText(formatBriefForCopy(), 'Brief copied to clipboard.'));
  el('copy-checklist-btn').addEventListener('click', () => copyText(formatChecklistForCopy(), 'Checklist copied to clipboard.'));
  el('copy-questions-btn').addEventListener('click', () => {
    copyText(formatQuestionsForCopy(), 'Prioritised questions copied to clipboard.');
    updateWorkflowSteps(4);
  });
  el('export-md-btn').addEventListener('click', exportBriefMarkdown);

  // Settings & Webhooks Modal
  el('settings-btn').addEventListener('click', async () => {
    el('settings-ai-status').textContent = state.config.aiConfigured
      ? '✓ Gemini AI is active for extraction.'
      : 'Offline rule-based extraction active (no GEMINI_API_KEY set).';
    el('settings-security-status').textContent = state.config.authRequired
      ? '✓ Passcode lock active with persistent SQLite sessions, CSRF, CSP, & rate limiting.'
      : 'Local mode (CSRF, CSP, & SSRF protection active; set BRIEFREADY_PASSCODE for public hosting).';

    const whSection = el('settings-webhook-section');
    if (state.current) {
      whSection.hidden = false;
      el('settings-webhook-url').value = state.current.project.webhook_url || '';
    } else {
      whSection.hidden = true;
    }

    try {
      const est = await api('/api/estimates-config');
      el('settings-estimates-json').value = JSON.stringify(est.config, null, 2);
    } catch {
      // Ignore if locked
    }
    el('settings-modal').hidden = false;
  });

  el('save-estimates-btn').addEventListener('click', async () => {
    try {
      const parsed = JSON.parse(el('settings-estimates-json').value);
      await api('/api/estimates-config', {
        method: 'PUT',
        body: JSON.stringify(parsed)
      });
      if (state.current) {
        state.current = await api(`/api/projects/${state.current.project.id}`);
        renderAll();
      }
      showToast('Estimate rules saved.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  el('close-settings-modal-btn').addEventListener('click', () => {
    el('settings-modal').hidden = true;
  });

  el('save-ai-key-btn').addEventListener('click', async () => {
    try {
      const apiKey = el('settings-ai-key').value.trim();
      const res = await api('/api/settings/ai', {
        method: 'POST',
        body: JSON.stringify({ apiKey })
      });
      state.config.aiConfigured = res.aiConfigured;
      el('ai-mode-label').textContent = res.aiConfigured
        ? 'Gemini AI active (server-side)'
        : 'Offline rule-based verification active';
      el('settings-ai-status').textContent = res.aiConfigured
        ? '✓ Gemini AI is active for extraction.'
        : 'Offline rule-based extraction active (no GEMINI_API_KEY set).';
      el('settings-ai-key').value = '';
      showToast(res.aiConfigured ? 'Gemini AI key applied.' : 'Switched to offline mode.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  el('save-webhook-btn').addEventListener('click', async () => {
    if (!state.current) return;
    try {
      const webhook_url = el('settings-webhook-url').value.trim();
      const updated = await api(`/api/projects/${state.current.project.id}/settings`, {
        method: 'PATCH',
        body: JSON.stringify({ webhook_url })
      });
      state.current = updated;
      showToast(webhook_url ? 'Webhook URL saved.' : 'Webhook cleared.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  el('test-webhook-btn').addEventListener('click', async () => {
    if (!state.current) return;
    try {
      const res = await api(`/api/projects/${state.current.project.id}/webhook-test`, {
        method: 'POST',
        body: '{}'
      });
      state.current = res;
      renderActivityLog();
      showToast(`Test notification delivered (HTTP ${res.status}).`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  el('feedback-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/feedback', {
        method: 'POST',
        body: JSON.stringify({
          project_id: state.current?.project?.id || null,
          tester_name: el('fb-name').value.trim(),
          role: el('fb-role').value.trim() || 'Client / Tester',
          rating: Number(el('fb-rating').value),
          clarity_score: Number(el('fb-clarity').value),
          task_completed: el('fb-completed').checked,
          notes: el('fb-notes').value.trim()
        })
      });
      el('fb-name').value = '';
      el('fb-role').value = '';
      el('fb-notes').value = '';
      await refreshFeedback();
      if (state.current) {
        state.current = await api(`/api/projects/${state.current.project.id}`);
        renderActivityLog();
      }
      showToast('User test feedback recorded!', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Approve Brief
  el('approve-btn').addEventListener('click', async () => {
    if (!state.current) return;
    try {
      const updated = await api(`/api/projects/${state.current.project.id}/approve`, {
        method: 'POST',
        body: JSON.stringify({})
      });
      state.current = updated;
      await refreshProjectList(updated.project.id);
      showToast(`Brief approved as Version ${updated.project.approved_version}.`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Unified Composer (Client Reply before approval; Scope Change Check after approval)
  el('fill-sample-reply-btn').addEventListener('click', () => {
    const sample =
      (state.config.testRequests || []).find((s) => s.id === state.activeSampleId) ||
      state.config.testRequests?.[0];
    if (!sample) return;
    const isApproved = Boolean(state.current?.project?.approved_version);
    el('reply-input').value = isApproved
      ? sample.samplePostApprovalChange || ''
      : sample.sampleReply || '';
  });

  el('submit-reply-btn').addEventListener('click', async () => {
    if (!state.current) return;
    const text = el('reply-input').value.trim();
    if (!text) return;

    const isApproved = Boolean(state.current.project.approved_version);
    try {
      if (isApproved) {
        const updated = await api(`/api/projects/${state.current.project.id}/post-approval-message`, {
          method: 'POST',
          body: JSON.stringify({ text })
        });
        state.current = updated;
        el('reply-input').value = '';
        renderAll();
        showToast(
          updated.alertsCreated > 0
            ? `Flagged ${updated.alertsCreated} scope change(s) for review.`
            : 'No scope changes detected.',
          updated.alertsCreated > 0 ? 'warning' : 'info'
        );
      } else {
        const updated = await api(`/api/projects/${state.current.project.id}/reply`, {
          method: 'POST',
          body: JSON.stringify({ text })
        });
        state.current = updated;
        el('reply-input').value = '';
        renderAll();
        showToast(`Applied ${updated.updatesApplied} update(s); old wording kept in history.`, 'success');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Share with Client Modal
  el('share-client-btn').addEventListener('click', async () => {
    if (!state.current) return;
    try {
      const res = await api(`/api/projects/${state.current.project.id}/share`, {
        method: 'POST',
        body: JSON.stringify({})
      });
      state.current.clientShare = res.share;
      updateShareModalView(res.share);
      el('share-modal').hidden = false;
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  el('regenerate-share-btn').addEventListener('click', async () => {
    if (!state.current) return;
    try {
      const res = await api(`/api/projects/${state.current.project.id}/share`, {
        method: 'POST',
        body: JSON.stringify({ regenerate: true })
      });
      state.current.clientShare = res.share;
      updateShareModalView(res.share);
      showToast('Client link regenerated; old link is now invalid.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  el('revoke-share-btn').addEventListener('click', async () => {
    if (!state.current) return;
    try {
      const updated = await api(`/api/projects/${state.current.project.id}/share`, {
        method: 'DELETE'
      });
      state.current = updated;
      updateShareModalView(updated.clientShare);
      renderActivityLog();
      showToast('Client link revoked.', 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  el('close-share-modal-btn').addEventListener('click', () => {
    el('share-modal').hidden = true;
  });

  el('copy-share-url-btn').addEventListener('click', () => {
    copyText(el('share-url-input').value, 'Client collaboration link copied!');
  });

  // Hourly rate, Currency & What-If Scope Simulator
  el('save-rate-btn').addEventListener('click', async () => {
    if (!state.current) return;
    const btn = el('save-rate-btn');
    setButtonLoading(btn, true, 'Saving...');
    try {
      const rate = Number(el('hourly-rate-input').value);
      const currency = el('currency-select').value;
      const updated = await api(`/api/projects/${state.current.project.id}/settings`, {
        method: 'PATCH',
        body: JSON.stringify({ hourly_rate: rate, currency })
      });
      state.current = updated;
      renderAll();
      const sym = currency === 'INR' ? '₹' : '$';
      showToast(`Saved rate (${sym}${rate}/hr ${currency}) for scope negotiation.`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setButtonLoading(btn, false);
    }
  });

  el('sim-run-btn').addEventListener('click', async () => {
    if (!state.current) return;
    const title = el('sim-title-input').value.trim();
    if (!title) {
      showToast('Enter a feature or scope change to simulate.', 'warning');
      return;
    }
    const btn = el('sim-run-btn');
    setButtonLoading(btn, true, 'Simulating...');
    try {
      const res = await api(`/api/projects/${state.current.project.id}/simulate-impact`, {
        method: 'POST',
        body: JSON.stringify({
          title,
          change_type: el('sim-change-type').value
        })
      });
      renderSimResult(res.analysis);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Clickable workflow steps
  el('workflow-steps').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-step]');
    if (!li) return;
    goToStep(Number(li.dataset.step));
  });
}

function activateTab(target) {
  for (const t of document.querySelectorAll('.tab')) {
    const active = t.dataset.tab === target;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', String(active));
  }
  for (const panel of document.querySelectorAll('.tab-panel')) {
    panel.hidden = panel.id !== `tab-${target}`;
  }
}

function goToStep(step) {
  const clamped = Math.max(1, Math.min(7, Number(step) || 1));
  if (clamped === 1) {
    el('workspace-section').hidden = true;
    el('paste-section').hidden = false;
    el('request-input').focus();
    updateWorkflowSteps(1);
    return;
  }

  if (!state.current) {
    showToast(`Paste a client message first to move to Step ${clamped}.`, 'warning');
    updateWorkflowSteps(1);
    return;
  }

  el('paste-section').hidden = true;
  el('workspace-section').hidden = false;
  updateWorkflowSteps(clamped);

  if (clamped === 2) {
    el('messages-list').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } else if (clamped === 3) {
    activateTab('brief');
    el('requirements-list').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } else if (clamped === 4) {
    activateTab('questions');
  } else if (clamped === 5) {
    el('reply-input').focus();
    el('reply-input').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } else if (clamped === 6) {
    activateTab('versions');
    el('readiness-box').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } else if (clamped === 7) {
    activateTab('impact');
    el('change-alerts-box').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}

function getSelectedReq() {
  if (!state.current) return null;
  return state.current.requirements.find((r) => r.id === state.selectedReqId) || null;
}

function renderAll() {
  if (!state.current) return;
  renderMessages();
  renderComposer();
  renderContradictions();
  renderRequirements();
  renderPassport();
  renderReadiness();
  renderChangeAlerts();
  renderOutputs();
  renderImpactAndGraph();
  renderVersions();
  renderActivityLog();

  const hasReply = state.current.messages.some((m) => m.type === 'reply');
  const isApproved = Boolean(state.current.project.approved_version);
  const hasAlerts = state.current.changeAlerts.length > 0;
  if (hasAlerts) updateWorkflowSteps(7);
  else if (isApproved) updateWorkflowSteps(6);
  else if (hasReply) updateWorkflowSteps(5);
  else updateWorkflowSteps(3);
}

function updateWorkflowSteps(activeStep) {
  state.currentStep = activeStep;
  for (const li of el('workflow-steps').querySelectorAll('li')) {
    const step = Number(li.dataset.step);
    li.classList.toggle('active', step === activeStep);
    li.classList.toggle('done', step < activeStep);
  }
}

function renderMessages() {
  const container = el('messages-list');
  container.innerHTML = '';
  const selectedReq = getSelectedReq();
  const highlightsByMsg = new Map();

  if (selectedReq) {
    for (const ev of selectedReq.evidence || []) {
      if (!highlightsByMsg.has(ev.message_id)) highlightsByMsg.set(ev.message_id, []);
      highlightsByMsg.get(ev.message_id).push(ev);
    }
  }

  for (const msg of state.current.messages) {
    const box = document.createElement('div');
    box.className = 'message-box';

    const meta = document.createElement('div');
    meta.className = 'message-meta';
    meta.innerHTML = `<span>${escapeHtml(msg.type.replace('_', ' '))} #${msg.id}</span><span>${new Date(msg.time_received).toLocaleTimeString()}</span>`;

    const p = document.createElement('p');
    p.className = 'message-text';

    const evs = (highlightsByMsg.get(msg.id) || []).sort((a, b) => a.start_pos - b.start_pos);
    if (evs.length === 0) {
      p.textContent = msg.text;
    } else {
      let html = '';
      let cursor = 0;
      for (const ev of evs) {
        if (ev.start_pos >= cursor && ev.end_pos <= msg.text.length) {
          html += escapeHtml(msg.text.slice(cursor, ev.start_pos));
          html += `<mark class="quote-highlight">${escapeHtml(msg.text.slice(ev.start_pos, ev.end_pos))}</mark>`;
          cursor = ev.end_pos;
        }
      }
      html += escapeHtml(msg.text.slice(cursor));
      p.innerHTML = html;
    }

    box.appendChild(meta);
    box.appendChild(p);
    container.appendChild(box);
  }

  const firstHighlight = container.querySelector('mark.quote-highlight');
  if (firstHighlight) {
    firstHighlight.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}

function renderComposer() {
  const isApproved = Boolean(state.current?.project?.approved_version);
  el('composer-title').textContent = isApproved
    ? 'Post-Approval Client Message'
    : 'Paste Client Reply';
  el('composer-hint').textContent = isApproved
    ? `Brief v${state.current.project.approved_version} is approved. New messages are checked for Added, Changed, or Removed scope.`
    : 'Updates open points and preserves old wording in history.';
  el('fill-sample-reply-btn').textContent = isApproved ? 'Use sample change' : 'Use sample reply';
  el('submit-reply-btn').textContent = isApproved ? 'Check for Scope Changes' : 'Apply Client Reply';
  el('reply-input').placeholder = isApproved
    ? 'Paste later client message (e.g. Add order tracking.)...'
    : 'Paste the client reply here...';
}

function renderRequirements() {
  const list = el('requirements-list');
  list.innerHTML = '';
  const filtered = state.current.requirements.filter(
    (r) => state.activeFilter === 'ALL' || r.state === state.activeFilter
  );

  if (filtered.length === 0) {
    list.innerHTML = `<div class="empty-state">No requirements match "${escapeHtml(state.activeFilter)}".</div>`;
    return;
  }

  for (const req of filtered) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `req-card${req.id === state.selectedReqId ? ' selected' : ''}`;
    const quoteText = req.evidence?.[0]?.quote ? `"${req.evidence[0].quote}"` : 'No client quote';
    const conf = req.confidence || { level: 'Low', tier: 'Needs Human Review' };
    const badgeLabel = conf.needsHumanReview ? 'Review' : conf.level;
    btn.innerHTML = `
      <div class="req-card-top">
        <span class="req-title">${escapeHtml(req.title)}</span>
        <div class="req-badges">
          <span class="conf-pill conf-${escapeHtml(conf.level)}" title="${escapeHtml(`${conf.tier}: ${(conf.reasons || []).join('; ')}`)}">${escapeHtml(badgeLabel)}</span>
          <span class="state-pill ${stateClass(req.state)}">${escapeHtml(req.state)}</span>
        </div>
      </div>
      <div class="req-quote">${escapeHtml(req.value ? `${req.value} — ${quoteText}` : quoteText)}</div>
    `;
    btn.addEventListener('click', () => {
      state.selectedReqId = req.id;
      el('edit-req-form').hidden = true;
      renderMessages();
      renderRequirements();
      renderPassport();
    });
    list.appendChild(btn);
  }
}

function renderPassport() {
  const req = getSelectedReq();
  const panel = el('passport-panel');
  if (!req) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;

  const pill = el('passport-state-pill');
  pill.className = `state-pill ${stateClass(req.state)}`;
  pill.textContent = req.state;

  const origEv = req.evidence?.[0];
  const latestEv = req.evidence?.length > 1 ? req.evidence[req.evidence.length - 1] : null;
  const historyText =
    req.history?.length > 0
      ? req.history.map((h) => h.note || `${h.old_state || 'New'} -> ${h.new_state}`).join(' | ')
      : 'No changes yet';

  const conf = req.confidence || { tier: 'Needs Human Review', reasons: [] };
  el('passport-details').innerHTML = `
    <dt>Value</dt><dd>${escapeHtml(req.value || 'To be confirmed')}${req.blocking ? ' (Blocking)' : ''}</dd>
    <dt>Evidence</dt><dd><strong>${escapeHtml(conf.tier || conf.level)}</strong> — ${escapeHtml((conf.reasons || []).join('; ') || 'Verified')}</dd>
    <dt>Original proof</dt><dd>${origEv ? `"${escapeHtml(origEv.quote)}" (msg #${origEv.message_id}, chars ${origEv.start_pos}–${origEv.end_pos})` : 'None'}</dd>
    <dt>Open question</dt><dd>${escapeHtml(req.question || 'None')}</dd>
    <dt>New proof</dt><dd>${latestEv ? `"${escapeHtml(latestEv.quote)}" (msg #${latestEv.message_id})` : 'None'}</dd>
    <dt>History</dt><dd>${escapeHtml(historyText)}</dd>
  `;

  el('correct-label-select').value =
    ['Confirmed', 'Unclear', 'Missing', 'Excluded', 'User note'].includes(req.state)
      ? req.state
      : 'Missing';
}

function renderReadiness() {
  const { readiness, project, clientSignoffs } = state.current;
  const badge = el('readiness-badge');
  badge.textContent = readiness.ready ? 'Status: READY' : 'Status: NOT READY';
  badge.className = `badge ${readiness.ready ? 'badge-ready' : 'badge-not-ready'}`;

  const scorePill = el('readiness-score-pill');
  scorePill.textContent = `${readiness.score ?? 0}% (${readiness.grade || 'Draft'})`;

  const approveBtn = el('approve-btn');
  approveBtn.disabled = !readiness.ready;
  approveBtn.title = readiness.ready
    ? 'Approve this brief and lock a version'
    : 'Resolve all blocking items and contradictions before approving';

  el('readiness-progress').style.width = `${readiness.score ?? 0}%`;

  const bd = readiness.breakdown || {};
  el('readiness-breakdown').innerHTML = `
    <span>✓ ${bd.confirmed || 0} Confirmed</span>
    <span>• ? ${bd.unclear || 0} Unclear</span>
    <span>• ✕ ${bd.missing || 0} Missing</span>
    ${bd.contradictions ? `<span>• ⚠ ${bd.contradictions} Contradiction(s)</span>` : ''}
  `;

  const vBadge = el('version-badge');
  if (project.approved_version) {
    vBadge.textContent = `Approved v${project.approved_version}`;
    vBadge.hidden = false;
  } else {
    vBadge.hidden = true;
  }

  const sBadge = el('signoff-badge');
  if (clientSignoffs && clientSignoffs.length > 0) {
    const latest = clientSignoffs[0];
    sBadge.textContent = `Signed by ${latest.client_name} (v${latest.version_number})`;
    sBadge.hidden = false;
  } else {
    sBadge.hidden = true;
  }

  const blockersList = el('blockers-list');
  blockersList.innerHTML = '';
  for (const b of readiness.blockers) {
    const li = document.createElement('li');
    li.textContent = `${b.title} (${b.state})`;
    blockersList.appendChild(li);
  }
}

function renderChangeAlerts() {
  const pending = state.current.changeAlerts.filter((a) => a.status === 'pending');
  const box = el('change-alerts-box');
  const list = el('change-alerts-list');
  if (pending.length === 0) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  list.innerHTML = '';

  const negotiations = state.current.impact?.negotiations || [];

  for (const alert of pending) {
    const neg = negotiations.find((n) => n.alertId === alert.id);
    const div = document.createElement('div');
    div.className = 'change-alert-item';
    div.innerHTML = `
      <div><strong>${escapeHtml(alert.change_type)}:</strong> ${escapeHtml(alert.title)} ${alert.proposed_value ? `(${escapeHtml(alert.proposed_value)})` : ''}</div>
      <div class="hint">Quote: "${escapeHtml(alert.quote)}" — Not in approved brief</div>
      ${
        neg
          ? `<div class="negotiation-card">
               <div class="negotiation-metrics">
                 <span class="metric-chip">Risk: ${escapeHtml(neg.riskLevel || 'Medium')}</span>
                 <span class="metric-chip">Effort: ${escapeHtml(neg.effortHours.label)}</span>
                 <span class="metric-chip">Cost: ${escapeHtml(neg.costImpact.label)}</span>
                 <span class="metric-chip">Delay: ${escapeHtml(neg.deadlineLabel)}</span>
               </div>
               <div class="hint">Direct: ${escapeHtml((neg.directDependencies || neg.affectedFeatures).join(', '))}${neg.indirectDependencies?.length ? ` • Indirect: ${escapeHtml(neg.indirectDependencies.join(', '))}` : ''}</div>
               <div class="hint">${escapeHtml(neg.explanation || '')}</div>
               <p class="negotiation-draft">"${escapeHtml(neg.negotiationDraft)}"</p>
               <button type="button" class="btn btn-secondary btn-sm copy-neg-btn">Copy Negotiation Proposal</button>
             </div>`
          : ''
      }
      <div class="inline-actions">
        <button type="button" class="btn btn-success btn-sm" data-decision="accept">Accept</button>
        <button type="button" class="btn btn-secondary btn-sm" data-decision="dismiss">Dismiss</button>
      </div>
    `;
    const copyNegBtn = div.querySelector('.copy-neg-btn');
    if (copyNegBtn && neg) {
      copyNegBtn.addEventListener('click', () =>
        copyText(neg.negotiationDraft, 'Negotiation proposal copied to clipboard.')
      );
    }
    div.querySelectorAll('button[data-decision]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const updated = await api(`/api/change-alerts/${alert.id}/resolve`, {
            method: 'POST',
            body: JSON.stringify({ decision: btn.dataset.decision })
          });
          state.current = updated;
          await refreshProjectList(updated.project.id);
          showToast(
            btn.dataset.decision === 'accept'
              ? `Change accepted. Created Version ${updated.project.approved_version}.`
              : 'Change alert dismissed.',
            'info'
          );
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
    list.appendChild(div);
  }
}

function renderOutputs() {
  const { editableBrief, checklist, questions } = state.current.outputs;

  const tbody = el('brief-table-body');
  tbody.innerHTML = '';
  for (const row of editableBrief) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><strong>${escapeHtml(row.field)}</strong></td>
      <td>${escapeHtml(row.content)}</td>
      <td><span class="state-pill ${stateClass(row.state)}">${escapeHtml(row.state)}</span></td>
    `;
    tbody.appendChild(tr);
  }

  const cl = el('checklist-items');
  cl.innerHTML = '';
  for (const item of checklist) {
    const li = document.createElement('li');
    li.innerHTML = `<label><input type="checkbox" ${item.confirmed ? 'checked' : ''} /> ${escapeHtml(item.label)}</label>`;
    cl.appendChild(li);
  }

  const totalQ = questions.firstRound.length + questions.secondRound.length;
  el('q-count-badge').textContent = String(totalQ);
  el('questions-empty').hidden = totalQ > 0;
  el('questions-round-1-wrap').hidden = questions.firstRound.length === 0;

  const q1 = el('questions-round-1');
  q1.innerHTML = '';
  for (const q of questions.firstRound) {
    const li = document.createElement('li');
    li.innerHTML = `<strong>${escapeHtml(q.question)}</strong><span class="why-ranks">Why it ranks here: ${escapeHtml(q.whyRanksHere)}</span>`;
    q1.appendChild(li);
  }

  const q2Wrap = el('questions-round-2-wrap');
  const q2 = el('questions-round-2');
  q2.innerHTML = '';
  if (questions.secondRound.length > 0) {
    q2Wrap.hidden = false;
    for (const q of questions.secondRound) {
      const li = document.createElement('li');
      li.innerHTML = `<strong>${escapeHtml(q.question)}</strong><span class="why-ranks">Why it ranks here: ${escapeHtml(q.whyRanksHere)}</span>`;
      q2.appendChild(li);
    }
  } else {
    q2Wrap.hidden = true;
  }
}

function renderVersions() {
  el('v-count-badge').textContent = String(state.current.versions.length);
  const list = el('versions-list');
  list.innerHTML = '';
  if (state.current.versions.length === 0) {
    list.innerHTML = '<p class="hint">No approved versions yet. Resolve blockers and click "Approve Brief".</p>';
    return;
  }
  for (const v of state.current.versions) {
    const div = document.createElement('div');
    div.className = 'version-card';
    const confirmedCount = v.requirement_snapshot.filter((r) => r.state === 'Confirmed').length;
    div.innerHTML = `
      <strong>Version ${v.number}</strong> — Approved ${new Date(v.approved_time).toLocaleString()}
      <div class="hint">${confirmedCount} confirmed requirement(s) in immutable snapshot</div>
    `;
    list.appendChild(div);
  }
}

function formatBriefForCopy() {
  if (!state.current) return '';
  return state.current.outputs.editableBrief
    .map((r) => `${r.field}: ${r.content} [${r.state}]`)
    .join('\n');
}

function formatChecklistForCopy() {
  if (!state.current) return '';
  return state.current.outputs.checklist
    .map((c) => `[ ] ${c.label}`)
    .join('\n');
}

function formatQuestionsForCopy() {
  if (!state.current) return '';
  const { firstRound, secondRound } = state.current.outputs.questions;
  const lines = firstRound.map((q) => `${q.priority}. ${q.question}`);
  if (secondRound.length > 0) {
    lines.push('\nSecond round (budget & platform):');
    for (const q of secondRound) {
      lines.push(`${q.priority}. ${q.question}`);
    }
  }
  return lines.join('\n');
}

async function copyText(text, successMsg) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg, 'success');
  } catch {
    showToast('Copy failed — please copy manually.', 'warning');
  }
}

function renderContradictions() {
  const contradictions = state.current.contradictions || [];
  const box = el('contradictions-box');
  const list = el('contradictions-list');
  if (contradictions.length === 0) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  list.innerHTML = '';

  for (const c of contradictions) {
    const div = document.createElement('div');
    div.className = 'contradiction-item';
    div.innerHTML = `
      <div><strong>${escapeHtml(c.title)}</strong></div>
      <p>${escapeHtml(c.description)}</p>
      <p class="hint">Quotes: ${c.quotes.map((q) => `"${escapeHtml(q)}"`).join(' vs ')}</p>
      <button type="button" class="btn btn-secondary btn-sm copy-q-btn">Copy Clarification Question</button>
    `;
    div.querySelector('.copy-q-btn').addEventListener('click', () => {
      copyText(c.resolutionQuestion, 'Clarification question copied.');
    });
    list.appendChild(div);
  }
}

function renderImpactAndGraph() {
  const wrap = el('dependency-graph-wrap');
  const graph = state.current.impact?.graph;
  if (!graph || graph.nodes.length === 0) {
    wrap.innerHTML = '<p class="hint" style="padding:0.75rem;">No dependency nodes yet.</p>';
    return;
  }

  // Group nodes into 3 clean columns: Scope/Features (left), Pages/Details (middle), Constraints/Timeline/DoD (right)
  const cols = [[], [], []];
  for (const n of graph.nodes) {
    if (n.category === 'features' || n.category === 'project' || n.isPendingChange) cols[0].push(n);
    else if (n.category === 'pages' || n.category === 'feature_detail' || n.category === 'responsibilities') cols[1].push(n);
    else cols[2].push(n);
  }

  const nodeW = 148;
  const nodeH = 38;
  const colX = [16, 204, 392];
  const rowGap = 52;
  const maxRows = Math.max(1, ...cols.map((c) => c.length));
  const svgW = 556;
  const svgH = Math.max(200, maxRows * rowGap + 24);

  const posMap = new Map();
  cols.forEach((col, cIdx) => {
    col.forEach((node, rIdx) => {
      posMap.set(node.id, { x: colX[cIdx], y: 14 + rIdx * rowGap, node });
    });
  });

  const colorForState = (n) => {
    if (n.isPendingChange) return '#a855f7';
    if (n.state === 'Confirmed' || n.state === 'Excluded') return '#10b981';
    if (n.state === 'Unclear' || n.state === 'User note') return '#f59e0b';
    return '#f43f5e';
  };

  let edgesSvg = '';
  for (const e of graph.edges) {
    const a = posMap.get(e.from);
    const b = posMap.get(e.to);
    if (!a || !b) continue;
    const x1 = a.x + nodeW / 2;
    const y1 = a.y + nodeH / 2;
    const x2 = b.x + nodeW / 2;
    const y2 = b.y + nodeH / 2;
    const cx = (x1 + x2) / 2;
    edgesSvg += `<path class="graph-edge" data-from="${escapeHtml(e.from)}" data-to="${escapeHtml(e.to)}" d="M${x1},${y1} Q${cx},${(y1 + y2) / 2 - 12} ${x2},${y2}" />`;
  }

  let nodesSvg = '';
  for (const [id, pos] of posMap.entries()) {
    const stroke = colorForState(pos.node);
    const shortLabel = pos.node.label.length > 18 ? `${pos.node.label.slice(0, 17)}…` : pos.node.label;
    nodesSvg += `
      <g class="graph-node" data-id="${escapeHtml(id)}" transform="translate(${pos.x},${pos.y})">
        <rect width="${nodeW}" height="${nodeH}" rx="8" fill="var(--surface-solid)" stroke="${stroke}" stroke-width="2" />
        <text x="10" y="16" font-size="11" font-weight="600" fill="var(--text)">${escapeHtml(shortLabel)}</text>
        <text x="10" y="30" font-size="9.5" fill="var(--muted)">${escapeHtml(pos.node.isPendingChange ? `Pending ${pos.node.changeType}` : pos.node.state)}</text>
      </g>
    `;
  }

  wrap.innerHTML = `<svg viewBox="0 0 ${svgW} ${svgH}" role="img" aria-label="Requirement dependency graph">${edgesSvg}${nodesSvg}</svg>`;

  const infoBox = el('graph-node-info');
  wrap.querySelectorAll('.graph-node').forEach((g) => {
    g.addEventListener('click', () => {
      const id = g.dataset.id;
      const connectedIds = new Set([id]);
      const relatedLabels = [];

      wrap.querySelectorAll('.graph-edge').forEach((edge) => {
        const isHit = edge.dataset.from === id || edge.dataset.to === id;
        edge.classList.toggle('active', isHit);
        edge.classList.toggle('dimmed', !isHit);
        if (isHit) {
          connectedIds.add(edge.dataset.from);
          connectedIds.add(edge.dataset.to);
          const otherId = edge.dataset.from === id ? edge.dataset.to : edge.dataset.from;
          const otherNode = posMap.get(otherId)?.node;
          if (otherNode) relatedLabels.push(otherNode.label);
        }
      });

      wrap.querySelectorAll('.graph-node').forEach((n) => {
        n.classList.toggle('dimmed', !connectedIds.has(n.dataset.id));
      });

      const clickedNode = posMap.get(id)?.node;
      if (clickedNode) {
        infoBox.innerHTML = relatedLabels.length
          ? `<strong>${escapeHtml(clickedNode.label)}</strong> (${escapeHtml(clickedNode.state)}) connects with: ${escapeHtml([...new Set(relatedLabels)].join(', '))}`
          : `<strong>${escapeHtml(clickedNode.label)}</strong> (${escapeHtml(clickedNode.state)}) — no direct dependencies.`;
      }
    });
  });
}

function renderSimResult(analysis) {
  const box = el('sim-result');
  box.hidden = false;
  box.innerHTML = `
    <div class="negotiation-card">
      <div class="negotiation-metrics">
        <span class="metric-chip">Risk: ${escapeHtml(analysis.riskLevel || 'Medium')}</span>
        <span class="metric-chip">Effort: ${escapeHtml(analysis.effortHours.label)}</span>
        <span class="metric-chip">Cost: ${escapeHtml(analysis.costImpact.label)}</span>
        <span class="metric-chip">Delay: ${escapeHtml(analysis.deadlineLabel)}</span>
      </div>
      <div class="hint">Direct: ${escapeHtml((analysis.directDependencies || analysis.affectedFeatures).join(', '))}${analysis.indirectDependencies?.length ? ` • Indirect: ${escapeHtml(analysis.indirectDependencies.join(', '))}` : ''}</div>
      <div class="hint">${escapeHtml(analysis.explanation || '')}</div>
      <p class="negotiation-draft">"${escapeHtml(analysis.negotiationDraft)}"</p>
      <button type="button" class="btn btn-secondary btn-sm" id="copy-sim-draft-btn">Copy Negotiation Proposal</button>
    </div>
  `;
  el('copy-sim-draft-btn').addEventListener('click', () => {
    copyText(analysis.negotiationDraft, 'Simulated negotiation proposal copied!');
  });
}

function renderActivityLog() {
  const list = el('activity-list');
  const logs = state.current.activityLog || [];
  if (logs.length === 0) {
    list.innerHTML = '<p class="hint">No activity recorded yet.</p>';
    return;
  }
  list.innerHTML = '';
  for (const item of logs) {
    const div = document.createElement('div');
    div.className = 'activity-item';
    div.innerHTML = `
      <div class="activity-top">
        <span class="actor-badge actor-${escapeHtml(item.actor)}">${escapeHtml(item.actor)}</span>
        <span class="hint">${new Date(item.created_at).toLocaleString()}</span>
      </div>
      <div>${escapeHtml(item.summary)}</div>
    `;
    list.appendChild(div);
  }
}

function exportBriefMarkdown() {
  if (!state.current) return;
  const { project, readiness, outputs } = state.current;
  const lines = [
    `# ${project.title}`,
    ``,
    `**Readiness:** ${readiness.score}% (${readiness.grade}) — ${readiness.ready ? 'READY' : 'NOT READY'}`,
    project.approved_version ? `**Approved Version:** v${project.approved_version}` : '**Status:** Draft',
    ``,
    `## Verified Project Brief`,
    ...outputs.editableBrief.map((r) => `- **${r.field}:** ${r.content} _[${r.state}]_`),
    ``,
    `## Deliverables Checklist`,
    ...outputs.checklist.map((c) => `- [${c.confirmed ? 'x' : ' '}] ${c.label}`),
    ``,
    `## Open Questions`,
    ...(outputs.questions.firstRound.length + outputs.questions.secondRound.length === 0
      ? ['All questions resolved.']
      : [...outputs.questions.firstRound, ...outputs.questions.secondRound].map(
          (q) => `${q.priority}. ${q.question} _(${q.whyRanksHere})_`
        ))
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${project.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40) || 'brief'}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast('Exported brief as Markdown (.md).', 'success');
}

async function refreshFeedback() {
  try {
    const data = await api('/api/feedback');
    const { feedback, summary } = data;
    el('t-count-badge').textContent = `${Math.min(summary.count, summary.target)}/${summary.target}`;
    el('testing-progress-label').textContent = `${summary.count} / ${summary.target} Tested`;
    el('testing-progress-bar').style.width = `${Math.min(100, Math.round((summary.count / summary.target) * 100))}%`;
    el('testing-metrics').innerHTML =
      summary.count > 0
        ? `<span>★ ${summary.avgRating}/5 Avg Rating</span><span>• Clarity ${summary.avgClarity}/5</span><span>• ${summary.completionRate}% Completed</span>`
        : '<span>Record feedback from 5 real users to validate usability.</span>';

    const list = el('feedback-list');
    list.innerHTML = '';
    if (feedback.length === 0) {
      list.innerHTML = '<p class="hint">No user test sessions recorded yet.</p>';
      return;
    }
    for (const item of feedback) {
      const div = document.createElement('div');
      div.className = 'activity-item';
      div.innerHTML = `
        <div class="activity-top">
          <span><strong>${escapeHtml(item.tester_name)}</strong> <span class="hint">(${escapeHtml(item.role)})</span></span>
          <span class="actor-badge">${'★'.repeat(item.rating)}${'☆'.repeat(5 - item.rating)}</span>
        </div>
        <div>${escapeHtml(item.notes || 'No notes provided.')}</div>
        <div class="feedback-item-actions hint">
          <span>Clarity: ${item.clarity_score}/5 • ${item.task_completed ? 'Task completed' : 'Blocked'}</span>
          <button type="button" class="btn btn-danger-ghost btn-xs del-fb-btn">Remove</button>
        </div>
      `;
      div.querySelector('.del-fb-btn').addEventListener('click', async () => {
        await api(`/api/feedback/${item.id}`, { method: 'DELETE' });
        await refreshFeedback();
      });
      list.appendChild(div);
    }
  } catch {
    // Ignore if workspace is locked before login
  }
}

async function initClientPortal(token) {
  document.querySelector('.workflow-bar').hidden = true;
  el('paste-section').hidden = true;
  el('workspace-section').hidden = true;
  el('new-brief-btn').hidden = true;
  el('project-select').parentElement.hidden = true;
  el('client-portal-section').hidden = false;

  async function refreshClientView() {
    const data = await api(`/api/client/${encodeURIComponent(token)}`);
    el('cp-project-title').textContent = data.project.title;
    const rBadge = el('cp-readiness-badge');
    rBadge.textContent = data.readiness.ready ? 'READY' : 'NEEDS INPUT';
    rBadge.className = `badge ${data.readiness.ready ? 'badge-ready' : 'badge-not-ready'}`;
    el('cp-score-pill').textContent = `${data.readiness.score}% (${data.readiness.grade})`;

    const tbody = el('cp-brief-body');
    tbody.innerHTML = '';
    for (const row of data.outputs.editableBrief) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><strong>${escapeHtml(row.field)}</strong></td>
        <td>${escapeHtml(row.content)}</td>
        <td><span class="state-pill ${stateClass(row.state)}">${escapeHtml(row.state)}</span></td>
      `;
      tbody.appendChild(tr);
    }

    const qs = [
      ...data.outputs.questions.firstRound,
      ...data.outputs.questions.secondRound
    ];
    el('cp-questions-empty').hidden = qs.length > 0;
    const qList = el('cp-questions-list');
    qList.innerHTML = '';
    for (const q of qs) {
      const li = document.createElement('li');
      li.innerHTML = `<strong>${escapeHtml(q.question)}</strong>`;
      qList.appendChild(li);
    }

    const signoffBtn = el('cp-signoff-btn');
    signoffBtn.disabled = !data.readiness.ready;
    el('cp-signoff-hint').textContent = data.readiness.ready
      ? 'All required details are verified. Enter your name below to digitally sign off.'
      : 'Please reply to the open questions above before signing off.';

    const banner = el('cp-signoff-banner');
    if (data.clientSignoffs && data.clientSignoffs.length > 0) {
      const latest = data.clientSignoffs[0];
      banner.hidden = false;
      banner.textContent = `✓ Signed off by ${latest.client_name} for Version ${latest.version_number} on ${new Date(latest.signed_at).toLocaleString()}${latest.note ? ` — "${latest.note}"` : ''}`;
    } else {
      banner.hidden = true;
    }
  }

  try {
    await refreshClientView();
  } catch (err) {
    showToast(err.message, 'error');
    return;
  }

  el('cp-submit-reply-btn').addEventListener('click', async () => {
    const text = el('cp-reply-input').value.trim();
    if (!text) return;
    try {
      const res = await api(`/api/client/${encodeURIComponent(token)}/reply`, {
        method: 'POST',
        body: JSON.stringify({ text })
      });
      el('cp-reply-input').value = '';
      await refreshClientView();
      showToast(`Thank you! Applied ${res.updatesApplied} update(s) to your brief.`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  el('cp-signoff-btn').addEventListener('click', async () => {
    const clientName = el('cp-signoff-name').value.trim();
    if (!clientName) {
      showToast('Please enter your full name to sign off.', 'warning');
      return;
    }
    try {
      await api(`/api/client/${encodeURIComponent(token)}/signoff`, {
        method: 'POST',
        body: JSON.stringify({
          clientName,
          note: el('cp-signoff-note').value.trim()
        })
      });
      el('cp-signoff-name').value = '';
      el('cp-signoff-note').value = '';
      await refreshClientView();
      showToast('Brief digitally signed off and locked!', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

init();
