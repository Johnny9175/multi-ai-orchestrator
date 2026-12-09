async function request(token, method, url, body) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

export const fetchStatus = (token) => request(token, 'GET', '/api/status');
export const fetchProviderHealth = (token, refresh = false) =>
  request(token, 'GET', `/api/providers/health${refresh ? '?refresh=1' : ''}`);
export const checkProviders = (token) => request(token, 'POST', '/api/providers/check');
export const fetchWorkspaces = (token) => request(token, 'GET', '/api/workspaces');
export const addWorkspace = (token, payload) => request(token, 'POST', '/api/workspaces', payload);
export const removeWorkspace = (token, name) =>
  request(token, 'DELETE', `/api/workspaces/${encodeURIComponent(name)}`);
export const fetchWorkspaceDetails = (token, name) =>
  request(token, 'GET', `/api/workspaces/${encodeURIComponent(name)}/details`);
export const addWorkspaceMemory = (token, name, lesson) =>
  request(token, 'POST', `/api/workspaces/${encodeURIComponent(name)}/memory`, { lesson });
export const deleteWorkspaceMemory = (token, name, memId) =>
  request(token, 'DELETE', `/api/workspaces/${encodeURIComponent(name)}/memory/${encodeURIComponent(memId)}`);
export const removeWorkspaceAllowRule = (token, name, commandPattern) =>
  request(token, 'DELETE', `/api/workspaces/${encodeURIComponent(name)}/allowlist`, { commandPattern });

export const fetchTelegram = (token) => request(token, 'GET', '/api/telegram');
export const saveTelegramToken = (token, botToken) =>
  request(token, 'PUT', '/api/telegram/token', { token: botToken });
export const disconnectTelegram = (token) => request(token, 'DELETE', '/api/telegram');
export const createTelegramPairCode = (token) => request(token, 'POST', '/api/telegram/pair-code');
export const cancelTelegramPairCode = (token) => request(token, 'DELETE', '/api/telegram/pair-code');
export const removeTelegramChat = (token, chatId) =>
  request(token, 'DELETE', `/api/telegram/chats/${encodeURIComponent(chatId)}`);
export const testTelegram = (token, chatId) =>
  request(token, 'POST', '/api/telegram/test', chatId ? { chatId } : {});

export const fetchSettings = (token) => request(token, 'GET', '/api/settings');
export const saveSettings = (token, runtimeConfig) =>
  request(token, 'PUT', '/api/settings', { runtimeConfig });
export const resetSettings = (token) => request(token, 'POST', '/api/settings/reset');
export const fetchModels = (token, refresh = false) =>
  request(token, 'GET', `/api/models${refresh ? '?refresh=1' : ''}`);
export const fetchCustomRoles = (token) => request(token, 'GET', '/api/roles');
export const createCustomRole = (token, payload) => request(token, 'POST', '/api/roles', payload);
export const exportCustomRoles = (token) => request(token, 'GET', '/api/roles/export');
export const importCustomRoles = (token, payload, { onDuplicate = 'skip', dryRun = false } = {}) =>
  request(token, 'POST', '/api/roles/import', { payload, onDuplicate, dryRun });
export const updateCustomRole = (token, id, payload) =>
  request(token, 'PUT', `/api/roles/${encodeURIComponent(id)}`, payload);
export const deleteCustomRole = (token, id) =>
  request(token, 'DELETE', `/api/roles/${encodeURIComponent(id)}`);
export const fetchQuota = (token, refresh = false) =>
  request(token, 'GET', `/api/quota${refresh ? '?refresh=1' : ''}`);

export const fetchRuns = (token, limit = 40) => request(token, 'GET', `/api/runs?limit=${limit}`);
export const fetchRun = (token, runId) => request(token, 'GET', `/api/runs/${encodeURIComponent(runId)}`);
export const fetchRunPatch = (token, runId) =>
  request(token, 'GET', `/api/runs/${encodeURIComponent(runId)}/patch`);
export const enqueueRun = (token, payload) => request(token, 'POST', '/api/runs', payload);
export const enqueueGoal = (token, payload) => request(token, 'POST', '/api/goals', payload);
export const cancelRun = (token, runId) =>
  request(token, 'POST', `/api/runs/${encodeURIComponent(runId)}/cancel`);
export const mergeRunBranch = (token, runId) =>
  request(token, 'POST', `/api/runs/${encodeURIComponent(runId)}/merge`);
export const rollbackRunBranch = (token, runId) =>
  request(token, 'POST', `/api/runs/${encodeURIComponent(runId)}/rollback`);

export const fetchApprovals = (token) => request(token, 'GET', '/api/approvals');
export const decideApproval = (token, approvalId, decision, rememberForWorkspace = false) =>
  request(token, 'POST', `/api/approvals/${encodeURIComponent(approvalId)}/decide`, {
    decision,
    rememberForWorkspace,
  });

export const fetchSchedules = (token) => request(token, 'GET', '/api/schedules');
export const createSchedule = (token, payload) => request(token, 'POST', '/api/schedules', payload);
export const updateSchedule = (token, id, payload) =>
  request(token, 'PATCH', `/api/schedules/${encodeURIComponent(id)}`, payload);
export const deleteSchedule = (token, id) =>
  request(token, 'DELETE', `/api/schedules/${encodeURIComponent(id)}`);
export const runScheduleNow = (token, id) =>
  request(token, 'POST', `/api/schedules/${encodeURIComponent(id)}/run-now`);

/**
 * Reads an authenticated SSE endpoint using fetch so Bearer token stays in headers.
 */
export async function consumeSse(token, url, onEvent, signal) {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error ?? `HTTP ${res.status}`);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let sep;
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const dataLines = block
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice(6));
      if (dataLines.length === 0) continue;
      try {
        onEvent(JSON.parse(dataLines.join('\n')));
      } catch {
        // ignore malformed frame
      }
    }
  }
}

export function streamRunEvents(token, runId, onEvent, signal) {
  return consumeSse(token, `/api/runs/${encodeURIComponent(runId)}/events`, onEvent, signal);
}

export function streamGlobalEvents(token, onEvent, signal) {
  return consumeSse(token, '/api/stream', onEvent, signal);
}
