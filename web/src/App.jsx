import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Icons } from './icons.jsx';
import { useI18n } from './i18n.jsx';
import {
  fetchStatus,
  checkProviders,
  fetchWorkspaces,
  addWorkspace,
  removeWorkspace,
  fetchWorkspaceDetails,
  addWorkspaceMemory,
  deleteWorkspaceMemory,
  removeWorkspaceAllowRule,
  fetchSettings,
  saveSettings,
  resetSettings,
  fetchModels,
  fetchCustomRoles,
  createCustomRole,
  updateCustomRole,
  deleteCustomRole,
  exportCustomRoles,
  importCustomRoles,
  fetchQuota,
  fetchRuns,
  fetchRunPatch,
  enqueueRun,
  enqueueGoal,
  cancelRun,
  mergeRunBranch,
  rollbackRunBranch,
  fetchApprovals,
  decideApproval,
  fetchSchedules,
  fetchTelegram,
  saveTelegramToken,
  disconnectTelegram,
  createTelegramPairCode,
  cancelTelegramPairCode,
  removeTelegramChat,
  testTelegram,
  createSchedule,
  updateSchedule,
  deleteSchedule,
  runScheduleNow,
  streamRunEvents,
  streamGlobalEvents,
} from './api.js';

const PIPELINE_STEPS = [
  { id: 'QUEUED', labelKey: 'common.statusQueued' },
  { id: 'DECOMPOSE', labelKey: 'common.stepDecompose' },
  { id: 'PLAN', labelKey: 'common.stepPlan' },
  { id: 'CODE', labelKey: 'common.stepCode' },
  { id: 'TEST', labelKey: 'common.stepTest' },
  { id: 'REVIEW', labelKey: 'common.stepReview' },
  { id: 'DONE', labelKey: 'common.statusDone' },
];

const STATUS_LABELS = {
  queued: 'common.statusQueued',
  running: 'common.statusRunning',
  waiting_approval: 'common.statusWaitingApproval',
  done: 'common.statusDone',
  failed: 'common.statusFailed',
  cancelled: 'common.statusCancelled',
  approved: 'common.statusApproved',
  rejected: 'common.statusRejected',
  stopped: 'common.statusStopped',
  sleeping_quota: 'common.statusSleepingQuota',
};

const AUTOPILOT_OPTIONS = [
  { value: 'trusted', labelKey: 'models.autopilotTrusted' },
  { value: 'overnight', labelKey: 'models.autopilotOvernight' },
  { value: 'guarded', labelKey: 'models.autopilotGuarded' },
];

const ROLE_META = [
  { key: 'orchestrator', labelKey: 'models.roleOrchestrator', descKey: 'models.roleOrchestratorDesc', coding: false },
  { key: 'planner', labelKey: 'models.rolePlanner', descKey: 'models.rolePlannerDesc', coding: false },
  { key: 'coder', labelKey: 'models.roleCoder', descKey: 'models.roleCoderDesc', coding: true },
  { key: 'debugger', labelKey: 'models.roleDebugger', descKey: 'models.roleDebuggerDesc', coding: true },
  { key: 'reviewer', labelKey: 'models.roleReviewer', descKey: 'models.roleReviewerDesc', coding: false },
];

const EFFORT_OPTIONS = [
  { value: 'off', labelKey: 'models.effortOff' },
  { value: 'low', labelKey: 'models.effortLow' },
  { value: 'medium', labelKey: 'models.effortMedium' },
  { value: 'high', labelKey: 'models.effortHigh' },
  { value: 'xhigh', labelKey: 'models.effortXhigh' },
  { value: 'max', labelKey: 'models.effortMax' },
];

const PROTOCOL_MODEL_SUGGESTIONS = {
  claude: [
    { id: 'opus', labelKey: 'models.suggestClaudeOpus' },
    { id: 'sonnet', labelKey: 'models.suggestClaudeSonnet' },
    { id: 'haiku', labelKey: 'models.suggestClaudeHaiku' },
    { id: 'opusplan', label: 'Opus Plan + Sonnet Code' },
    { id: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
  ],
  agy: [
    { id: 'default', labelKey: 'models.suggestAgyDefault' },
    { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
    { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
  ],
  gemini: [
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
    { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite' },
  ],
};

const SPECIALIST_ROLE_TEMPLATES = [
  {
    labelKey: 'models.tplSecurityAuditorLabel',
    descriptionKey: 'models.tplSecurityAuditorDesc',
    phase: 'reviewer',
    mode: 'readonly',
    provider: 'agy',
    model: 'default',
    effort: 'high',
    systemPrompt:
      'You are a Principal Application Security Auditor. Audit every changed file for command/SQL injection, path traversal, SSRF, XSS, broken auth/CSRF, secret exposure, and unsafe deserialization. Flag concrete exploitable flaws as critical/major.',
  },
  {
    labelKey: 'models.tplQaTestWriterLabel',
    descriptionKey: 'models.tplQaTestWriterDesc',
    phase: 'post_code',
    mode: 'coding',
    provider: 'claude',
    model: 'sonnet',
    effort: 'high',
    systemPrompt:
      'You are a Senior QA Automation Engineer. Inspect the newly written/modified code and add concise, deterministic automated unit or integration tests covering happy paths and edge cases using the project existing test runner.',
  },
  {
    labelKey: 'models.tplUiUxPolisherLabel',
    descriptionKey: 'models.tplUiUxPolisherDesc',
    phase: 'post_code',
    mode: 'coding',
    provider: 'agy',
    model: 'default',
    effort: 'medium',
    systemPrompt:
      'You are a Staff Frontend & Design Systems Engineer. Polish UI components touched by this task for clean visual hierarchy, accessible contrast, keyboard usability, responsive layout, and clear loading/error/empty states without changing core business logic.',
  },
  {
    labelKey: 'models.tplSystemArchitectLabel',
    descriptionKey: 'models.tplSystemArchitectDesc',
    phase: 'pre_plan',
    mode: 'readonly',
    provider: 'claude',
    model: 'opus',
    effort: 'high',
    systemPrompt:
      'You are a Principal Systems Architect. Before planning begins, inspect existing module boundaries, data schemas, and concurrency/edge-case constraints in the workspace and provide crisp architectural guardrails.',
  },
  {
    labelKey: 'models.tplDocsUpdaterLabel',
    descriptionKey: 'models.tplDocsUpdaterDesc',
    phase: 'post_code',
    mode: 'coding',
    provider: 'agy',
    model: 'default',
    effort: 'low',
    systemPrompt:
      'You are a Technical Documentation Engineer. Update relevant README/API documentation or concise JSDoc comments so documentation accurately reflects the code changes made in this run.',
  },
];

const CUSTOM_PHASE_OPTIONS = [
  { value: 'pre_plan', labelKey: 'models.phasePrePlan' },
  { value: 'post_code', labelKey: 'models.phasePostCode' },
  { value: 'reviewer', labelKey: 'models.phaseReviewer' },
];

const TOKEN_KEY = 'mao.uiToken';
const THEME_KEY = 'mao.theme';
const SIDEBAR_KEY = 'mao.sidebar';
const VIEW_KEY = 'mao.view';
const VIEW_IDS = ['dispatch', 'runs', 'gates', 'models', 'schedules', 'telegram', 'system'];

function defaultModelForProtocol(protocol, roleKey) {
  if (protocol === 'claude') return roleKey === 'debugger' ? 'sonnet' : 'opus';
  if (protocol === 'agy') return 'default';
  if (protocol === 'gemini') return 'gemini-2.5-pro';
  return 'default';
}

function readInitialToken() {
  try {
    const hash = window.location.hash ?? '';
    if (hash.startsWith('#token=')) {
      const extracted = decodeURIComponent(hash.slice(7)).trim();
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      if (extracted) {
        localStorage.setItem(TOKEN_KEY, extracted);
        return extracted;
      }
    }
    return localStorage.getItem(TOKEN_KEY) ?? sessionStorage.getItem(TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

function persistToken(value) {
  try {
    if (value) localStorage.setItem(TOKEN_KEY, value);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {}
}

function readInitialSidebarCollapsed() {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === '1';
  } catch {
    return false;
  }
}

function readInitialView() {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return VIEW_IDS.includes(v) ? v : 'dispatch';
  } catch {
    return 'dispatch';
  }
}

function readInitialTheme() {
  try {
    return localStorage.getItem(THEME_KEY) || 'dark';
  } catch {
    return 'dark';
  }
}

function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

function fmtDateTime(iso, locale = 'vi-VN') {
  if (!iso) return '—';
  return new Date(iso).toLocaleString(locale, { hour12: false });
}

function fmtClock(iso, locale = 'vi-VN') {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString(locale, { hour12: false });
}

function shortId(id) {
  return String(id ?? '').slice(0, 8);
}

function StatusBadge({ status }) {
  const { t } = useI18n();
  const key = String(status || 'queued').toLowerCase();
  return <span className={`badge badge-${key}`}>{STATUS_LABELS[key] ? t(STATUS_LABELS[key]) : status}</span>;
}

/**
 * Interactive Model Selector: replaces HTML `<datalist>` (which hides options when an input already has text)
 * with an always-visible `<select>` populated from `agy models` / Claude / Gemini API + 1-click custom ID input toggle.
 */
function ModelSelect({ provider, value, onChange, modelCatalog, compact = false, emptyLabel = '', id, disabled = false }) {
  const { t } = useI18n();
  const [customInput, setCustomInput] = useState(false);
  const rawList = modelCatalog?.[provider]?.length
    ? modelCatalog[provider]
    : PROTOCOL_MODEL_SUGGESTIONS[provider] ?? [];

  const options = useMemo(() => {
    const normalized = rawList.map((m) => {
      if (typeof m === 'string') return { id: m, label: m };
      return m.labelKey ? { ...m, label: t(m.labelKey) } : m;
    });
    if (value && !normalized.some((m) => m.id === value)) {
      return [{ id: value, label: t('models.customModelValue', { value }) }, ...normalized];
    }
    return normalized;
  }, [rawList, value, t]);

  const style = compact ? { padding: '4px 6px', fontSize: 11.5 } : undefined;

  if (customInput) {
    return (
      <div style={{ display: 'flex', gap: 4 }}>
        <input
          className="input mono"
          style={style}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={t('models.customIdPlaceholder')}
          aria-label={t('models.customIdAria')}
          id={id}
          disabled={disabled}
          autoFocus
        />
        <button
          type="button"
          className="btn btn-sm"
          title={t('models.backToPresetTitle')}
          aria-label={t('models.backToListAria')}
          disabled={disabled}
          onClick={() => setCustomInput(false)}
        >
          {t('common.list')}
        </button>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', gap: 4 }}>
      <select
        className="select mono"
        style={style}
        id={id}
        value={value}
        disabled={disabled}
        onChange={(e) => {
          if (e.target.value === '__custom_input__') {
            setCustomInput(true);
          } else {
            onChange(e.target.value);
          }
        }}
      >
        {emptyLabel ? <option value="">{emptyLabel}</option> : null}
        {options.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label !== m.id ? `${m.label} · ${m.id}` : m.id}
          </option>
        ))}
        <option value="__custom_input__">{t('models.enterOtherModelId')}</option>
      </select>
    </div>
  );
}

/** Which providers' model overrides are meaningful for a given preset ('' / hybrid / custom = both). */
function overrideProvidersForPreset(preset) {
  if (preset === 'claude') return ['claude'];
  if (preset === 'agy') return ['agy'];
  return ['claude', 'agy'];
}

/** Returns only the visible, non-empty model overrides (or null) so hidden values are never sent. */
function buildModelOverride(preset, thinkingLevel, modelOverride) {
  if (!thinkingLevel) return null;
  const out = {};
  for (const p of overrideProvidersForPreset(preset)) {
    const v = String(modelOverride?.[p] ?? '').trim();
    if (v) out[p] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

const MODEL_OVERRIDE_LABELS = { claude: 'models.overrideClaude', agy: 'models.overrideAgy' };

function ModelOverrideFields({ idPrefix, preset, thinkingLevel, modelOverride, onChange, modelCatalog, disabled = false }) {
  const { t } = useI18n();
  if (!thinkingLevel) return null;
  const providers = overrideProvidersForPreset(preset);
  const titleId = `${idPrefix}-model-title`;
  const fields = providers.map((p) => (
    <div className="field" key={p}>
      <label className="field-label" htmlFor={`${idPrefix}-model-${p}`}>{t(MODEL_OVERRIDE_LABELS[p])}</label>
      <ModelSelect
        id={`${idPrefix}-model-${p}`}
        provider={p}
        value={modelOverride?.[p] ?? ''}
        onChange={(v) => onChange({ ...modelOverride, [p]: v })}
        modelCatalog={modelCatalog}
        emptyLabel={t('models.keepRoleModel')}
        disabled={disabled}
      />
    </div>
  ));
  return (
    <div role="group" aria-labelledby={titleId}>
      <div className="field-label" id={titleId}>{t('models.thinkingModelTitle')}</div>
      {providers.length > 1 ? <div className="field-row-2">{fields}</div> : fields}
      <div className="hint" style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 12 }}>
        {t('models.thinkingModelHint')}
      </div>
    </div>
  );
}

/* ============================================================================
   Add / Scan / Create Workspace Modal
   ============================================================================ */

function WorkspaceModal({ token, workspaceRoot, onClose, onAdded }) {
  const { t } = useI18n();
  const [mode, setMode] = useState('attach'); // 'attach' | 'scan' | 'create'
  const [targetPath, setTargetPath] = useState('');
  const [name, setName] = useState('');
  const [createIfMissing, setCreateIfMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [okMsg, setOkMsg] = useState('');

  async function onSubmit(ev) {
    ev.preventDefault();
    setErr('');
    setOkMsg('');
    setBusy(true);
    try {
      let res;
      if (mode === 'attach') {
        res = await addWorkspace(token, {
          path: targetPath.trim(),
          name: name.trim() || undefined,
          createIfMissing,
        });
        onAdded(res.workspaces, res.workspace?.name);
        onClose();
      } else if (mode === 'scan') {
        res = await addWorkspace(token, {
          path: targetPath.trim(),
          scanSubfolders: true,
        });
        onAdded(res.workspaces, res.added?.[0]?.name);
        setOkMsg(t('ws.scanSuccess', { count: res.count, path: targetPath.trim() }));
        setTimeout(onClose, 900);
      } else {
        res = await addWorkspace(token, {
          name: name.trim(),
          path: '',
        });
        onAdded(res.workspaces, res.workspace?.name);
        onClose();
      }
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="card-header">
          <h2 className="card-title">
            <Icons.FolderPlus size={16} /> {t('ws.modalTitle')}
          </h2>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            <Icons.X size={15} />
          </button>
        </div>

        <div className="modal-tabs">
          <button
            type="button"
            className={`btn btn-sm ${mode === 'attach' ? 'btn-primary' : ''}`}
            onClick={() => {
              setMode('attach');
              setErr('');
            }}
          >
            {t('ws.tabAttach')}
          </button>
          <button
            type="button"
            className={`btn btn-sm ${mode === 'scan' ? 'btn-primary' : ''}`}
            onClick={() => {
              setMode('scan');
              setErr('');
            }}
          >
            {t('ws.tabScan')}
          </button>
          <button
            type="button"
            className={`btn btn-sm ${mode === 'create' ? 'btn-primary' : ''}`}
            onClick={() => {
              setMode('create');
              setErr('');
            }}
          >
            {t('ws.tabCreate')}
          </button>
        </div>

        <form className="card-body" onSubmit={onSubmit}>
          {mode === 'attach' && (
            <>
              <p style={{ marginTop: 0, fontSize: 12.5, color: 'var(--text-secondary)' }}>
                {t('ws.attachDesc')} <code>E:\Projects\INVT-BMS-MONITOR</code>).
              </p>
              <div className="field">
                <label className="field-label">{t('ws.projectPathLabel')}</label>
                <input
                  className="input mono"
                  value={targetPath}
                  onChange={(e) => setTargetPath(e.target.value)}
                  placeholder="E:\Projects\INVT-BMS-MONITOR"
                  required
                />
              </div>
              <div className="field">
                <label className="field-label">{t('ws.displayNameLabel')}</label>
                <input
                  className="input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t('ws.displayNamePlaceholder')}
                />
              </div>
              <div className="toggle-group">
                <label className="check-pill">
                  <input
                    type="checkbox"
                    checked={createIfMissing}
                    onChange={(e) => setCreateIfMissing(e.target.checked)}
                  />
                  {t('ws.createIfMissing')}
                </label>
              </div>
            </>
          )}

          {mode === 'scan' && (
            <>
              <p style={{ marginTop: 0, fontSize: 12.5, color: 'var(--text-secondary)' }}>
                {t('ws.scanDesc')}
              </p>
              <div className="field">
                <label className="field-label">{t('ws.parentPathLabel')}</label>
                <input
                  className="input mono"
                  value={targetPath}
                  onChange={(e) => setTargetPath(e.target.value)}
                  placeholder="E:\Projects"
                  required
                />
                <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    style={{ border: '1px solid var(--border-subtle)' }}
                    onClick={() => setTargetPath('E:\\Projects')}
                  >
                    {t('ws.quickFillProjects')}
                  </button>
                </div>
              </div>
            </>
          )}

          {mode === 'create' && (
            <>
              <p style={{ marginTop: 0, fontSize: 12.5, color: 'var(--text-secondary)' }}>
                {t('ws.createDesc')} <code>{workspaceRoot}</code>.
              </p>
              <div className="field">
                <label className="field-label">{t('ws.newFolderNameLabel')}</label>
                <input
                  className="input mono"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t('ws.newFolderNamePlaceholder')}
                  required
                />
              </div>
            </>
          )}

          {err && <div className="error-banner" style={{ marginBottom: 12 }}>{err}</div>}
          {okMsg && <div className="ok-banner" style={{ marginBottom: 12 }}>{okMsg}</div>}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="btn" onClick={onClose}>
              {t('ws.close')}
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              <Icons.Plus size={14} />
              {busy ? t('ws.processing') : mode === 'scan' ? t('ws.scanAndAddBatch') : t('ws.saveWorkspace')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/* ============================================================================
   Workspace Autopilot Inspector Modal (Auto-Stack, Memory & Allowlist)
   ============================================================================ */

function WorkspaceAutopilotModal({ token, workspaceName, onClose }) {
  const { t } = useI18n();
  const [data, setData] = useState(null);
  const [lessonInput, setLessonInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  async function load() {
    setErr('');
    try {
      const res = await fetchWorkspaceDetails(token, workspaceName);
      setData(res);
    } catch (e) {
      setErr(e.message);
    }
  }

  useEffect(() => {
    void load();
  }, [workspaceName]);

  async function onAddLesson(ev) {
    ev.preventDefault();
    if (!lessonInput.trim() || busy) return;
    setBusy(true);
    try {
      const res = await addWorkspaceMemory(token, workspaceName, lessonInput.trim());
      setData((prev) => ({ ...(prev ?? {}), memory: res.memory ?? [] }));
      setLessonInput('');
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" style={{ maxWidth: 640 }} onClick={(e) => e.stopPropagation()}>
        <div className="card-header">
          <h2 className="card-title">
            <Icons.Cpu size={16} /> {t('ws.autopilotTitle')} <code>{workspaceName}</code>
          </h2>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            <Icons.X size={15} />
          </button>
        </div>

        <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14, maxHeight: '75vh', overflowY: 'auto' }}>
          {err && <div className="error-banner">{err}</div>}
          {!data ? (
            <div style={{ color: 'var(--text-muted)' }}>{t('ws.scanningConfig')}</div>
          ) : (
            <>
              <div>
                <div className="field-label">{t('ws.techStackLabel')}</div>
                <div style={{ fontSize: 12.5, marginBottom: 6 }}>
                  {t('ws.stackPrefix')} {data.stacks?.length ? data.stacks.map((s) => <span key={s} className="badge" style={{ marginRight: 6 }}>{s}</span>) : t('ws.noManifest')}
                </div>
                {data.autoAllowedCommands?.length > 0 && (
                  <div className="cmd-chip-list">
                    {data.autoAllowedCommands.map((c) => (
                      <code key={c} className="cmd-chip">$ {c}</code>
                    ))}
                  </div>
                )}
              </div>

              <div>
                <div className="field-label">{t('ws.savedAllowlistTitle', { count: data.allowlist?.length || 0 })}</div>
                {!data.allowlist?.length ? (
                  <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    {t('ws.allowlistEmpty')}
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {data.allowlist.map((r) => (
                      <div key={r.commandPattern} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 10px', background: 'var(--bg-elevated)', borderRadius: 6 }}>
                        <code style={{ fontSize: 12 }}>$ {r.commandPattern}</code>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={async () => {
                            const out = await removeWorkspaceAllowRule(token, workspaceName, r.commandPattern);
                            setData((prev) => ({ ...prev, allowlist: out.allowlist ?? [] }));
                          }}
                        >
                          {t('ws.revoke')}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div>
                <div className="field-label">{t('ws.memoryTitle', { count: data.memory?.length || 0 })}</div>
                <form onSubmit={onAddLesson} style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                  <input
                    className="input"
                    value={lessonInput}
                    onChange={(e) => setLessonInput(e.target.value)}
                    placeholder={t('ws.memoryPlaceholder')}
                  />
                  <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
                    <Icons.Plus size={13} /> {t('ws.save')}
                  </button>
                </form>

                {!data.memory?.length ? (
                  <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    {t('ws.memoryEmpty')}
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {data.memory.map((m) => (
                      <div key={m.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'center', padding: '7px 10px', background: 'var(--bg-elevated)', borderRadius: 6, fontSize: 12.5 }}>
                        <span>{m.lesson}</span>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={async () => {
                            const out = await deleteWorkspaceMemory(token, workspaceName, m.id);
                            setData((prev) => ({ ...prev, memory: out.memory ?? [] }));
                          }}
                        >
                          <Icons.Trash size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* ============================================================================
   Smart Gate Structured Callout
   ============================================================================ */

function SmartGateStack({ approvals, onDecide }) {
  const { t, locale } = useI18n();
  if (!approvals.length) return null;
  return (
    <div className="gate-stack">
      {approvals.map((a) => {
        const cmds = Array.isArray(a.details?.commands) ? a.details.commands : [];
        const deletedFiles = Array.isArray(a.details?.deletedFiles) ? a.details.deletedFiles : [];
        const changedFiles = Array.isArray(a.details?.changedFiles) ? a.details.changedFiles : [];

        return (
          <div key={a.id} className="gate-alert">
            <div className="gate-alert-top">
              <span className="gate-alert-badge">
                <Icons.Shield size={15} /> {t('gate.approvalRequiredBadge', { id: shortId(a.runId) })}
              </span>
              <span className="tabular" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {fmtDateTime(a.createdAt, locale)}
              </span>
            </div>

            <div className="gate-alert-title">{a.title}</div>

            {(cmds.length > 0 || deletedFiles.length > 0 || changedFiles.length > 0) && (
              <div className="gate-meta-box">
                {cmds.length > 0 && (
                  <div>
                    <div style={{ color: 'var(--text-secondary)', marginBottom: 4 }}>
                      {t('gate.commandsLabel')}
                    </div>
                    <div className="cmd-chip-list">
                      {cmds.map((c, idx) => (
                        <code key={idx} className="cmd-chip">
                          $ {c}
                        </code>
                      ))}
                    </div>
                  </div>
                )}
                {deletedFiles.length > 0 && (
                  <div>
                    <div style={{ color: 'var(--text-secondary)', marginBottom: 4 }}>
                      {t('gate.deletedFilesLabel', { count: deletedFiles.length })}
                    </div>
                    <div className="cmd-chip-list">
                      {deletedFiles.map((f, idx) => (
                        <code key={idx} className="cmd-chip" style={{ color: 'var(--danger)' }}>
                          {f}
                        </code>
                      ))}
                    </div>
                  </div>
                )}
                {changedFiles.length > 0 && (
                  <div>
                    <div style={{ color: 'var(--text-secondary)', marginBottom: 4 }}>
                      {t('gate.targetBranchLabel')} <code>{a.details.branchName}</code> {t('gate.changesCount', { count: changedFiles.length })}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-ok" onClick={() => onDecide(a.id, 'approved', false)}>
                <Icons.Check size={15} /> {t('gate.approveOnce')}
              </button>
              {a.kind === 'risky_command' && cmds.length > 0 && (
                <button type="button" className="btn btn-primary" onClick={() => onDecide(a.id, 'approved', true)}>
                  <Icons.Shield size={15} /> {t('gate.alwaysAllowWorkspace')}
                </button>
              )}
              <button type="button" className="btn btn-danger" onClick={() => onDecide(a.id, 'rejected', false)}>
                <Icons.X size={15} /> {t('gate.rejectOrSkip')}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/* ============================================================================
   Horizontal Connected Stepper
   ============================================================================ */

function PipelineStepper({ visited, currentStage, runStatus }) {
  const { t } = useI18n();
  const normalizedCurrent =
    currentStage === 'DEBUG' || currentStage === 'SMOKE'
      ? 'TEST'
      : currentStage === 'DECIDE'
        ? 'REVIEW'
        : currentStage;

  return (
    <div className="stepper-wrap">
      <div className="stepper">
        {PIPELINE_STEPS.map((step, idx) => {
          const isGateHere = currentStage === 'SMART_GATE' && step.id === 'CODE';
          const isFailedHere = runStatus === 'failed' && normalizedCurrent === step.id;
          const isActive =
            ['running', 'waiting_approval', 'queued', 'sleeping_quota'].includes(runStatus) &&
            normalizedCurrent === step.id;
          const isDone =
            !isFailedHere &&
            ((runStatus === 'done' && step.id === 'DONE') || (visited.has(step.id) && !isActive));

          const stateClass = isFailedHere
            ? 'step-failed'
            : isGateHere
              ? 'step-gate'
              : isActive
                ? 'step-active'
                : isDone
                  ? 'step-done'
                  : '';

          return (
            <div key={step.id} className={`step-node ${stateClass}`}>
              <div className="step-pill">
                {isFailedHere ? (
                  <Icons.X size={12} />
                ) : isDone ? (
                  <Icons.Check size={12} />
                ) : (
                  <span className="step-dot-indicator" />
                )}
                <span>{t(step.labelKey)}</span>
              </div>
              {idx < PIPELINE_STEPS.length - 1 && <div className="step-line" />}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ============================================================================
   Execution Inspector (Right Column of Command Center)
   ============================================================================ */

function RunInspector({ token, run, events, visitedStages, onCancel, onMerge, onRollback }) {
  const { t, locale } = useI18n();
  const [subtab, setSubtab] = useState('timeline');
  const [verbose, setVerbose] = useState(false);
  const [filterText, setFilterText] = useState('');
  const [activeFile, setActiveFile] = useState(null);
  const [patchText, setPatchText] = useState('');
  const [loadingPatch, setLoadingPatch] = useState(false);

  const changes = run?.result?.changes ?? [];

  useEffect(() => {
    setPatchText('');
    if (subtab === 'patch' && run?.id && token) {
      setLoadingPatch(true);
      fetchRunPatch(token, run.id)
        .then((r) => setPatchText(r.patchDiff || ''))
        .catch(() => setPatchText(''))
        .finally(() => setLoadingPatch(false));
    }
  }, [run?.id, subtab, token, run?.status]);

  useEffect(() => {
    if (changes.length > 0 && !changes.some((c) => c.path === activeFile)) {
      setActiveFile(changes[0].path);
    } else if (changes.length === 0) {
      setActiveFile(null);
    }
  }, [run?.id, changes.length]);

  const filteredEvents = useMemo(() => {
    const base = verbose
      ? events
      : events.filter((e) =>
          ['stage', 'log', 'test', 'warn', 'error', 'approval_required', 'approval_resolved'].includes(e.type),
        );
    const q = filterText.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (e) =>
        (e.message || '').toLowerCase().includes(q) ||
        (e.role || '').toLowerCase().includes(q) ||
        (e.type || '').toLowerCase().includes(q),
    );
  }, [events, verbose, filterText]);

  if (!run) {
    return (
      <section className="card">
        <div className="empty-state">
          <Icons.Terminal size={28} />
          <p style={{ marginTop: 10, fontWeight: 600, color: 'var(--text-secondary)' }}>
            {t('insp.emptyTitle')}
          </p>
          <p style={{ fontSize: 12.5 }}>
            {t('insp.emptyDesc')}
          </p>
        </div>
      </section>
    );
  }

  const res = run.result;
  const selectedChange = changes.find((c) => c.path === activeFile) ?? changes[0] ?? null;
  const isRunning = ['queued', 'running', 'waiting_approval', 'sleeping_quota'].includes(run.status);
  const canMerge =
    !isRunning &&
    Boolean(run.branchName) &&
    res?.status === 'approved' &&
    !res?.git?.merged &&
    !res?.git?.rolledBack;
  const canRollbackBranch =
    !isRunning && Boolean(run.branchName) && !res?.git?.merged && !res?.git?.rolledBack;

  return (
    <section className="card">
      <div className="inspector-head">
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }} className="mono">
              #{shortId(run.id)}
            </h2>
            <StatusBadge status={res?.status ?? run.status} />
            <span className="badge" style={{ textTransform: 'none' }}>
              {t('insp.autopilotBadge', { mode: run.autopilotMode || 'trusted' })}
            </span>
            {run.branchName && (
              <span className="badge" style={{ textTransform: 'none' }}>
                <Icons.GitBranch size={12} /> {run.branchName}
                {res?.git?.merged ? ` → ${res.git.mergedInto || 'main'}` : ''}
              </span>
            )}
            {run.dependsOnRunId && (
              <span className="badge" style={{ textTransform: 'none' }}>
                {t('insp.dagAfterBadge', { id: shortId(run.dependsOnRunId) })}
              </span>
            )}
            {run.runtimeConfig?.thinkingLevel && (
              <span className="badge" style={{ textTransform: 'none' }}>
                {t('insp.effortBadge', { level: run.runtimeConfig.thinkingLevel })}
              </span>
            )}
          </div>
          <div className="inspector-meta tabular">
            <span>
              <Icons.Folder size={13} style={{ verticalAlign: '-2px', marginRight: 4 }} />
              <strong>{run.workspace}</strong>
            </span>
            <span>·</span>
            <span>{t('insp.modeLabel')} <code>{run.preset}</code></span>
            <span>·</span>
            <span>{t('insp.sourceMeta', { source: run.source })}</span>
            <span>·</span>
            <span>{t('insp.createdAtMeta', { time: fmtDateTime(run.createdAt, locale) })}</span>
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {canMerge && (
            <button type="button" className="btn btn-ok btn-sm" onClick={() => onMerge(run.id)}>
              <Icons.GitBranch size={13} /> {t('insp.mergeToMain')}
            </button>
          )}
          {canRollbackBranch && (
            <button type="button" className="btn btn-danger btn-sm" onClick={() => onRollback(run.id)}>
              <Icons.Trash size={13} /> {t('insp.rollbackBranch')}
            </button>
          )}
          {isRunning && (
            <button type="button" className="btn btn-danger btn-sm" onClick={() => onCancel(run.id)}>
              <Icons.Stop size={13} /> {t('insp.stopTask')}
            </button>
          )}
        </div>
      </div>

      <div className="prompt-banner">{run.task}</div>

      <PipelineStepper visited={visitedStages} currentStage={run.stage} runStatus={run.status} />

      <div className="subtabs-bar">
        <div className="subtabs">
          <button
            type="button"
            className={`subtab-btn ${subtab === 'timeline' ? 'subtab-btn-active' : ''}`}
            onClick={() => setSubtab('timeline')}
          >
            <Icons.Terminal size={14} /> {t('insp.tabTimeline', { count: events.length })}
          </button>
          <button
            type="button"
            className={`subtab-btn ${subtab === 'review' ? 'subtab-btn-active' : ''}`}
            onClick={() => setSubtab('review')}
          >
            <Icons.Shield size={14} /> {t('insp.tabReview')}
          </button>
          <button
            type="button"
            className={`subtab-btn ${subtab === 'changes' ? 'subtab-btn-active' : ''}`}
            onClick={() => setSubtab('changes')}
          >
            <Icons.FileCode size={14} /> {t('insp.tabChanges', { count: changes.length })}
          </button>
          <button
            type="button"
            className={`subtab-btn ${subtab === 'patch' ? 'subtab-btn-active' : ''}`}
            onClick={() => setSubtab('patch')}
          >
            <Icons.FileCode size={14} /> {t('insp.tabPatch')}
          </button>
          <button
            type="button"
            className={`subtab-btn ${subtab === 'usage' ? 'subtab-btn-active' : ''}`}
            onClick={() => setSubtab('usage')}
          >
            <Icons.Cpu size={14} /> {t('insp.tabUsage')}
          </button>
        </div>
      </div>

      <div className="inspector-body">
        {run.error && <div className="error-banner" style={{ marginTop: 0, marginBottom: 14 }}>{run.error}</div>}

        {subtab === 'timeline' && (
          <>
            <div className="timeline-toolbar">
              <div style={{ position: 'relative', width: 260 }}>
                <input
                  className="input"
                  style={{ paddingLeft: 30, paddingTop: 6, paddingBottom: 6, fontSize: 12 }}
                  placeholder={t('insp.filterEventsPlaceholder')}
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                />
                <span style={{ position: 'absolute', left: 9, top: 7, color: 'var(--text-muted)' }}>
                  <Icons.Search size={14} />
                </span>
              </div>
              <label className="check-pill">
                <input type="checkbox" checked={verbose} onChange={(e) => setVerbose(e.target.checked)} />
                {t('insp.showToolDetails')}
              </label>
            </div>

            <div className="timeline-box mono tabular">
              {filteredEvents.length === 0 ? (
                <div style={{ padding: '18px 16px', color: 'var(--text-muted)' }}>
                  {t('insp.noMatchingEvents')}
                </div>
              ) : (
                filteredEvents.map((e) => (
                  <div key={e.seq} className={`tl-row tl-${e.type}`}>
                    <span className="tl-time">{fmtClock(e.ts, locale)}</span>
                    <span className="tl-tag">{e.type}</span>
                    <span className="tl-msg">
                      {e.role && <span className="tl-role">{e.role}</span>}
                      {e.message}
                      {e.type === 'tool' && e.data?.path ? ` → ${e.data.path}` : ''}
                      {e.type === 'tool' && e.data?.command ? ` → $ ${e.data.command}` : ''}
                    </span>
                  </div>
                ))
              )}
            </div>
          </>
        )}

        {subtab === 'review' && (
          <div>
            {!res ? (
              <div className="empty-state">{t('insp.reviewEmpty')}</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                <div className="card" style={{ background: 'var(--bg-elevated)' }}>
                  <div className="card-header">
                    <h3 className="card-title">{t('insp.reviewerAssessmentTitle')}</h3>
                    <StatusBadge status={res.review?.approved ? 'approved' : 'rejected'} />
                  </div>
                  <div className="card-body">
                    <p style={{ margin: 0 }}>{res.review?.summary || t('insp.noReviewSummary')}</p>
                    {res.review?.issues?.length > 0 && (
                      <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {res.review.issues.map((iss, i) => (
                          <div
                            key={i}
                            style={{
                              padding: '9px 12px',
                              borderRadius: 6,
                              background: 'var(--bg-surface)',
                              border: '1px solid var(--border-subtle)',
                            }}
                          >
                            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 4 }}>
                              <StatusBadge
                                status={iss.severity === 'critical' || iss.severity === 'major' ? 'failed' : 'queued'}
                              />
                              <span style={{ fontWeight: 600, fontSize: 12 }}>{iss.severity.toUpperCase()}</span>
                              {iss.file && <code>{iss.file}</code>}
                            </div>
                            <div>{iss.description}</div>
                            {iss.suggestion && (
                              <div style={{ color: 'var(--text-secondary)', fontSize: 12, marginTop: 4 }}>
                                {t('insp.reviewSuggestion', { text: iss.suggestion })}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                <div className="card" style={{ background: 'var(--bg-elevated)' }}>
                  <div className="card-header">
                    <h3 className="card-title">{t('insp.autoTestsTitle')}</h3>
                    <StatusBadge
                      status={res.tests?.skipped ? 'queued' : res.tests?.passed ? 'approved' : 'failed'}
                    />
                  </div>
                  <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {res.tests?.results?.length ? (
                      res.tests.results.map((testRes, idx) => (
                        <div
                          key={idx}
                          style={{
                            border: '1px solid var(--border-subtle)',
                            borderRadius: 6,
                            overflow: 'hidden',
                            background: 'var(--bg-code)',
                          }}
                        >
                          <div
                            style={{
                              padding: '8px 12px',
                              background: 'var(--bg-surface)',
                              borderBottom: '1px solid var(--border-subtle)',
                              display: 'flex',
                              justifyContent: 'space-between',
                            }}
                          >
                            <code>$ {testRes.command}</code>
                            <span style={{ color: testRes.passed ? 'var(--ok)' : 'var(--danger)', fontWeight: 600 }}>
                              {testRes.passed ? t('insp.testPass') : t('insp.testFail', { code: testRes.exitCode })}
                            </span>
                          </div>
                          {testRes.output && <pre className="code-pre">{testRes.output}</pre>}
                        </div>
                      ))
                    ) : (
                      <div style={{ color: 'var(--text-muted)' }}>{t('insp.noPlannedTests')}</div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {subtab === 'changes' && (
          <div>
            {changes.length === 0 ? (
              <div className="empty-state">{t('insp.noChangedFiles')}</div>
            ) : (
              <div className="ide-split">
                <div className="ide-files">
                  {changes.map((c) => (
                    <button
                      key={c.path}
                      type="button"
                      className={`ide-file-btn ${selectedChange?.path === c.path ? 'ide-file-btn-active' : ''}`}
                      onClick={() => setActiveFile(c.path)}
                    >
                      <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {c.path}
                      </span>
                      <span className={`diff-tag diff-${c.status}`}>
                        {c.status === 'created' ? t('insp.diffNew') : c.status === 'modified' ? t('insp.diffMod') : t('insp.diffDel')}
                      </span>
                    </button>
                  ))}
                </div>
                <div className="ide-code-pane">
                  {selectedChange && (
                    <>
                      <div className="ide-code-header mono">
                        <span>{selectedChange.path}</span>
                        <span>{selectedChange.status.toUpperCase()}</span>
                      </div>
                      <pre className="code-pre">{selectedChange.after ?? t('insp.deletedFilePlaceholder')}</pre>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {subtab === 'patch' && (
          <div>
            {loadingPatch ? (
              <div className="empty-state">{t('insp.loadingPatch')}</div>
            ) : !patchText ? (
              <div className="empty-state">{t('insp.noPatch')}</div>
            ) : (
              <pre className="code-pre" style={{ maxHeight: 520, overflow: 'auto', border: '1px solid var(--border-subtle)', borderRadius: 6 }}>
                {patchText}
              </pre>
            )}
          </div>
        )}

        {subtab === 'usage' && (
          <div>
            {!res?.usage ? (
              <div className="empty-state">{t('insp.usageEmpty')}</div>
            ) : (
              <table className="data-table tabular">
                <thead>
                  <tr>
                    <th>{t('insp.colAgentRole')}</th>
                    <th>{t('insp.colProtocolModelEffort')}</th>
                    <th>{t('insp.colCalls')}</th>
                    <th>{t('insp.colInputTokens')}</th>
                    <th>{t('insp.colOutputTokens')}</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(res.usage).map(([role, u]) => (
                    <tr key={role}>
                      <td style={{ fontWeight: 600, textTransform: 'capitalize' }}>{role}</td>
                      <td>
                        <code>{u.provider || res.models?.[role] || '—'}</code>
                      </td>
                      <td>{u.calls}</td>
                      <td>{fmtTokens(u.inputTokens)}</td>
                      <td>{fmtTokens(u.outputTokens)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

/* ============================================================================
   View 2: Runs Explorer (Full Filterable History & Queue Table)
   ============================================================================ */

function RunsExplorerView({ runs, onOpenRun, onCancel }) {
  const { t, locale } = useI18n();
  const [statusFilter, setStatusFilter] = useState('all');
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    return runs.filter((r) => {
      if (statusFilter !== 'all' && r.status !== statusFilter) return false;
      const q = query.trim().toLowerCase();
      if (!q) return true;
      return (
        r.workspace.toLowerCase().includes(q) ||
        r.task.toLowerCase().includes(q) ||
        r.id.toLowerCase().includes(q)
      );
    });
  }, [runs, statusFilter, query]);

  const filters = [
    { id: 'all', label: t('runs.filterAll') },
    { id: 'running', label: t(STATUS_LABELS.running) },
    { id: 'waiting_approval', label: t(STATUS_LABELS.waiting_approval) },
    { id: 'sleeping_quota', label: t(STATUS_LABELS.sleeping_quota) },
    { id: 'queued', label: t(STATUS_LABELS.queued) },
    { id: 'done', label: t(STATUS_LABELS.done) },
    { id: 'failed', label: t(STATUS_LABELS.failed) },
  ];

  return (
    <section className="card">
      <div className="card-header" style={{ flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {filters.map((f) => (
            <button
              key={f.id}
              type="button"
              className={`btn btn-sm ${statusFilter === f.id ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => setStatusFilter(f.id)}
            >
              {f.label}
            </button>
          ))}
        </div>
        <div style={{ width: 260 }}>
          <input
            className="input"
            style={{ paddingTop: 6, paddingBottom: 6 }}
            placeholder={t('runs.searchPlaceholder')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="empty-state">{t('runs.emptyFiltered')}</div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="data-table tabular">
            <thead>
              <tr>
                <th>{t('runs.colTaskId')}</th>
                <th>{t('runs.colWorkspace')}</th>
                <th>{t('runs.colTask')}</th>
                <th>{t('runs.colEngine')}</th>
                <th>{t('runs.colStage')}</th>
                <th>{t('runs.colStatus')}</th>
                <th>{t('runs.colCreatedAt')}</th>
                <th>{t('runs.colActions')}</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((r) => (
                <tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => onOpenRun(r.id)}>
                  <td className="mono" style={{ fontWeight: 600 }}>#{shortId(r.id)}</td>
                  <td><code>{r.workspace}</code></td>
                  <td style={{ maxWidth: 360 }}>
                    <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {r.task}
                    </div>
                  </td>
                  <td><code>{r.preset}</code></td>
                  <td className="mono" style={{ fontSize: 11.5 }}>{r.stage || '—'}</td>
                  <td><StatusBadge status={r.result?.status ?? r.status} /></td>
                  <td style={{ color: 'var(--text-muted)', fontSize: 12 }}>{fmtDateTime(r.createdAt, locale)}</td>
                  <td onClick={(e) => e.stopPropagation()}>
                    {['queued', 'running', 'waiting_approval', 'sleeping_quota'].includes(r.status) ? (
                      <button type="button" className="btn btn-danger btn-sm" onClick={() => onCancel(r.id)}>
                        {t('runs.cancel')}
                      </button>
                    ) : (
                      <button type="button" className="btn btn-sm" onClick={() => onOpenRun(r.id)}>
                        {t('runs.viewDetails')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/* Import custom roles from JSON: dry-run preview -> confirm -> result. */
function importErrText(t, msg) {
  const key = `models.importErr_${msg}`;
  const text = t(key);
  return text === key ? t('models.importErr_generic') : text;
}

function ImportRolesModal({ token, fileName, data, onClose, onImported }) {
  const { t } = useI18n();
  const [policy, setPolicy] = useState('skip');
  const [phaseState, setPhaseState] = useState('loading'); // loading | preview | error | committing | done
  const [preview, setPreview] = useState(null);
  const [errMsg, setErrMsg] = useState('');
  const [doneRes, setDoneRes] = useState(null);
  const [openPrompts, setOpenPrompts] = useState({});
  const cardRef = useRef(null);
  const reqSeq = useRef(0);
  const busyRef = useRef(false);

  const items = Array.isArray(data?.roles) ? data.roles : [];

  useEffect(() => {
    const seq = ++reqSeq.current;
    setPhaseState('loading');
    importCustomRoles(token, data, { onDuplicate: policy, dryRun: true })
      .then((res) => {
        if (seq !== reqSeq.current) return;
        setPreview(res.result);
        setPhaseState('preview');
      })
      .catch((e) => {
        if (seq !== reqSeq.current) return;
        setErrMsg(importErrText(t, e.message));
        setPhaseState('error');
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [policy]);

  busyRef.current = phaseState === 'committing';

  function requestClose() {
    if (busyRef.current) return;
    onClose();
  }

  useEffect(() => {
    const node = cardRef.current;
    if (node) node.focus();
    function onKey(ev) {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        requestClose();
        return;
      }
      if (ev.key !== 'Tab' || !cardRef.current) return;
      const focusables = Array.from(
        cardRef.current.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'),
      );
      if (focusables.length === 0) {
        ev.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (ev.shiftKey && (active === first || active === cardRef.current)) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && active === last) {
        ev.preventDefault();
        first.focus();
      } else if (!cardRef.current.contains(active)) {
        ev.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function commit() {
    if (phaseState !== 'preview' || !preview || preview.imported.length === 0) return;
    setPhaseState('committing');
    try {
      const res = await importCustomRoles(token, data, { onDuplicate: policy, dryRun: false });
      setDoneRes(res.result);
      onImported(res.customRoles ?? []);
      setPhaseState('done');
    } catch (e) {
      setErrMsg(importErrText(t, e.message));
      setPhaseState('error');
    }
  }

  const text = (v, max = 80) => (typeof v === 'string' ? v.slice(0, max) : '');
  const skippedByIdx = new Map((preview?.skipped ?? []).map((s) => [s.index, s]));
  const renamedByIdx = new Map((preview?.renamed ?? []).map((r) => [r.index, r]));
  const rejectedByIdx = new Map((preview?.rejected ?? []).map((r) => [r.index, r]));
  const dupCount = (preview?.skipped?.length ?? 0) + (preview?.renamed?.length ?? 0);
  const addCount = preview?.imported?.length ?? 0;
  const errCount = preview?.rejected?.length ?? 0;
  const showItems = phaseState === 'preview' || phaseState === 'committing';

  return (
    <div className="modal-backdrop import-roles-backdrop" onClick={requestClose}>
      <div
        ref={cardRef}
        tabIndex={-1}
        className="modal-card import-roles-card"
        style={{ maxWidth: 640 }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-roles-title"
        aria-busy={phaseState === 'loading' || phaseState === 'committing'}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="card-header">
          <div style={{ minWidth: 0 }}>
            <h2 className="card-title" id="import-roles-title">
              <Icons.Cpu size={16} /> {t('models.importTitle')}
            </h2>
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>{fileName}</div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label={t('models.importCloseAria')}
            disabled={phaseState === 'committing'}
            onClick={requestClose}
          >
            <Icons.X size={15} />
          </button>
        </div>

        <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12, maxHeight: '75vh', overflowY: 'auto' }}>
          <div className="tg-warn" style={{ margin: 0 }}>{t('models.importDisabledBanner')}</div>

          {phaseState === 'loading' && <div style={{ color: 'var(--text-muted)' }}>{t('models.importChecking')}</div>}

          {phaseState === 'error' && (
            <div className="error-banner" role="alert" style={{ margin: 0 }}>{errMsg}</div>
          )}

          {phaseState === 'done' && doneRes && (
            <>
              <div className="ok-banner" role="status" style={{ margin: 0 }}>
                {t('models.importDone', {
                  count: doneRes.imported.length,
                  skipped: doneRes.skipped.length,
                  renamed: doneRes.renamed.length,
                  rejected: doneRes.rejected.length,
                })}
              </div>
              {doneRes.imported.length > 0 && (
                <div>
                  <div className="field-label">{t('models.importAdded')}</div>
                  <ul style={{ margin: 0, paddingLeft: 18, overflowWrap: 'anywhere', fontSize: 12.5 }}>
                    {doneRes.imported.map((l, i) => <li key={`a${i}`}>{l}</li>)}
                  </ul>
                </div>
              )}
              {doneRes.skipped.length > 0 && (
                <div>
                  <div className="field-label">{t('models.importSkippedList')}</div>
                  <ul style={{ margin: 0, paddingLeft: 18, overflowWrap: 'anywhere', fontSize: 12.5 }}>
                    {doneRes.skipped.map((s) => <li key={`s${s.index}`}>{s.label}</li>)}
                  </ul>
                </div>
              )}
              {doneRes.renamed.length > 0 && (
                <div>
                  <div className="field-label">{t('models.importRenamedList')}</div>
                  <ul style={{ margin: 0, paddingLeft: 18, overflowWrap: 'anywhere', fontSize: 12.5 }}>
                    {doneRes.renamed.map((r) => <li key={`r${r.index}`}>{r.from} {'->'} {r.to}</li>)}
                  </ul>
                </div>
              )}
            </>
          )}

          {(showItems || (phaseState === 'loading' && preview)) && preview && (
            <>
              <div role="status" aria-live="polite" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {addCount > 0 && <span className="badge badge-ok">{t('models.importSumAdd', { count: addCount })}</span>}
                {dupCount > 0 && <span className="badge badge-warn">{t('models.importSumDup', { count: dupCount })}</span>}
                {errCount > 0 && <span className="badge badge-err">{t('models.importSumErr', { count: errCount })}</span>}
              </div>

              <fieldset style={{ border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-md)', padding: '8px 12px', margin: 0 }}>
                <legend className="field-label" style={{ padding: '0 6px' }}>{t('models.importDupLegend')}</legend>
                <label style={{ display: 'flex', gap: 8, alignItems: 'center', minHeight: 28, fontSize: 12.5 }}>
                  <input
                    type="radio"
                    name="import-dup-policy"
                    checked={policy === 'skip'}
                    disabled={phaseState === 'committing'}
                    onChange={() => setPolicy('skip')}
                  />
                  {t('models.importDupSkip')}
                </label>
                <label style={{ display: 'flex', gap: 8, alignItems: 'center', minHeight: 28, fontSize: 12.5 }}>
                  <input
                    type="radio"
                    name="import-dup-policy"
                    checked={policy === 'rename'}
                    disabled={phaseState === 'committing'}
                    onChange={() => setPolicy('rename')}
                  />
                  {t('models.importDupRename')}
                </label>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 4 }}>{t('models.importDupHint')}</div>
              </fieldset>

              {addCount === 0 && <div className="tg-warn" style={{ margin: 0 }}>{t('models.importNothing')}</div>}

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {items.map((raw, index) => {
                  const obj = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
                  const rej = rejectedByIdx.get(index);
                  const skip = skippedByIdx.get(index);
                  const ren = renamedByIdx.get(index);
                  const label = obj ? text(obj.label, 60) : '';
                  const prompt = obj ? text(obj.systemPrompt, 12000) : '';
                  const promptId = `import-prompt-${index}`;
                  let badge = <span className="badge badge-ok">{t('models.importItemOk')}</span>;
                  let note = null;
                  if (rej) {
                    badge = <span className="badge badge-err">{t('models.importItemErr')}</span>;
                    note = `${t('models.importItemNum', { index: index + 1 })}: ${importErrText(t, rej.reason)}`;
                  } else if (skip) {
                    badge = <span className="badge badge-warn">{t('models.importItemDup')}</span>;
                    note = t('models.importDupSkipNote');
                  } else if (ren) {
                    badge = <span className="badge badge-warn">{t('models.importItemDup')}</span>;
                    note = t('models.importDupRenameNote', { to: ren.to });
                  }
                  return (
                    <div
                      key={`it${index}`}
                      style={{
                        background: 'var(--bg-elevated)',
                        border: '1px solid var(--border-subtle)',
                        borderRadius: 'var(--radius-md)',
                        padding: '10px 12px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                        {badge}
                        {label && <strong style={{ overflowWrap: 'anywhere' }}>{label}</strong>}
                      </div>
                      {obj && (
                        <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', overflowWrap: 'anywhere' }}>
                          {text(obj.phase, 20)} / {text(obj.mode, 20)} / {text(obj.provider, 20)}
                        </div>
                      )}
                      {note && <div style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{note}</div>}
                      {!rej && prompt && (
                        <div>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            aria-expanded={Boolean(openPrompts[index])}
                            aria-controls={promptId}
                            onClick={() => setOpenPrompts((p) => ({ ...p, [index]: !p[index] }))}
                          >
                            {openPrompts[index] ? t('models.importHidePrompt') : t('models.importViewPrompt')}
                          </button>
                          {openPrompts[index] && (
                            <pre
                              id={promptId}
                              style={{
                                background: 'var(--bg-input)',
                                maxHeight: 90,
                                overflow: 'auto',
                                whiteSpace: 'pre-wrap',
                                overflowWrap: 'anywhere',
                                margin: '6px 0 0',
                                padding: 8,
                                fontSize: 11.5,
                                borderRadius: 'var(--radius-sm)',
                              }}
                            >
                              {prompt}
                            </pre>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}

          <div className="import-roles-footer" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
            {phaseState === 'done' ? (
              <button type="button" className="btn btn-primary" onClick={onClose}>{t('models.importFinish')}</button>
            ) : (
              <>
                <button type="button" className="btn" disabled={phaseState === 'committing'} onClick={requestClose}>
                  {t('models.importCancel')}
                </button>
                {phaseState !== 'error' && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={phaseState !== 'preview' || addCount === 0}
                    onClick={commit}
                  >
                    {phaseState === 'committing' ? t('models.importCommitting') : t('models.importConfirm', { count: addCount })}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ============================================================================
   View 3.5: Protocol, Model & Thinking Level Configuration
   ============================================================================ */

function ModelProtocolView({
  token,
  settingsData,
  modelCatalog,
  customRoles,
  onRefreshModels,
  onRolesChanged,
  onSaved,
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [scanningModels, setScanningModels] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  // Custom role creator / editor state
  const [roleEditorOpen, setRoleEditorOpen] = useState(false);
  const [editingRoleId, setEditingRoleId] = useState(null);
  const [roleForm, setRoleForm] = useState({
    label: '',
    description: '',
    phase: 'reviewer',
    mode: 'readonly',
    provider: 'agy',
    model: 'default',
    effort: 'high',
    systemPrompt: '',
    enabled: true,
  });
  const [roleBusy, setRoleBusy] = useState(false);
  const [importState, setImportState] = useState(null); // { fileName, data }
  const importInputRef = useRef(null);
  const importBtnRef = useRef(null);
  const [confirmDeleteRoleId, setConfirmDeleteRoleId] = useState(null);
  const [busyRoleId, setBusyRoleId] = useState(null);
  const [roleRowError, setRoleRowError] = useState(null);
  const roleDeleteBtnRefs = useRef({});
  const cancelDeleteRoleRef = useRef(null);
  const rolesTitleRef = useRef(null);

  useEffect(() => {
    if (confirmDeleteRoleId) cancelDeleteRoleRef.current?.focus();
  }, [confirmDeleteRoleId]);

  useEffect(() => {
    if (settingsData?.runtimeConfig) {
      setDraft(JSON.parse(JSON.stringify(settingsData.runtimeConfig)));
    }
  }, [settingsData]);

  if (!draft) {
    return <div className="empty-state">{t('models.loadingConfig')}</div>;
  }

  function applyPreset(presetKey) {
    const template = settingsData?.presets?.[presetKey];
    if (template) {
      setDraft(JSON.parse(JSON.stringify(template)));
      setMsg('');
    }
  }

  function applyGlobalEffort(eff) {
    setDraft((prev) => {
      const next = JSON.parse(JSON.stringify(prev));
      for (const r of ROLE_META) {
        if (next.roles[r.key]) next.roles[r.key].effort = eff;
      }
      return next;
    });
  }

  function updateRole(roleKey, field, value) {
    setDraft((prev) => {
      const next = JSON.parse(JSON.stringify(prev));
      next.preset = 'custom';
      next.roles[roleKey][field] = value;
      if (field === 'provider') {
        next.roles[roleKey].model = defaultModelForProtocol(value, roleKey);
      }
      return next;
    });
  }

  async function onSave() {
    setSaving(true);
    setErr('');
    setMsg('');
    try {
      const res = await saveSettings(token, draft);
      onSaved(res.runtimeConfig);
      setMsg(t('models.savedDefaultNotice'));
    } catch (e) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  }

  async function onReset() {
    setSaving(true);
    setErr('');
    setMsg('');
    try {
      const res = await resetSettings(token);
      onSaved(res.runtimeConfig);
      setMsg(t('models.resetEnvNotice'));
    } catch (e) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleScanModels() {
    setScanningModels(true);
    setErr('');
    try {
      const cat = await onRefreshModels(true);
      setMsg(
        t('models.scannedModelsNotice', {
          agy: cat?.agy?.length || 0,
          claude: cat?.claude?.length || 0,
          gemini: cat?.gemini?.length || 0,
        }),
      );
    } catch (e) {
      setErr(e.message);
    } finally {
      setScanningModels(false);
    }
  }

  function openNewRoleModal(tpl = null) {
    setEditingRoleId(null);
    setRoleForm(
      tpl
        ? {
            label: t(tpl.labelKey),
            description: t(tpl.descriptionKey),
            phase: tpl.phase,
            mode: tpl.mode,
            provider: tpl.provider,
            model: tpl.model,
            effort: tpl.effort,
            systemPrompt: tpl.systemPrompt,
            enabled: true,
          }
        : {
            label: '',
            description: '',
            phase: 'reviewer',
            mode: 'readonly',
            provider: 'agy',
            model: 'default',
            effort: 'high',
            systemPrompt: '',
            enabled: true,
          },
    );
    setRoleEditorOpen(true);
  }

  function openEditRoleModal(cr) {
    setEditingRoleId(cr.id);
    setRoleForm({
      label: cr.label,
      description: cr.description || '',
      phase: cr.phase,
      mode: cr.mode,
      provider: cr.provider,
      model: cr.model,
      effort: cr.effort,
      systemPrompt: cr.systemPrompt,
      enabled: cr.enabled,
    });
    setRoleEditorOpen(true);
  }

  async function submitCustomRoleForm(ev) {
    ev.preventDefault();
    setRoleBusy(true);
    setErr('');
    try {
      if (editingRoleId) {
        const res = await updateCustomRole(token, editingRoleId, roleForm);
        onRolesChanged(res.customRoles ?? []);
        setMsg(t('models.roleUpdatedNotice', { label: roleForm.label }));
      } else {
        const res = await createCustomRole(token, roleForm);
        onRolesChanged(res.customRoles ?? []);
        setMsg(t('models.roleCreatedNotice', { label: roleForm.label }));
      }
      setRoleEditorOpen(false);
    } catch (e) {
      setErr(e.message);
    } finally {
      setRoleBusy(false);
    }
  }

  async function handleExportRoles() {
    setErr('');
    setMsg('');
    try {
      const data = await exportCustomRoles(token);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const fileName = `custom-roles-${stamp}.json`;
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMsg(t('models.exportedNotice', { count: data.roles?.length ?? 0, file: fileName }));
    } catch (e) {
      setErr(e.message);
    }
  }

  async function handleImportFileChosen(ev) {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;
    setErr('');
    setMsg('');
    if (file.size > 1024 * 1024) {
      setErr(t('models.importFileTooLarge'));
      return;
    }
    try {
      const data = JSON.parse(await file.text());
      setImportState({ fileName: file.name, data });
    } catch {
      setErr(t('models.importFileInvalid'));
    }
  }

  function closeImportModal() {
    setImportState(null);
    setTimeout(() => importBtnRef.current?.focus(), 0);
  }

  async function quickPatchCustomRole(id, patch) {
    try {
      const res = await updateCustomRole(token, id, patch);
      onRolesChanged(res.customRoles ?? []);
    } catch (e) {
      setErr(e.message);
    }
  }

  function cancelDeleteCustomRole(id) {
    setConfirmDeleteRoleId(null);
    roleDeleteBtnRefs.current[id]?.focus();
  }

  async function handleDeleteCustomRole(cr) {
    setBusyRoleId(cr.id);
    setRoleRowError(null);
    try {
      const res = await deleteCustomRole(token, cr.id);
      onRolesChanged(res.customRoles ?? []);
      setMsg(t('models.roleDeletedNotice', { label: cr.label }));
      setConfirmDeleteRoleId(null);
      rolesTitleRef.current?.focus();
    } catch (e) {
      setRoleRowError({ id: cr.id, message: e.message });
      setConfirmDeleteRoleId(null);
      setTimeout(() => roleDeleteBtnRefs.current[cr.id]?.focus(), 0);
    } finally {
      setBusyRoleId(null);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <section className="card">
        <div className="card-header" style={{ flexWrap: 'wrap' }}>
          <h2 className="card-title">
            <Icons.Sliders size={15} /> {t('models.coreSectionTitle')}
          </h2>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-sm" onClick={handleScanModels} disabled={scanningModels}>
              <Icons.Refresh size={13} />{' '}
              {scanningModels
                ? t('models.scanningCliApi')
                : t('models.scanModelsBtn', {
                    agy: modelCatalog?.agy?.length || 0,
                    claude: modelCatalog?.claude?.length || 0,
                  })}
            </button>
            <button type="button" className="btn btn-sm" onClick={onReset} disabled={saving}>
              <Icons.Refresh size={13} /> {t('models.restoreEnvBtn')}
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={onSave} disabled={saving}>
              <Icons.Check size={14} /> {saving ? t('models.saving') : t('models.saveSystemDefaultBtn')}
            </button>
          </div>
        </div>

        <div className="card-body">
          <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', alignItems: 'center', marginBottom: 14 }}>
            <div>
              <div className="field-label">{t('models.quickPresetLabel')}</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {[
                  { id: 'hybrid', label: t('models.presetHybrid') },
                  { id: 'agy', label: t('models.presetAgy') },
                  { id: 'claude', label: t('models.presetClaude') },
                ].map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`btn btn-sm ${draft.preset === p.id ? 'btn-primary' : ''}`}
                    onClick={() => applyPreset(p.id)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="field-label">{t('models.quickEffortAllLabel')}</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {EFFORT_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className="btn btn-sm"
                    onClick={() => applyGlobalEffort(opt.value)}
                  >
                    {opt.value.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="field-label">{t('models.defaultAutopilotLabel')}</div>
              <select
                className="select"
                value={draft.autopilotMode || 'trusted'}
                onChange={(e) => setDraft((prev) => ({ ...prev, autopilotMode: e.target.value }))}
              >
                {AUTOPILOT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {t(o.labelKey)}
                  </option>
                ))}
              </select>
            </div>

            <label className="check-pill" style={{ marginTop: 14 }}>
              <input
                type="checkbox"
                checked={Boolean(draft.autoFallback)}
                onChange={(e) => setDraft((prev) => ({ ...prev, autoFallback: e.target.checked }))}
              />
              {t('models.autoFallbackLabel')}
            </label>
          </div>

          {msg && <div className="ok-banner" style={{ marginBottom: 14 }}>{msg}</div>}
          {err && <div className="error-banner" style={{ marginBottom: 14 }}>{err}</div>}

          <div className="role-matrix">
            <div
              className="role-row"
              style={{
                background: 'transparent',
                border: 'none',
                padding: '0 14px 2px',
                fontSize: 11,
                fontWeight: 700,
                textTransform: 'uppercase',
                color: 'var(--text-muted)',
              }}
            >
              <span>{t('insp.colAgentRole')}</span>
              <span>{t('models.colProtocol')}</span>
              <span>{t('models.colModelIdAlias')}</span>
              <span>{t('models.colThinkingEffort')}</span>
            </div>

            {ROLE_META.map((role) => {
              const cfg = draft.roles[role.key] || { provider: 'claude', model: 'opus', effort: 'high', enabled: true };
              const isEnabled = role.key === 'coder' ? true : cfg.enabled !== false;

              return (
                <div key={role.key} className={`role-row ${!isEnabled ? 'role-row-disabled' : ''}`}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <input
                        type="checkbox"
                        checked={isEnabled}
                        disabled={role.key === 'coder'}
                        title={role.key === 'coder' ? t('models.coderRequiredTitle') : t('models.toggleRoleStepTitle')}
                        onChange={(e) => updateRole(role.key, 'enabled', e.target.checked)}
                      />
                      <span style={{ fontWeight: 650 }}>{t(role.labelKey)}</span>
                      {role.key === 'coder' ? (
                        <span className="badge" style={{ fontSize: 9.5 }}>{t('models.badgeRequired')}</span>
                      ) : !isEnabled ? (
                        <span className="badge" style={{ fontSize: 9.5 }}>{t('models.badgeSkipped')}</span>
                      ) : null}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>{t(role.descKey)}</div>
                  </div>

                  <select
                    className="select"
                    value={cfg.provider}
                    disabled={!isEnabled}
                    onChange={(e) => updateRole(role.key, 'provider', e.target.value)}
                  >
                    <option value="claude">Claude Code CLI</option>
                    <option value="agy">Antigravity CLI (agy)</option>
                    {!role.coding && <option value="gemini">Gemini Direct API</option>}
                  </select>

                  <ModelSelect
                    provider={cfg.provider}
                    value={cfg.model}
                    modelCatalog={modelCatalog}
                    onChange={(val) => updateRole(role.key, 'model', val)}
                  />

                  <select
                    className="select"
                    value={cfg.effort}
                    disabled={!isEnabled}
                    onChange={(e) => updateRole(role.key, 'effort', e.target.value)}
                  >
                    {EFFORT_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {t(opt.labelKey)}
                      </option>
                    ))}
                  </select>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Dynamic Custom Specialist Agent Roles Card */}
      <section className="card">
        <div className="card-header" style={{ flexWrap: 'wrap' }}>
          <div>
            <h2 className="card-title" ref={rolesTitleRef} tabIndex={-1}>
              <Icons.Cpu size={15} /> {t('models.customRolesTitle', { count: customRoles.length })}
            </h2>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
              {t('models.customRolesSubtitle')}
            </div>
          </div>
          <div className="role-io-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={customRoles.length === 0}
              title={customRoles.length === 0 ? t('models.exportRolesEmptyTitle') : undefined}
              onClick={handleExportRoles}
            >
              {t('models.exportRolesBtn')}
            </button>
            <button
              type="button"
              ref={importBtnRef}
              className="btn btn-sm"
              disabled={Boolean(importState)}
              onClick={() => importInputRef.current?.click()}
            >
              {t('models.importRolesBtn')}
            </button>
            <input
              ref={importInputRef}
              type="file"
              accept=".json,application/json"
              hidden
              aria-label={t('models.importRolesAria')}
              onChange={handleImportFileChosen}
            />
            <button type="button" className="btn btn-primary btn-sm" onClick={() => openNewRoleModal(null)}>
              <Icons.Plus size={14} /> {t('models.addRoleBtn')}
            </button>
          </div>
        </div>
        {importState && (
          <ImportRolesModal
            token={token}
            fileName={importState.fileName}
            data={importState.data}
            onClose={closeImportModal}
            onImported={(next) => onRolesChanged(next)}
          />
        )}

        <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ fontSize: 12, color: 'var(--text-secondary)', marginRight: 4 }}>{t('models.quickAddFromTemplate')}</span>
            {SPECIALIST_ROLE_TEMPLATES.map((tpl) => (
              <button
                key={tpl.labelKey}
                type="button"
                className="btn btn-sm"
                onClick={() => openNewRoleModal(tpl)}
              >
                <Icons.Plus size={12} /> {t(tpl.labelKey)}
              </button>
            ))}
          </div>

          {roleEditorOpen && (
            <form
              onSubmit={submitCustomRoleForm}
              style={{
                padding: 14,
                background: 'var(--bg-elevated)',
                border: '1px solid var(--accent-border)',
                borderRadius: 8,
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div style={{ fontWeight: 700, fontSize: 13.5 }}>
                {editingRoleId ? t('models.editRoleTitle') : t('models.newRoleTitle')}
              </div>
              <div className="field-row-2">
                <div className="field" style={{ marginBottom: 0 }}>
                  <label className="field-label">{t('models.roleNameLabel')}</label>
                  <input
                    className="input"
                    value={roleForm.label}
                    onChange={(e) => setRoleForm((p) => ({ ...p, label: e.target.value }))}
                    required
                  />
                </div>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label className="field-label">{t('models.shortDescLabel')}</label>
                  <input
                    className="input"
                    value={roleForm.description}
                    onChange={(e) => setRoleForm((p) => ({ ...p, description: e.target.value }))}
                    placeholder={t('models.shortDescPlaceholder')}
                  />
                </div>
              </div>

              <div className="field-row-2">
                <div className="field" style={{ marginBottom: 0 }}>
                  <label className="field-label">{t('models.pipelinePhaseLabel')}</label>
                  <select
                    className="select"
                    value={roleForm.phase}
                    onChange={(e) => {
                      const ph = e.target.value;
                      setRoleForm((p) => ({
                        ...p,
                        phase: ph,
                        mode: ph === 'post_code' ? p.mode : 'readonly',
                      }));
                    }}
                  >
                    {CUSTOM_PHASE_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>{t(o.labelKey)}</option>
                    ))}
                  </select>
                </div>

                <div className="field" style={{ marginBottom: 0 }}>
                  <label className="field-label">{t('models.workspacePermLabel')}</label>
                  <select
                    className="select"
                    value={roleForm.phase === 'post_code' ? roleForm.mode : 'readonly'}
                    disabled={roleForm.phase !== 'post_code'}
                    onChange={(e) => {
                      const nextMode = e.target.value;
                      setRoleForm((p) => ({
                        ...p,
                        mode: nextMode,
                        provider: nextMode === 'coding' && p.provider === 'gemini' ? 'agy' : p.provider,
                      }));
                    }}
                  >
                    <option value="readonly">{t('models.modeReadonlyOption')}</option>
                    <option value="coding">{t('models.modeCodingOption')}</option>
                  </select>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.4fr 1fr', gap: 10 }}>
                <div>
                  <label className="field-label">{t('models.colProtocol')}</label>
                  <select
                    className="select"
                    value={roleForm.provider}
                    onChange={(e) => {
                      const prov = e.target.value;
                      setRoleForm((p) => ({
                        ...p,
                        provider: prov,
                        model: defaultModelForProtocol(prov, 'reviewer'),
                      }));
                    }}
                  >
                    <option value="agy">Antigravity CLI (agy)</option>
                    <option value="claude">Claude Code CLI</option>
                    {roleForm.mode !== 'coding' && <option value="gemini">Gemini Direct API</option>}
                  </select>
                </div>

                <div>
                  <label className="field-label">{t('models.modelLabel')}</label>
                  <ModelSelect
                    provider={roleForm.provider}
                    value={roleForm.model}
                    modelCatalog={modelCatalog}
                    onChange={(val) => setRoleForm((p) => ({ ...p, model: val }))}
                  />
                </div>

                <div>
                  <label className="field-label">{t('models.colThinkingEffort')}</label>
                  <select
                    className="select"
                    value={roleForm.effort}
                    onChange={(e) => setRoleForm((p) => ({ ...p, effort: e.target.value }))}
                  >
                    {EFFORT_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>{t(o.labelKey)}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="field-label">{t('models.systemPromptLabel')}</label>
                <textarea
                  className="textarea"
                  rows={3}
                  value={roleForm.systemPrompt}
                  onChange={(e) => setRoleForm((p) => ({ ...p, systemPrompt: e.target.value }))}
                  placeholder={t('models.systemPromptPlaceholder')}
                  required
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="btn" onClick={() => setRoleEditorOpen(false)}>
                  {t('runs.cancel')}
                </button>
                <button type="submit" className="btn btn-primary" disabled={roleBusy}>
                  <Icons.Check size={14} /> {roleBusy ? t('models.saving') : editingRoleId ? t('models.updateRoleBtn') : t('models.createRoleBtn')}
                </button>
              </div>
            </form>
          )}

          {customRoles.length === 0 ? (
            <div className="empty-state" style={{ padding: '22px 14px' }}>
              {t('models.customRolesEmptyPrefix')} <strong>{t('models.tplSecurityAuditorLabel')}</strong>{' '}
              {t('models.customRolesEmptyOr')} <strong>{t('models.tplQaTestWriterLabel')}</strong>
              {t('models.customRolesEmptySuffix')}
            </div>
          ) : (
            <div className="role-matrix" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {customRoles.map((cr) => (
                <Fragment key={cr.id}>
                <div className={`role-row role-row-custom ${!cr.enabled ? 'role-row-disabled' : ''}`}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <input
                        type="checkbox"
                        checked={cr.enabled}
                        onChange={(e) => quickPatchCustomRole(cr.id, { enabled: e.target.checked })}
                      />
                      <span style={{ fontWeight: 650 }}>{cr.label}</span>
                      <span className="badge" style={{ fontSize: 9.5, textTransform: 'none' }}>
                        {t('models.phaseModeBadge', {
                          phase:
                            cr.phase === 'pre_plan'
                              ? t('models.phaseShortPrePlan')
                              : cr.phase === 'post_code'
                                ? t('models.phaseShortPostCode')
                                : t('common.stepReview'),
                          mode: cr.mode === 'coding' ? t('models.modeShortCoding') : t('models.modeShortReadonly'),
                        })}
                      </span>
                    </div>
                    {cr.description && (
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>{cr.description}</div>
                    )}
                  </div>

                  <select
                    className="select"
                    value={cr.provider}
                    onChange={(e) =>
                      quickPatchCustomRole(cr.id, {
                        provider: e.target.value,
                        model: defaultModelForProtocol(e.target.value, 'reviewer'),
                      })
                    }
                  >
                    <option value="agy">Antigravity CLI (agy)</option>
                    <option value="claude">Claude Code CLI</option>
                    {cr.mode !== 'coding' && <option value="gemini">Gemini Direct API</option>}
                  </select>

                  <ModelSelect
                    provider={cr.provider}
                    value={cr.model}
                    modelCatalog={modelCatalog}
                    onChange={(val) => quickPatchCustomRole(cr.id, { model: val })}
                  />

                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'nowrap', minWidth: 0 }}>
                    <select
                      className="select"
                      value={cr.effort}
                      onChange={(e) => quickPatchCustomRole(cr.id, { effort: e.target.value })}
                    >
                      {EFFORT_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>{o.value}</option>
                      ))}
                    </select>
                    <button type="button" className="btn btn-sm" title={t('models.editRolePromptTitle')} onClick={() => openEditRoleModal(cr)}>
                      {t('models.editBtn')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      title={t('models.deleteRoleTitle')}
                      aria-label={t('models.deleteRoleAria', { label: cr.label })}
                      ref={(el) => {
                        if (el) roleDeleteBtnRefs.current[cr.id] = el;
                        else delete roleDeleteBtnRefs.current[cr.id];
                      }}
                      disabled={busyRoleId === cr.id}
                      onClick={() => {
                        setRoleRowError(null);
                        setConfirmDeleteRoleId(cr.id);
                      }}
                    >
                      <Icons.Trash size={13} />
                    </button>
                  </div>
                </div>
                {confirmDeleteRoleId === cr.id && (
                  <div
                    className="row-confirm"
                    role="group"
                    aria-labelledby={`role-confirm-${cr.id}`}
                    aria-busy={busyRoleId === cr.id}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && busyRoleId !== cr.id) {
                        e.stopPropagation();
                        cancelDeleteCustomRole(cr.id);
                      }
                    }}
                  >
                    <Icons.Trash size={14} />
                    <div className="row-confirm-text">
                      <strong id={`role-confirm-${cr.id}`}>{t('models.deleteRoleConfirmTitle', { label: cr.label })}</strong>
                      <span className="row-confirm-hint">{t('models.deleteRoleConfirmHint')}</span>
                    </div>
                    <div className="row-confirm-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        ref={cancelDeleteRoleRef}
                        disabled={busyRoleId === cr.id}
                        onClick={() => cancelDeleteCustomRole(cr.id)}
                      >
                        {t('models.cancelDeleteRole')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger-solid"
                        disabled={busyRoleId === cr.id}
                        onClick={() => void handleDeleteCustomRole(cr)}
                      >
                        {busyRoleId === cr.id ? t('models.deletingRole') : t('models.deleteRoleConfirmBtn')}
                      </button>
                    </div>
                  </div>
                )}
                {roleRowError?.id === cr.id && (
                  <div className="row-notice" role="alert">
                    <span aria-hidden="true">⚠</span>
                    <span className="row-notice-text">
                      {t('models.deleteRoleErr')}: <span className="mono">{roleRowError.message}</span>
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      aria-label={t('sched.errCloseAria')}
                      onClick={() => setRoleRowError(null)}
                    >
                      {t('sched.errClose')}
                    </button>
                  </div>
                )}
                </Fragment>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

/* ============================================================================
   View 4: Cron & Recurring Schedules
   ============================================================================ */

function mapTelegramError(message, t) {
  if (message === 'Invalid Telegram token format') return t('tg.errFormat');
  if (message === 'Telegram rejected the token') return t('tg.errRejected');
  if (message === 'Cannot reach Telegram') return t('tg.errNetwork');
  if (message === 'Cannot save the allowed chat list') return t('tg.errPersist');
  return message;
}

function fmtCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = String(Math.floor(total / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function TelegramView({ token, tick, onChanged }) {
  const { t } = useI18n();
  const [state, setState] = useState(null);
  const [loadErr, setLoadErr] = useState('');
  const [tokenInput, setTokenInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveFocus, setSaveFocus] = useState(null);
  const [saveErr, setSaveErr] = useState('');
  const [saveOk, setSaveOk] = useState('');
  const [code, setCode] = useState(null); // { code, expiresAt } kept only in component state
  const [codeNote, setCodeNote] = useState(''); // '' | 'expired' | 'done'
  const [pairedId, setPairedId] = useState('');
  const [codeBusy, setCodeBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [copied, setCopied] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [testMsg, setTestMsg] = useState(null); // { ok, text }
  const [confirmDisc, setConfirmDisc] = useState(false);
  const [discBusy, setDiscBusy] = useState(false);
  const [confirmChat, setConfirmChat] = useState(null);
  const [chatBusy, setChatBusy] = useState(false);
  const [actionErr, setActionErr] = useState('');
  const tokenRef = useRef(null);
  const testBtnRef = useRef(null);
  const createCodeRef = useRef(null);
  const discBtnRef = useRef(null);
  const cancelDiscRef = useRef(null);
  const chatDelRefs = useRef({});
  const cancelChatRef = useRef(null);
  const refocusChatId = useRef(null);
  const chatsTitleRef = useRef(null);
  const knownChats = useRef(null);

  async function reload() {
    try {
      const next = await fetchTelegram(token);
      setState(next);
      setLoadErr('');
    } catch {
      setLoadErr(t('tg.loadFail'));
    }
  }

  useEffect(() => {
    void reload();
  }, [token, tick]);

  useEffect(() => {
    if (!state) return;
    const ids = state.allowedChats.map((c) => c.id);
    if (knownChats.current && code) {
      const added = ids.find((id) => !knownChats.current.includes(id));
      if (added) {
        setCode(null);
        setCodeNote('done');
        setPairedId(added);
      }
    }
    knownChats.current = ids;
  }, [state]);

  useEffect(() => {
    if (!code) return undefined;
    const clock = setInterval(() => setNow(Date.now()), 1000);
    const poll = setInterval(() => void reload(), 3000);
    return () => {
      clearInterval(clock);
      clearInterval(poll);
    };
  }, [code]);

  useEffect(() => {
    if (code && now >= new Date(code.expiresAt).getTime()) {
      setCode(null);
      setCodeNote('expired');
      createCodeRef.current?.focus();
    }
  }, [now, code]);

  useEffect(() => {
    if (confirmDisc) cancelDiscRef.current?.focus();
  }, [confirmDisc]);

  useEffect(() => {
    if (confirmChat) {
      cancelChatRef.current?.focus();
    } else if (refocusChatId.current) {
      chatDelRefs.current[refocusChatId.current]?.focus();
      refocusChatId.current = null;
    }
  }, [confirmChat]);

  useEffect(() => {
    if (!saveFocus) return;
    if (saveFocus.target === 'token') {
      tokenRef.current?.focus();
    } else {
      const testBtn = testBtnRef.current;
      (testBtn && !testBtn.disabled ? testBtn : createCodeRef.current)?.focus();
    }
  }, [saveFocus]);

  async function onSaveToken(ev) {
    ev.preventDefault();
    if (!tokenInput.trim() || saving) return;
    setSaving(true);
    setSaveErr('');
    setSaveOk('');
    try {
      const next = await saveTelegramToken(token, tokenInput.trim());
      setState(next);
      setTokenInput('');
      setSaveOk(t('tg.saved', { name: next.botUsername ? `@${next.botUsername}` : '' }).trim());
      onChanged?.();
      setSaveFocus({ target: 'test' });
    } catch (e) {
      setSaveErr(mapTelegramError(e.message, t));
      setSaveFocus({ target: 'token' });
    } finally {
      setSaving(false);
    }
  }

  async function onDisconnect() {
    setDiscBusy(true);
    setActionErr('');
    try {
      const next = await disconnectTelegram(token);
      setState(next);
      setConfirmDisc(false);
      setCode(null);
      setCodeNote('');
      setSaveOk('');
      setTestMsg(null);
      onChanged?.();
      setTimeout(() => tokenRef.current?.focus(), 0);
    } catch (e) {
      setActionErr(mapTelegramError(e.message, t));
    } finally {
      setDiscBusy(false);
    }
  }

  async function onCreateCode() {
    setCodeBusy(true);
    setActionErr('');
    setCodeNote('');
    setCopied(false);
    try {
      const out = await createTelegramPairCode(token);
      knownChats.current = state?.allowedChats.map((c) => c.id) ?? [];
      setNow(Date.now());
      setCode(out);
    } catch (e) {
      setActionErr(mapTelegramError(e.message, t));
    } finally {
      setCodeBusy(false);
    }
  }

  async function onCancelCode() {
    setCode(null);
    setCodeNote('');
    try {
      await cancelTelegramPairCode(token);
    } catch {
      // the code expires on its own within 5 minutes
    }
    createCodeRef.current?.focus();
  }

  async function onCopy() {
    try {
      await navigator.clipboard.writeText(`/pair ${code.code}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setActionErr(t('tg.loadFail'));
    }
  }

  async function onTest() {
    setTestBusy(true);
    setTestMsg(null);
    try {
      const out = await testTelegram(token);
      if (out.sent > 0) setTestMsg({ ok: true, text: t('tg.testOk', { n: out.sent }) });
      else setTestMsg({ ok: false, text: t('tg.testFail') });
    } catch (e) {
      setTestMsg({ ok: false, text: e.message === 'Too many requests' ? t('tg.testWait') : t('tg.testFail') });
    } finally {
      setTestBusy(false);
    }
  }

  async function onRemoveChat(id) {
    setChatBusy(true);
    setActionErr('');
    try {
      const next = await removeTelegramChat(token, id);
      setState(next);
      setConfirmChat(null);
      onChanged?.();
      chatsTitleRef.current?.focus();
    } catch (e) {
      setActionErr(mapTelegramError(e.message, t));
    } finally {
      setChatBusy(false);
    }
  }

  if (!state) {
    return loadErr ? (
      <div className="error-banner" role="alert">{loadErr}</div>
    ) : (
      <div className="empty-state" role="status">{t('tg.loading')}</div>
    );
  }

  const configured = state.configured;
  const botName = state.botUsername ? `@${state.botUsername}` : t('nav.telegram');
  let badgeClass = '';
  let badgeText = t('tg.stConnecting');
  let badgeMark = '●';
  if (!configured) {
    badgeClass = 'badge-warn';
    badgeText = t('tg.stNone');
  } else if (state.lastError === 'invalid_token') {
    badgeClass = 'badge-err';
    badgeText = t('tg.stInvalid');
    badgeMark = '✕';
  } else if (state.lastError === 'network') {
    badgeClass = 'badge-warn';
    badgeText = t('tg.stNetwork');
  } else if (state.lastError === 'unknown') {
    badgeClass = 'badge-warn';
    badgeText = t('tg.stUnknown');
  } else if (state.connected) {
    badgeClass = 'badge-ok';
    badgeText = t('tg.stOk');
  }
  const used = state.chat.usedToday;
  const max = state.chat.maxPerDay;
  const remainingMs = code ? new Date(code.expiresAt).getTime() - now : 0;

  return (
    <div className="tg-stack">
      <section className="card">
        <div className="card-header">
          <h2 className="card-title">
            <Icons.Send size={15} /> {t('tg.connTitle')}
          </h2>
          <span className={`badge ${badgeClass}`.trim()} role="status">
            <span aria-hidden="true">{badgeMark}</span> {badgeText}
          </span>
        </div>
        <div className="card-body">
          {configured ? (
            <div className="tg-status-row">
              <span className="mono">{t('tg.botLabel', { name: state.botUsername ? `@${state.botUsername}` : '—' })}</span>
              <span className="mono">{t('tg.tokenMasked', { mask: state.tokenMask })}</span>
            </div>
          ) : (
            <ol className="tg-steps">
              <li>{t('tg.step1')}</li>
              <li>{t('tg.step2')}</li>
              <li>{t('tg.step3')}</li>
            </ol>
          )}
          {state.lastError === 'invalid_token' && (
            <div className="error-banner" role="alert" style={{ marginBottom: 12 }}>{t('tg.errRejected')}</div>
          )}
          <form onSubmit={onSaveToken} aria-busy={saving}>
            <div className="field">
              <label className="field-label" htmlFor="tg-token">
                {configured ? t('tg.tokenChangeLabel') : t('tg.tokenLabel')}
              </label>
              <div className="tg-token-row">
                <input
                  id="tg-token"
                  ref={tokenRef}
                  className="input mono"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  placeholder={t('tg.tokenPh')}
                  aria-describedby="tg-token-hint"
                  disabled={saving}
                />
                <button type="submit" className="btn btn-primary" disabled={saving || !tokenInput.trim()}>
                  <Icons.Key size={13} /> {saving ? t('tg.saving') : configured ? t('tg.saveAgain') : t('tg.save')}
                </button>
              </div>
              <p className="tg-hint" id="tg-token-hint">{t('tg.tokenHint')}</p>
            </div>
            {saveErr && <div className="error-banner" role="alert">{saveErr}</div>}
            {saveOk && <div className="ok-banner tg-ok" role="status"><Icons.Check size={12} /> {saveOk}</div>}
          </form>

          {configured && (
            <div className="tg-actions">
              <button
                type="button"
                className="btn"
                ref={testBtnRef}
                disabled={testBusy || state.allowedChats.length === 0}
                onClick={onTest}
              >
                <Icons.Send size={12} /> {testBusy ? t('tg.testing') : t('tg.test')}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                ref={discBtnRef}
                disabled={discBusy}
                onClick={() => {
                  setActionErr('');
                  setConfirmDisc(true);
                }}
              >
                {t('tg.disconnect')}
              </button>
            </div>
          )}
          {configured && state.allowedChats.length === 0 && (
            <p className="tg-hint">{t('tg.testNoChat')}</p>
          )}
          {testMsg && (
            <div className={testMsg.ok ? 'ok-banner tg-ok' : 'error-banner'} role={testMsg.ok ? 'status' : 'alert'}>
              {testMsg.text}
            </div>
          )}
          {confirmDisc && (
            <div className="row-confirm-cell" style={{ marginTop: 12, borderRadius: 'var(--radius-sm)' }}>
              <div
                className="row-confirm"
                role="group"
                aria-labelledby="tg-disc-title"
                aria-busy={discBusy}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && !discBusy) {
                    e.stopPropagation();
                    setConfirmDisc(false);
                    discBtnRef.current?.focus();
                  }
                }}
              >
                <Icons.Trash size={14} />
                <div className="row-confirm-text">
                  <strong id="tg-disc-title">{t('tg.disconnectConfirmTitle')}</strong>
                  <span className="row-confirm-hint">{t('tg.disconnectConfirmHint')}</span>
                </div>
                <div className="row-confirm-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    ref={cancelDiscRef}
                    disabled={discBusy}
                    onClick={() => {
                      setConfirmDisc(false);
                      discBtnRef.current?.focus();
                    }}
                  >
                    {t('tg.cancel')}
                  </button>
                  <button type="button" className="btn btn-sm btn-danger-solid" disabled={discBusy} onClick={onDisconnect}>
                    {discBusy ? t('tg.disconnecting') : t('tg.disconnect')}
                  </button>
                </div>
              </div>
            </div>
          )}
          {actionErr && <div className="error-banner" role="alert">{actionErr}</div>}
        </div>
      </section>

      {configured && (
        <div className="tg-grid">
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">{t('tg.pairTitle')}</h2>
            </div>
            <div className="card-body">
              <p className="tg-hint" style={{ marginTop: 0 }}>{t('tg.pairDesc')}</p>
              <div className="tg-actions" style={{ marginTop: 10 }}>
                <button type="button" className="btn btn-primary" ref={createCodeRef} disabled={codeBusy} onClick={onCreateCode}>
                  {code ? t('tg.pairRecreate') : t('tg.pairCreate')}
                </button>
              </div>
              {code && (
                <div>
                  <div className="tg-code mono" aria-label={t('tg.pairCodeAria', { digits: code.code.split('').join(' ') })}>
                    {code.code}
                  </div>
                  <div className="tabular" role="timer">{t('tg.pairRemaining', { time: fmtCountdown(remainingMs) })}</div>
                  <p className="tg-hint">
                    {t('tg.pairInstruction', { cmd: `/pair ${code.code}`, bot: botName })}
                  </p>
                  <div className="tg-actions" style={{ marginTop: 10 }}>
                    <button type="button" className="btn btn-sm tg-code-copy" onClick={onCopy}>
                      {copied ? t('tg.pairCopied') : t('tg.pairCopy')}
                    </button>
                    <button type="button" className="btn btn-sm btn-ghost" onClick={onCancelCode}>
                      {t('tg.pairCancel')}
                    </button>
                  </div>
                  <span className="sr-only" role="status">{copied ? t('tg.pairCopied') : ''}</span>
                </div>
              )}
              {codeNote === 'expired' && <div className="error-banner" role="status">{t('tg.pairExpired')}</div>}
              {codeNote === 'done' && (
                <div className="ok-banner tg-ok" role="status"><Icons.Check size={12} /> {t('tg.pairDone', { id: pairedId })}</div>
              )}
            </div>
          </section>

          <section className="card">
            <div className="card-header">
              <h2 className="card-title" ref={chatsTitleRef} tabIndex={-1}>{t('tg.chatsTitle')}</h2>
              <span className="badge tabular">{state.allowedChats.length}</span>
            </div>
            {state.allowedChats.length === 0 ? (
              <div className="empty-state" style={{ padding: 24 }}>{t('tg.chatsEmpty')}</div>
            ) : (
              <ul className="tg-chat-list">
                {state.allowedChats.map((c) =>
                  confirmChat === c.id ? (
                    <li key={c.id} className="tg-chat-confirm">
                      <div
                        className="row-confirm"
                        role="group"
                        aria-labelledby={`tg-chat-confirm-${c.id}`}
                        aria-busy={chatBusy}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape' && !chatBusy) {
                            e.stopPropagation();
                            refocusChatId.current = c.id;
                            setConfirmChat(null);
                          }
                        }}
                      >
                        <Icons.Trash size={14} />
                        <div className="row-confirm-text">
                          <strong id={`tg-chat-confirm-${c.id}`}>{t('tg.chatRemoveTitle', { id: c.id })}</strong>
                          <span className="row-confirm-hint">{t('tg.chatRemoveHint')}</span>
                        </div>
                        <div className="row-confirm-actions">
                          <button
                            type="button"
                            className="btn btn-sm"
                            ref={cancelChatRef}
                            disabled={chatBusy}
                            onClick={() => {
                              refocusChatId.current = c.id;
                              setConfirmChat(null);
                            }}
                          >
                            {t('tg.cancel')}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger-solid"
                            disabled={chatBusy}
                            onClick={() => onRemoveChat(c.id)}
                          >
                            {chatBusy ? t('tg.chatRemoving') : t('tg.chatRemoveBtn')}
                          </button>
                        </div>
                      </div>
                    </li>
                  ) : (
                    <li key={c.id}>
                      <span className="mono">{c.id}</span>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        aria-label={t('tg.chatRemoveAria', { id: c.id })}
                        ref={(el) => {
                          if (el) chatDelRefs.current[c.id] = el;
                          else delete chatDelRefs.current[c.id];
                        }}
                        onClick={() => {
                          setActionErr('');
                          setConfirmChat(c.id);
                        }}
                      >
                        <Icons.Trash size={12} /> {t('tg.chatRemove')}
                      </button>
                    </li>
                  ),
                )}
              </ul>
            )}
          </section>
        </div>
      )}

      {configured && (
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">{t('tg.aiTitle')}</h2>
          </div>
          <div className="card-body">
            <dl className="tg-dl">
              <dt>{t('tg.aiUsed')}</dt>
              <dd className="tabular">
                {max > 0 ? t('tg.aiUsedVal', { used, max }) : t('tg.aiUnlimited', { used })}
              </dd>
              <dt>{t('tg.aiTurns')}</dt>
              <dd className="tabular">{state.chat.historyTurns}</dd>
            </dl>
            <p className="tg-hint" style={{ marginTop: 0 }}>{t('tg.aiHelp')}</p>
            <div className="tg-warn" role="note">{t('tg.aiAgyWarn')}</div>
          </div>
        </section>
      )}
    </div>
  );
}

function SchedulesView({ token, workspaces, modelCatalog, onTaskTriggered, onOpenAddWs }) {
  const { t, locale } = useI18n();
  const [schedules, setSchedules] = useState([]);
  const [name, setName] = useState('');
  const [workspace, setWorkspace] = useState(workspaces[0]?.name ?? '');
  const [cronExpr, setCronExpr] = useState('@daily');
  const [preset, setPreset] = useState('hybrid');
  const [thinkingLevel, setThinkingLevel] = useState('');
  const [modelOverride, setModelOverride] = useState({});
  const [autopilotMode, setAutopilotMode] = useState('');
  const [gitBranch, setGitBranch] = useState(true);
  const [task, setTask] = useState('');
  const [err, setErr] = useState('');
  const [editingId, setEditingId] = useState(null);
  const [saving, setSaving] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [rowError, setRowError] = useState(null);
  const nameRef = useRef(null);
  const formRef = useRef(null);
  const deleteBtnRefs = useRef({});
  const editBtnRefs = useRef({});
  const [focusEditId, setFocusEditId] = useState(null);
  const cancelDeleteRef = useRef(null);
  const listTitleRef = useRef(null);

  useEffect(() => {
    if (confirmDeleteId) cancelDeleteRef.current?.focus();
  }, [confirmDeleteId]);

  useEffect(() => {
    if (!focusEditId || editingId) return;
    (editBtnRefs.current[focusEditId] ?? listTitleRef.current)?.focus();
    setFocusEditId(null);
  }, [focusEditId, editingId, schedules]);

  function cancelDelete(id) {
    setConfirmDeleteId(null);
    deleteBtnRefs.current[id]?.focus();
  }

  async function runRowAction(s, kind, action) {
    setBusyId(s.id);
    setRowError(null);
    try {
      await action();
      return true;
    } catch (e) {
      setRowError({ id: s.id, kind, message: e.message });
      return false;
    } finally {
      setBusyId(null);
    }
  }

  async function confirmDelete(s) {
    const ok = await runRowAction(s, 'delete', async () => {
      await deleteSchedule(token, s.id);
      if (s.id === editingId) resetForm();
      await reload();
    });
    setConfirmDeleteId(null);
    if (ok) listTitleRef.current?.focus();
    else deleteBtnRefs.current[s.id]?.focus();
  }

  async function reload() {
    try {
      const res = await fetchSchedules(token);
      setSchedules(res.schedules ?? []);
    } catch (e) {
      setErr(e.message);
    }
  }

  useEffect(() => {
    void reload();
  }, [token]);

  useEffect(() => {
    if (!workspace && workspaces.length > 0) setWorkspace(workspaces[0].name);
  }, [workspaces]);

  function resetForm() {
    setEditingId(null);
    setName('');
    setTask('');
    setCronExpr('@daily');
    setPreset('hybrid');
    setThinkingLevel('');
    setModelOverride({});
    setAutopilotMode('');
    setGitBranch(true);
    setWorkspace(workspaces[0]?.name ?? '');
    setErr('');
  }

  function startEdit(s) {
    setEditingId(s.id);
    setName(s.name);
    setWorkspace(s.workspace);
    setCronExpr(s.cronExpr);
    setPreset(s.preset || 'hybrid');
    setThinkingLevel(s.runtimeConfig?.thinkingLevel || '');
    setModelOverride(s.runtimeConfig?.modelOverride ?? {});
    setAutopilotMode(s.autopilotMode || '');
    setGitBranch(Boolean(s.gitBranch));
    setTask(s.task);
    setErr('');
    setConfirmDeleteId(null);
    setRowError(null);
    formRef.current?.scrollIntoView({ block: 'nearest' });
    nameRef.current?.focus();
  }

  async function onSubmit(ev) {
    ev.preventDefault();
    setErr('');
    setSaving(true);
    try {
      const existing = editingId ? schedules.find((x) => x.id === editingId) : null;
      const cleanedOverride = buildModelOverride(preset, thinkingLevel, modelOverride);
      let runtimeConfig;
      if (thinkingLevel) {
        runtimeConfig = { ...(existing?.runtimeConfig ?? {}), thinkingLevel, modelOverride: cleanedOverride ?? undefined };
      } else {
        const { thinkingLevel: _t, modelOverride: _m, ...rest } = existing?.runtimeConfig ?? {};
        runtimeConfig = Object.keys(rest).length ? rest : null;
      }
      const body = {
        name,
        workspace,
        cronExpr,
        preset,
        runtimeConfig,
        gitBranch,
        task,
      };
      if (autopilotMode) body.autopilotMode = autopilotMode;
      else if (editingId) body.autopilotMode = 'trusted';
      if (editingId) {
        const editedId = editingId;
        await updateSchedule(token, editingId, body);
        resetForm();
        setFocusEditId(editedId);
      } else {
        await createSchedule(token, body);
        setName('');
        setTask('');
      }
      await reload();
    } catch (e) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  }

  const cronPresets = [
    { label: t('sched.cronEvery30m'), val: '@every 30m' },
    { label: t('sched.cronHourly'), val: '@hourly' },
    { label: t('sched.cronDaily9am'), val: '@daily' },
    { label: t('sched.cronDaily10pm'), val: '0 22 * * *' },
  ];

  const editingSchedule = editingId ? schedules.find((x) => x.id === editingId) : null;
  const workspaceOptions = workspaces.some((w) => w.name === workspace) || !workspace
    ? workspaces.map((w) => w.name)
    : [workspace, ...workspaces.map((w) => w.name)];

  return (
    <div className="dispatch-grid sched-grid">
<form className="card" onSubmit={onSubmit} ref={formRef}>
        <div className="card-header">
          <h2 className="card-title">
            <Icons.Clock size={15} /> {editingId ? t('sched.editTitle') : t('sched.createTitle')}
          </h2>
        </div>
        <div className="card-body">
          {editingId && (
            <div
              role="status"
              style={{
                padding: '8px 12px',
                marginBottom: 13,
                background: 'var(--accent-soft)',
                border: '1px solid var(--accent-border)',
                color: 'var(--text-primary)',
                borderRadius: 'var(--radius-sm)',
                fontSize: 12,
              }}
            >
              {t('sched.editingPrefix')} <strong>{editingSchedule?.name ?? name}</strong>
            </div>
          )}
          <div className="field">
            <label className="field-label" htmlFor="sch-name">{t('sched.nameLabel')}</label>
            <input
              id="sch-name"
              ref={nameRef}
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('sched.namePlaceholder')}
              required
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="sch-workspace">{t('runs.colWorkspace')}</label>
            <div style={{ display: 'flex', gap: 6 }}>
              <select id="sch-workspace" className="select" value={workspace} onChange={(e) => setWorkspace(e.target.value)} required>
                {workspaceOptions.map((n) => (
                  <option key={n} value={n}>{n}</option>
                ))}
              </select>
              <button type="button" className="btn btn-sm" onClick={onOpenAddWs}>
                <Icons.FolderPlus size={14} />
              </button>
            </div>
          </div>

          <div className="field-row-2">
            <div className="field">
              <label className="field-label" htmlFor="sch-preset">{t('sched.engineStrategyLabel')}</label>
              <select id="sch-preset" className="select" value={preset} onChange={(e) => setPreset(e.target.value)}>
                <option value="hybrid">{t('models.presetHybrid')}</option>
                <option value="agy">{t('sched.presetAgy')}</option>
                <option value="claude">{t('sched.presetClaudeFirst')}</option>
                <option value="custom">{t('sched.presetSystemConfig')}</option>
              </select>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="sch-thinking">{t('models.colThinkingEffort')}</label>
              <select
                id="sch-thinking"
                className="select"
                value={thinkingLevel}
                onChange={(e) => {
                  setThinkingLevel(e.target.value);
                  if (!e.target.value) setModelOverride({});
                }}
              >
                <option value="">{t('sched.systemDefault')}</option>
                {EFFORT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{t(o.labelKey)}</option>
                ))}
              </select>
            </div>
          </div>

          <ModelOverrideFields
            idPrefix="sch"
            preset={preset}
            thinkingLevel={thinkingLevel}
            modelOverride={modelOverride}
            onChange={setModelOverride}
            modelCatalog={modelCatalog}
            disabled={saving}
          />

          <div className="field">
            <label className="field-label" htmlFor="sch-autopilot">{t('sched.autopilotLevelLabel')}</label>
            <select
              id="sch-autopilot"
              className="select"
              value={autopilotMode}
              onChange={(e) => setAutopilotMode(e.target.value)}
            >
              <option value="">{t('sched.systemDefault')}</option>
              {AUTOPILOT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{t(o.labelKey)}</option>
              ))}
            </select>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="sch-cron">{t('sched.cronLabel')}</label>
            <input
              id="sch-cron"
              className="input mono"
              value={cronExpr}
              onChange={(e) => setCronExpr(e.target.value)}
              required
            />
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
              {cronPresets.map((p) => (
                <button
                  key={p.val}
                  type="button"
                  className="btn btn-sm btn-ghost"
                  style={{ border: '1px solid var(--border-subtle)' }}
                  onClick={() => setCronExpr(p.val)}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div className="toggle-group">
            <label className="check-pill">
              <input type="checkbox" checked={gitBranch} onChange={(e) => setGitBranch(e.target.checked)} />
              {t('sched.isolatedGitBranch')} (<code>ai/...</code>)
            </label>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="sch-task">{t('sched.taskLabel')}</label>
            <textarea
              id="sch-task"
              className="textarea"
              rows={4}
              value={task}
              onChange={(e) => setTask(e.target.value)}
              placeholder={t('sched.taskPlaceholder')}
              required
            />
          </div>

          {editingId ? (
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="submit" className="btn btn-primary" style={{ flex: 1 }} disabled={saving}>
                {saving ? t('models.saving') : t('sched.saveChanges')}
              </button>
              <button
                type="button"
                className="btn"
                disabled={saving}
                onClick={() => {
                  const cancelledId = editingId;
                  resetForm();
                  setFocusEditId(cancelledId);
                }}
              >
                {t('sched.cancel')}
              </button>
            </div>
          ) : (
            <button type="submit" className="btn btn-primary" style={{ width: '100%' }} disabled={saving}>
              <Icons.Plus size={15} /> {saving ? t('models.saving') : t('sched.saveScheduleBtn')}
            </button>
          )}
          {err && <div className="error-banner" role="alert">{err}</div>}
        </div>
      </form>

      <section className="card">
        <div className="card-header">
          <h2 className="card-title" ref={listTitleRef} tabIndex={-1}>{t('sched.activeListTitle', { count: schedules.length })}</h2>
        </div>
        {schedules.length === 0 ? (
          <div className="empty-state">{t('sched.empty')}</div>
        ) : (
          <div className="table-scroll">
          <table className="data-table tabular" style={{ minWidth: 760 }}>
            <thead>
              <tr>
                <th style={{ whiteSpace: 'nowrap' }}>{t('sched.colName')}</th>
                <th style={{ whiteSpace: 'nowrap' }}>{t('runs.colWorkspace')}</th>
                <th style={{ whiteSpace: 'nowrap' }}>{t('sched.colInterval')}</th>
                <th style={{ whiteSpace: 'nowrap' }}>{t('sched.colPresetThinkingModel')}</th>
                <th style={{ whiteSpace: 'nowrap' }}>{t('sched.colNextRun')}</th>
                <th style={{ whiteSpace: 'nowrap' }}>{t('runs.colStatus')}</th>
                <th style={{ whiteSpace: 'nowrap' }}>{t('runs.colActions')}</th>
              </tr>
            </thead>
            <tbody>
              {schedules.map((s) => (
                <Fragment key={s.id}>
                <tr
                  className={s.id === confirmDeleteId ? 'row-deleting' : undefined}
                  aria-current={s.id === editingId ? 'true' : undefined}
                  style={s.id === editingId ? { background: 'var(--accent-soft)', boxShadow: 'inset 3px 0 0 var(--accent)' } : undefined}
                >
                  <td>
                    <div style={{ fontWeight: 600 }}>{s.name}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)', maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {s.task}
                    </div>
                  </td>
                  <td><code style={{ overflowWrap: 'anywhere' }}>{s.workspace}</code></td>
                  <td><code>{s.cronExpr}</code></td>
                  <td>
                    <div style={{ fontSize: 12.5 }}>
                      {s.preset || t('sched.defaultLower')} · {s.runtimeConfig?.thinkingLevel || t('sched.defaultCap')}
                    </div>
                    {s.runtimeConfig?.modelOverride && (
                      <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)', maxWidth: 200, overflowWrap: 'anywhere' }}>
                        {s.runtimeConfig.modelOverride.claude && <div>Claude: {s.runtimeConfig.modelOverride.claude}</div>}
                        {s.runtimeConfig.modelOverride.agy && <div>AGY: {s.runtimeConfig.modelOverride.agy}</div>}
                      </div>
                    )}
                  </td>
                  <td style={{ fontSize: 12 }}>{s.enabled ? fmtDateTime(s.nextRunAt, locale) : '—'}</td>
                  <td>
                    <StatusBadge status={s.enabled ? 'approved' : 'queued'} />
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        title={t('sched.runNowTitle')}
                        disabled={busyId === s.id}
                        onClick={async () => {
                          setConfirmDeleteId(null);
                          const ok = await runRowAction(s, 'run', () => runScheduleNow(token, s.id));
                          if (ok) onTaskTriggered();
                        }}
                      >
                        <Icons.Play size={12} /> {t('sched.runNow')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        aria-label={t('sched.editAria', { name: s.name })}
                        ref={(el) => {
                          if (el) editBtnRefs.current[s.id] = el;
                          else delete editBtnRefs.current[s.id];
                        }}
                        disabled={s.id === editingId || busyId === s.id}
                        onClick={() => startEdit(s)}
                      >
                        {s.id === editingId ? t('sched.editing') : t('models.editBtn')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        aria-label={s.enabled ? t('sched.pauseAria', { name: s.name }) : t('sched.enableAria', { name: s.name })}
                        disabled={busyId === s.id}
                        onClick={async () => {
                          setConfirmDeleteId(null);
                          await runRowAction(s, s.enabled ? 'pause' : 'enable', async () => {
                            await updateSchedule(token, s.id, { enabled: !s.enabled });
                            await reload();
                          });
                        }}
                      >
                        {s.enabled ? <Icons.Pause size={12} /> : <Icons.Play size={12} />}
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        aria-label={t('sched.deleteAria', { name: s.name })}
                        ref={(el) => {
                          if (el) deleteBtnRefs.current[s.id] = el;
                          else delete deleteBtnRefs.current[s.id];
                        }}
                        disabled={busyId === s.id}
                        onClick={() => {
                          setRowError(null);
                          setConfirmDeleteId(s.id);
                        }}
                      >
                        <Icons.Trash size={12} />
                      </button>
                    </div>
                  </td>
                </tr>
                {confirmDeleteId === s.id && (
                  <tr>
                    <td colSpan={7} className="row-confirm-cell">
                      <div
                        className="row-confirm"
                        role="group"
                        aria-labelledby={`sched-confirm-${s.id}`}
                        aria-busy={busyId === s.id}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape' && busyId !== s.id) {
                            e.stopPropagation();
                            cancelDelete(s.id);
                          }
                        }}
                      >
                        <Icons.Trash size={14} />
                        <div className="row-confirm-text">
                          <strong id={`sched-confirm-${s.id}`}>{t('sched.deleteConfirmTitle', { name: s.name })}</strong>
                          <span className="row-confirm-hint">{t('sched.deleteConfirmHint')}</span>
                        </div>
                        <div className="row-confirm-actions">
                          <button
                            type="button"
                            className="btn btn-sm"
                            ref={cancelDeleteRef}
                            disabled={busyId === s.id}
                            onClick={() => cancelDelete(s.id)}
                          >
                            {t('sched.cancelDelete')}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger-solid"
                            disabled={busyId === s.id}
                            onClick={() => void confirmDelete(s)}
                          >
                            {busyId === s.id ? t('sched.deleting') : t('sched.deleteConfirmBtn')}
                          </button>
                        </div>
                      </div>
                    </td>
                  </tr>
                )}
                {rowError?.id === s.id && (
                  <tr>
                    <td colSpan={7} className="row-notice-cell">
                      <div className="row-notice" role="alert">
                        <span aria-hidden="true">⚠</span>
                        <span className="row-notice-text">
                          {t(`sched.err_${rowError.kind}`)}: <span className="mono">{rowError.message}</span>
                        </span>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          aria-label={t('sched.errCloseAria')}
                          onClick={() => setRowError(null)}
                        >
                          {t('sched.errClose')}
                        </button>
                      </div>
                    </td>
                  </tr>
                )}
                </Fragment>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </section>
    </div>
  );
}

/* ============================================================================
   View 5: System Telemetry & Workspaces Overview
   ============================================================================ */

const PROVIDER_CARDS = [
  { key: 'claude', label: 'Claude CLI' },
  { key: 'agy', label: 'Antigravity (AGY)' },
  { key: 'gemini', label: 'Gemini API' },
];

function fmtHM(ts, locale = 'vi-VN') {
  if (!ts) return '';
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

function providerCardView(key, providerInfo, t, locale) {
  const h = providerInfo?.health;
  const checked = fmtHM(h?.checkedAt, locale);
  const retryAt = fmtHM(h?.downUntil, locale);
  const detail = String(h?.detail ?? '').slice(0, 120);
  const keyResult = h?.keyCheck?.result;
  if (keyResult === 'wrong_type') {
    return {
      badge: 'badge-failed',
      text: t('sys.keyWrongType'),
      foot: t('sys.keyWrongTypeFoot'),
      busy: false,
    };
  }
  if (keyResult === 'auth_failed') {
    return {
      badge: 'badge-failed',
      text: t('sys.keyRejected'),
      foot: t('sys.keyRejectedFoot'),
      busy: false,
    };
  }
  if (h?.status === 'down') {
    return {
      badge: 'badge-failed',
      text: t('sys.tempDown'),
      foot: retryAt
        ? t('sys.downFootRetry', { reason: detail || t('sys.unknownError'), time: retryAt })
        : t('sys.downFoot', { reason: detail || t('sys.unknownError') }),
      busy: false,
    };
  }
  if (h?.status === 'ok') {
    return { badge: 'badge-done', text: t('sys.active'), foot: checked ? t('sys.checkedAt', { time: checked }) : t('sys.checked'), busy: false };
  }
  if (key === 'gemini' && providerInfo && !providerInfo.available) {
    return { badge: '', text: t('sys.notConfigured'), foot: t('sys.addGeminiKey'), busy: false };
  }
  if (h?.status === 'unavailable' || (providerInfo && providerInfo.available === false)) {
    return { badge: 'badge-waiting_approval', text: t('sys.unavailableBadge'), foot: detail || t('sys.cmdNotFound'), busy: false };
  }
  return { badge: '', text: t('sys.checkingBadge'), foot: detail, busy: true };
}

function ProviderHealthSection({ status, onCheckKey }) {
  const { t, locale } = useI18n();
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState('');

  async function handleCheckKey() {
    setChecking(true);
    setCheckError('');
    try {
      await onCheckKey();
    } catch {
      setCheckError(t('sys.checkKeyFail'));
    } finally {
      setChecking(false);
    }
  }

  return (
    <section aria-labelledby="provider-health-title">
      <h2 id="provider-health-title" style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '0 0 8px' }}>
        {t('sys.providerStatus')}
      </h2>
      {status?.hybridHealth?.degraded && (
        <div style={{ marginBottom: 8 }} role="alert">
          <span className="badge badge-waiting_approval">
            {t('sys.hybridDegraded', { fell: status.hybridHealth.fell, expected: status.hybridHealth.expected, ratio: status.hybridHealth.ratioPct })}
          </span>
          <span className="kpi-foot" style={{ marginLeft: 8 }}>
            {t('sys.hybridThreshold', { threshold: status.hybridHealth.thresholdPct, runs: status.hybridHealth.runs })}
          </span>
        </div>
      )}
      <div className="kpi-grid tabular" role="status" style={{ marginBottom: 0 }}>
        {PROVIDER_CARDS.map(({ key, label }) => {
          const view = providerCardView(key, status?.providers?.[key], t, locale);
          return (
            <div className="kpi-card" key={key} aria-busy={view.busy}>
              <div className="kpi-label">{label}</div>
              <div className="kpi-value">
                <span className={`badge ${view.badge}`.trim()}>{view.text}</span>
              </div>
              <div className="kpi-foot">{view.foot}</div>
              {key === 'gemini' && (
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ marginTop: 8 }}
                  onClick={handleCheckKey}
                  disabled={checking}
                  aria-busy={checking}
                >
                  {checking ? t('sys.checking') : t('sys.checkKey')}
                </button>
              )}
            </div>
          );
        })}
      </div>
      {checkError && (
        <div className="kpi-foot" role="alert" style={{ marginTop: 8 }}>
          {checkError}
        </div>
      )}
    </section>
  );
}

function SystemTelemetryView({ status, quota, workspaces, onRefreshQuota, onCheckKey, onOpenAddWs, onRemoveWs, onOpenWsDetails }) {
  const { t, locale } = useI18n();
  const c = quota?.claude;
  const agyQuota = quota?.agy;
  const pct = c?.pct5h ?? 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="kpi-grid tabular" style={{ marginBottom: 0 }}>
        <div className="kpi-card">
          <div className="kpi-label">Claude 5h (Local Log)</div>
          <div className="kpi-value">{c?.active5h ? `${pct}%` : '0%'}</div>
          <div className="kpi-foot">
            {c?.active5h
              ? `${fmtTokens(c.used5hTokens)} / ${fmtTokens(c.warn5hTokens)} tokens`
              : t('sys.readFromJsonl')}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">{t('sys.claude7d')}</div>
          <div className="kpi-value">{fmtTokens(c?.weekTokens ?? 0)}</div>
          <div className="kpi-foot">{t('sys.burnRate', { n: fmtTokens(c?.burnPerMin ?? 0) })}</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Antigravity CLI (AGY)</div>
          <div className="kpi-value" style={{ color: status?.providers.agy.available ? 'var(--ok)' : 'var(--text-muted)' }}>
            {status?.providers.agy.available ? 'Online' : 'Offline'}
          </div>
          <div className="kpi-foot">
            {t('sys.quotaSource')} <code>agy usage --json</code>
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Telegram Remote Bot</div>
          <div className="kpi-value" style={{ color: status?.telegram.connected ? 'var(--ok)' : 'var(--text-secondary)' }}>
            {status?.telegram.connected ? t('sys.tgConnected') : status?.telegram.enabled ? t('sys.tgConnecting') : t('sys.tgOff')}
          </div>
          <div className="kpi-foot">
            {status?.telegram.botUsername ? `@${status.telegram.botUsername}` : t('sys.tgConfigure')}
          </div>
        </div>
      </div>

      <ProviderHealthSection status={status} onCheckKey={onCheckKey} />

      {/* Detailed Live Quota Panel: AGY CLI Buckets + Claude Local JSONL */}
      <section className="card tabular">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <Icons.Activity size={15} /> {t('sys.quotaDetailTitle')}
            </h2>
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
              {t('sys.quotaDetailSub1')} <code>agy usage --json</code> · {t('sys.quotaDetailSub2')} <code>~/.claude/projects/**/*.jsonl</code> {t('sys.quotaDetailSub3')}
            </div>
          </div>
          <button type="button" className="btn btn-sm" onClick={onRefreshQuota}>
            <Icons.Refresh size={13} /> {t('sys.refreshQuotaNow')}
          </button>
        </div>

        <div className="card-body">
          <div className="dispatch-grid">
            {/* Left: Antigravity Live Quota Groups */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ fontWeight: 700, fontSize: 13 }}>
                {t('sys.agyGroupsTitle')}
              </div>
              {!agyQuota?.available ? (
                <div style={{ color: 'var(--text-muted)', fontSize: 12.5 }}>
                  {t('sys.agyNoData')} <code>agy usage --json</code> ({agyQuota?.reason || t('sys.loading')}).
                </div>
              ) : !agyQuota.groups?.length ? (
                <div style={{ color: 'var(--text-muted)', fontSize: 12.5 }}>
                  {t('sys.agyNoGroups')}
                </div>
              ) : (
                agyQuota.groups.map((g) => (
                  <div
                    key={g.name}
                    style={{
                      padding: 12,
                      background: 'var(--bg-elevated)',
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 8,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 650 }}>{g.name}</div>
                      {g.description && (
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{g.description}</div>
                      )}
                    </div>

                    {(g.buckets ?? []).map((b) => {
                      const rem = b.remainingPct ?? 0;
                      const barClass = rem <= 10 ? 'danger' : rem <= 35 ? 'warn' : '';
                      return (
                        <div key={b.id}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 }}>
                            <span>{b.name}</span>
                            <strong style={{ color: rem === 0 ? 'var(--danger)' : 'var(--text-primary)' }}>
                              {b.resetAt ? t('sys.remainingReset', { rem, time: fmtDateTime(b.resetAt, locale) }) : t('sys.remaining', { rem })}
                            </strong>
                          </div>
                          <div className="quota-bar-track">
                            <div className={`quota-bar-fill ${barClass}`} style={{ width: `${Math.max(0, Math.min(100, rem))}%` }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))
              )}
            </div>

            {/* Right: Claude Code Local JSONL Telemetry */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ fontWeight: 700, fontSize: 13 }}>
                {t('sys.claudeWindowsTitle')}
              </div>
              <div
                style={{
                  padding: 12,
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 8,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 }}>
                    <span>{t('sys.window5h')}</span>
                    <strong>
                      {c?.active5h ? t('sys.pctUsed', { pct }) : t('sys.noSession')}
                    </strong>
                  </div>
                  <div className="quota-bar-track">
                    <div
                      className={`quota-bar-fill ${pct >= 85 ? 'danger' : pct >= 60 ? 'warn' : ''}`}
                      style={{ width: `${Math.min(100, pct)}%` }}
                    />
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 6 }}>
                    {c?.active5h
                      ? t('sys.burnedWindow', { used: fmtTokens(c.used5hTokens), warn: fmtTokens(c.warn5hTokens), time: fmtDateTime(c.windowEndAt, locale) })
                      : t('sys.noTokens5h')}
                  </div>
                </div>

                <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 8, fontSize: 12 }}>
                  <div>• {t('sys.total7d')} <strong>{fmtTokens(c?.weekTokens ?? 0)} tokens</strong></div>
                  <div>• {t('sys.burn10m')} <strong>{t('sys.tokensPerMin', { n: fmtTokens(c?.burnPerMin ?? 0) })}</strong></div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 4 }}>
                    {t('sys.note1')} <code>/usage</code> {t('sys.note2')} <code>.jsonl</code> {t('sys.note3')} <code>CLAUDE_5H_WARN_TOKENS</code> {t('sys.note4')} <code>.env</code>).
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <div className="dispatch-grid">
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">{t('sys.configTitle')}</h2>
            <button type="button" className="btn btn-sm" onClick={onRefreshQuota}>
              <Icons.Refresh size={13} /> {t('sys.refresh')}
            </button>
          </div>
          <div className="card-body">
            <table className="data-table">
              <tbody>
                <tr>
                  <td style={{ color: 'var(--text-secondary)' }}>{t('sys.workspaceRoot')}</td>
                  <td><code>{status?.workspaceRoot}</code></td>
                </tr>
                <tr>
                  <td style={{ color: 'var(--text-secondary)' }}>Claude Code CLI</td>
                  <td><code>{status?.providers.claude.version || t('sys.unavailable')}</code></td>
                </tr>
                <tr>
                  <td style={{ color: 'var(--text-secondary)' }}>{t('sys.inboxFile')}</td>
                  <td><code>{status?.inboxFilename}</code></td>
                </tr>
                <tr>
                  <td style={{ color: 'var(--text-secondary)' }}>{t('sys.workerThreads')}</td>
                  <td>
                    <code>
                      {(status?.activeRunIds?.length ?? 0)} / {status?.maxConcurrentRuns ?? 2} active ·{' '}
                      {status?.sleepingCount ?? 0} sleeping
                    </code>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section className="card">
          <div className="card-header">
            <h2 className="card-title">{t('sys.wsManage', { n: workspaces.length })}</h2>
            <button type="button" className="btn btn-primary btn-sm" onClick={onOpenAddWs}>
              <Icons.FolderPlus size={14} /> {t('sys.addWs')}
            </button>
          </div>
          <div className="card-body" style={{ padding: 0 }}>
            {workspaces.length === 0 ? (
              <div className="empty-state">{t('sys.noWs')}</div>
            ) : (
              <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>{t('sys.colName')}</th>
                    <th>{t('sys.colPath')}</th>
                    <th>Git</th>
                    <th>{t('sys.colActions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {workspaces.map((w) => (
                    <tr key={w.name}>
                      <td>
                        <strong>{w.name}</strong>{' '}
                        {w.source === 'custom' && <span className="badge" style={{ fontSize: 9.5 }}>Custom</span>}
                      </td>
                      <td className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                        {w.path}
                      </td>
                      <td>{w.isGit ? <StatusBadge status="approved" /> : <span style={{ color: 'var(--text-muted)' }}>—</span>}</td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          <button type="button" className="btn btn-sm" onClick={() => onOpenWsDetails(w.name)}>
                            <Icons.Cpu size={12} /> {t('sys.memoryPerms')}
                          </button>
                          {w.source === 'custom' && (
                            <button type="button" className="btn btn-danger btn-sm" onClick={() => onRemoveWs(w.name)}>
                              {t('sys.remove')}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

/* ============================================================================
   Main Application Shell
   ============================================================================ */

export default function App() {
  const { t, locale, lang, setLang } = useI18n();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readInitialSidebarCollapsed);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_KEY, sidebarCollapsed ? '1' : '0');
    } catch {}
  }, [sidebarCollapsed]);

  const [token, setToken] = useState(readInitialToken);
  const [theme, setTheme] = useState(readInitialTheme);
  const [connected, setConnected] = useState(false);
  const [authError, setAuthError] = useState('');
  const [view, setView] = useState(readInitialView); // 'dispatch' | 'runs' | 'gates' | 'models' | 'schedules' | 'telegram' | 'system'
  const [tgTick, setTgTick] = useState(0);
  const [wsModalOpen, setWsModalOpen] = useState(false);
  const [wsDetailTarget, setWsDetailTarget] = useState(null);
  const [actionNotice, setActionNotice] = useState('');

  const [status, setStatus] = useState(null);
  const [settingsData, setSettingsData] = useState(null);
  const [modelCatalog, setModelCatalog] = useState(null);
  const [customRoles, setCustomRoles] = useState([]);
  const [quota, setQuota] = useState(null);
  const [workspaces, setWorkspaces] = useState([]);
  const [runs, setRuns] = useState([]);
  const [approvals, setApprovals] = useState([]);

  // Composer state
  const [dispatchMode, setDispatchMode] = useState('task'); // 'task' | 'goal'
  const [workspace, setWorkspace] = useState('');
  const [preset, setPreset] = useState(''); // '' = use system default
  const [autopilotMode, setAutopilotMode] = useState(''); // '' = use system default
  const [thinkingLevel, setThinkingLevel] = useState(''); // '' = use role default
  const [modelOverride, setModelOverride] = useState({});
  const [showAdvancedRoles, setShowAdvancedRoles] = useState(false);
  const [taskRoles, setTaskRoles] = useState(null);
  const [gitBranch, setGitBranch] = useState(true);
  const [gitPush, setGitPush] = useState(false);
  const [task, setTask] = useState('');
  const [formError, setFormError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Selected run state
  const [selectedRunId, setSelectedRunId] = useState(null);
  const [events, setEvents] = useState([]);
  const [visitedStages, setVisitedStages] = useState(new Set());

  const runStreamAbort = useRef(null);
  const taskInputRef = useRef(null);

  useEffect(() => {
    try {
      localStorage.setItem(VIEW_KEY, view);
    } catch {}
  }, [view]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {}
  }, [theme]);

  async function refreshAll(activeToken = token) {
    if (!activeToken) return;
    try {
      const [st, ws, rs, ap, cfg, rolesRes] = await Promise.all([
        fetchStatus(activeToken),
        fetchWorkspaces(activeToken),
        fetchRuns(activeToken, 60),
        fetchApprovals(activeToken),
        fetchSettings(activeToken),
        fetchCustomRoles(activeToken).catch(() => ({ customRoles: [] })),
      ]);
      setStatus(st);
      setWorkspaces(ws.workspaces ?? []);
      setRuns(rs.runs ?? []);
      setApprovals(ap.approvals ?? []);
      setSettingsData(cfg);
      setCustomRoles(rolesRes.customRoles ?? []);
      setConnected(true);
      setAuthError('');
      if (!workspace && ws.workspaces?.length > 0) {
        setWorkspace(ws.workspaces[0].name);
      }
      if (!selectedRunId && rs.runs?.length > 0) {
        setSelectedRunId(rs.runs[0].id);
      }
      fetchQuota(activeToken, false).then(setQuota).catch(() => {});
      fetchModels(activeToken, false).then(setModelCatalog).catch(() => {});
    } catch (err) {
      setConnected(false);
      setAuthError(err.message);
    }
  }

  useEffect(() => {
    if (!token) return;
    void refreshAll(token);

    const ctrl = new AbortController();
    streamGlobalEvents(
      token,
      (msg) => {
        if (msg.type === 'telegram_updated') setTgTick((n) => n + 1);
        if (
          ['run_updated', 'approval_created', 'approval_resolved', 'settings_updated', 'provider_health'].includes(msg.type)
        ) {
          void Promise.all([
            fetchRuns(token, 60),
            fetchApprovals(token),
            fetchStatus(token),
            fetchSettings(token),
            fetchCustomRoles(token).catch(() => ({ customRoles: [] })),
          ])
            .then(([rs, ap, st, cfg, rolesRes]) => {
              setRuns(rs.runs ?? []);
              setApprovals(ap.approvals ?? []);
              setStatus(st);
              setSettingsData(cfg);
              setCustomRoles(rolesRes.customRoles ?? []);
            })
            .catch(() => {});
        }
      },
      ctrl.signal,
    ).catch(() => {});

    return () => ctrl.abort();
  }, [token]);

  useEffect(() => {
    runStreamAbort.current?.abort();
    setEvents([]);
    setVisitedStages(new Set());
    if (!connected || !selectedRunId) return;

    const ctrl = new AbortController();
    runStreamAbort.current = ctrl;
    streamRunEvents(
      token,
      selectedRunId,
      (ev) => {
        setEvents((prev) => (prev.some((x) => x.seq === ev.seq) ? prev : [...prev, ev]));
        if (ev.type === 'stage' && ev.stage) {
          setVisitedStages((prev) => new Set(prev).add(ev.stage));
        }
      },
      ctrl.signal,
    ).catch(() => {});

    return () => ctrl.abort();
  }, [connected, selectedRunId, token]);

  async function onLogin(ev) {
    ev.preventDefault();
    persistToken(token.trim());
    await refreshAll(token.trim());
  }

  function toggleAdvancedRoles() {
    if (!showAdvancedRoles && settingsData?.runtimeConfig?.roles) {
      const baseTemplate =
        preset && settingsData.presets?.[preset]
          ? settingsData.presets[preset].roles
          : settingsData.runtimeConfig.roles;
      setTaskRoles(JSON.parse(JSON.stringify(baseTemplate)));
    }
    setShowAdvancedRoles((v) => !v);
  }

  async function submitTaskNow() {
    if (!task.trim() || !workspace.trim() || submitting) return;
    setFormError('');
    setActionNotice('');
    setSubmitting(true);
    try {
      const runtimeConfig = {};
      if (thinkingLevel) runtimeConfig.thinkingLevel = thinkingLevel;
      const cleanedOverride = showAdvancedRoles ? null : buildModelOverride(preset, thinkingLevel, modelOverride);
      if (cleanedOverride) runtimeConfig.modelOverride = cleanedOverride;
      if (showAdvancedRoles && taskRoles) {
        runtimeConfig.preset = 'custom';
        runtimeConfig.roles = taskRoles;
      }
      const chosenPreset = showAdvancedRoles ? 'custom' : preset || undefined;
      const chosenAutopilot = autopilotMode || undefined;

      if (dispatchMode === 'goal') {
        const out = await enqueueGoal(token, {
          workspace: workspace.trim(),
          goal: task.trim(),
          preset: chosenPreset,
          autopilotMode: chosenAutopilot,
          runtimeConfig: Object.keys(runtimeConfig).length > 0 ? runtimeConfig : null,
          gitBranch: true,
          gitPush,
        });
        setTask('');
        if (out.runs?.length > 0) setSelectedRunId(out.runs[0].id);
        setActionNotice(t('disp.noticeEpic', { summary: out.epicSummary, n: out.runs?.length || 0, branch: out.epicBranch }));
      } else {
        const created = await enqueueRun(token, {
          workspace: workspace.trim(),
          task: task.trim(),
          preset: chosenPreset,
          autopilotMode: chosenAutopilot,
          runtimeConfig: Object.keys(runtimeConfig).length > 0 ? runtimeConfig : null,
          gitBranch,
          gitPush,
        });
        setTask('');
        setSelectedRunId(created.id);
      }
      await refreshAll();
    } catch (err) {
      setFormError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function onDecideGate(id, decision, rememberForWorkspace = false) {
    try {
      await decideApproval(token, id, decision, rememberForWorkspace);
      await refreshAll();
    } catch (err) {
      setFormError(err.message);
    }
  }

  async function handleMergeRun(runId) {
    setFormError('');
    setActionNotice('');
    try {
      const out = await mergeRunBranch(token, runId);
      setActionNotice(t('disp.noticeMerged', { branch: out.branchName, target: out.targetBranch }));
      await refreshAll();
    } catch (err) {
      setFormError(err.message);
    }
  }

  async function handleRollbackRun(runId) {
    setFormError('');
    setActionNotice('');
    try {
      const out = await rollbackRunBranch(token, runId);
      setActionNotice(t('disp.noticeRollback', { branch: out.branchName || '' }));
      await refreshAll();
    } catch (err) {
      setFormError(err.message);
    }
  }

  async function handleCancelRun(runId) {
    await cancelRun(token, runId).catch(() => {});
    await refreshAll();
  }

  async function handleRemoveWs(name) {
    try {
      const res = await removeWorkspace(token, name);
      setWorkspaces(res.workspaces ?? []);
      if (workspace === name) setWorkspace(res.workspaces?.[0]?.name ?? '');
    } catch (err) {
      setFormError(err.message);
    }
  }

  if (!connected) {
    return (
      <div className="auth-screen">
        <form className="auth-card" onSubmit={onLogin}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18 }}>
            <Icons.Logo size={32} />
            <div>
              <div style={{ fontWeight: 700, fontSize: 17, letterSpacing: '-0.02em' }}>AI Control Plane</div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {t('hdr.loginSub')}
              </div>
            </div>
          </div>

          <p style={{ color: 'var(--text-secondary)', fontSize: 13, marginTop: 0, marginBottom: 18 }}>
            {t('hdr.loginHint1')} <code>Start-Orchestrator-Silent.vbs</code> {t('hdr.loginHint2')}{' '}
            <code>UI_TOKEN</code> {t('hdr.loginHint3')}
          </p>

          <div className="field">
            <label className="field-label">{t('hdr.loginTokenLabel')}</label>
            <input
              type="password"
              className="input mono"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="64-char hex token..."
              autoComplete="off"
              required
            />
          </div>

          <button type="submit" className="btn btn-primary" style={{ width: '100%', padding: '10px 14px' }}>
            <Icons.Key size={15} /> {t('hdr.loginButton')}
          </button>

          {authError && <div className="error-banner">{authError}</div>}
        </form>
      </div>
    );
  }

  const activeCount = runs.filter((r) =>
    ['running', 'queued', 'waiting_approval', 'sleeping_quota'].includes(r.status),
  ).length;
  const selectedRun = runs.find((r) => r.id === selectedRunId) ?? null;
  const pct5h = quota?.claude?.pct5h ?? 0;

  const VIEW_META = {
    dispatch: { title: t('hdr.dispatchTitle'), sub: t('hdr.dispatchSub') },
    runs: { title: t('hdr.runsTitle'), sub: t('hdr.runsSub') },
    gates: { title: t('hdr.gatesTitle'), sub: t('hdr.gatesSub') },
    models: { title: t('hdr.modelsTitle'), sub: t('hdr.modelsSub') },
    schedules: { title: t('hdr.schedulesTitle'), sub: t('hdr.schedulesSub') },
    telegram: { title: t('hdr.telegramTitle'), sub: t('hdr.telegramSub') },
    system: { title: t('hdr.systemTitle'), sub: t('hdr.systemSub') },
  };

  const tgNeedsSetup = status ? !status.telegram.enabled || status.telegram.lastError === 'invalid_token' : false;
  const navItems = [
    { id: 'dispatch', Icon: Icons.Layout, label: t('nav.dispatch'), badge: activeCount > 0 ? activeCount : null, badgeClass: 'nav-badge-active' },
    { id: 'runs', Icon: Icons.List, label: t('nav.runs'), badge: runs.length, badgeClass: '' },
    { id: 'gates', Icon: Icons.Shield, label: 'Smart Gate', badge: approvals.length > 0 ? approvals.length : null, badgeClass: 'nav-badge-warn' },
    { id: 'models', Icon: Icons.Sliders, label: t('nav.models'), badge: null, badgeClass: '' },
    { id: 'schedules', Icon: Icons.Clock, label: t('nav.schedules'), badge: null, badgeClass: '' },
    {
      id: 'telegram',
      Icon: Icons.Send,
      label: t('nav.telegram'),
      badge: tgNeedsSetup ? '!' : null,
      badgeClass: 'nav-badge-warn',
      badgeLabel: t('nav.telegramSetup'),
    },
    { id: 'system', Icon: Icons.Activity, label: t('nav.system'), badge: null, badgeClass: '' },
  ];

  return (
    <div className={`shell ${sidebarCollapsed ? 'shell-collapsed' : ''}`}>
      {wsModalOpen && (
        <WorkspaceModal
          token={token}
          workspaceRoot={status?.workspaceRoot}
          onClose={() => setWsModalOpen(false)}
          onAdded={(updatedList, newName) => {
            setWorkspaces(updatedList ?? []);
            if (newName) setWorkspace(newName);
          }}
        />
      )}

      {wsDetailTarget && (
        <WorkspaceAutopilotModal
          token={token}
          workspaceName={wsDetailTarget}
          onClose={() => setWsDetailTarget(null)}
        />
      )}

      {/* Left Navigation Sidebar */}
      <aside id="app-sidebar" className={`sidebar ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
        <div className="brand">
          <Icons.Logo size={28} />
          <div className="brand-text">
            <div className="brand-title">AI Control Plane</div>
            <div className="brand-sub">ORCHESTRATOR v1.2 · AUTOPILOT</div>
          </div>
          <button
            type="button"
            className="sidebar-toggle"
            aria-expanded={!sidebarCollapsed}
            aria-controls="app-sidebar"
            aria-label={sidebarCollapsed ? t('nav.expand') : t('nav.collapse')}
            data-tip={sidebarCollapsed ? t('nav.expand') : t('nav.collapse')}
            onClick={() => setSidebarCollapsed((v) => !v)}
          >
            <Icons.Menu size={16} />
          </button>
        </div>

        <div className="nav-section-label">{t('nav.section')}</div>
        <nav className="nav-list">
          {navItems.map((item) => {
            const hasBadge = item.badge !== null;
            const navLabel = hasBadge ? `${item.label}, ${item.badgeLabel ?? item.badge}` : item.label;
            return (
              <button
                key={item.id}
                type="button"
                className={`nav-btn ${view === item.id ? 'nav-btn-active' : ''}`}
                aria-label={navLabel}
                data-tip={navLabel}
                onClick={() => setView(item.id)}
              >
                <span className="nav-btn-left">
                  <item.Icon size={16} /> <span className="nav-label">{item.label}</span>
                </span>
                {hasBadge && <span className={['nav-badge', item.badgeClass, 'tabular'].filter(Boolean).join(' ')}>{item.badge}</span>}
                {hasBadge && item.badgeClass && <span className={`nav-dot ${item.id === 'gates' ? 'nav-dot-warn' : ''}`.trim()} aria-hidden="true" />}
              </button>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          <div className="daemon-pill">
            <span className="pulse-dot" />
            <div className="daemon-text" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              <div style={{ fontWeight: 600, color: 'var(--text-primary)' }}>Daemon Online</div>
              <div className="mono" style={{ fontSize: 10.5 }}>127.0.0.1 · Live SSE</div>
            </div>
          </div>

          {sidebarCollapsed ? (
            <button
              type="button"
              className="lang-btn"
              lang={lang}
              aria-label={lang === 'vi' ? t('nav.langSwitchToEn') : t('nav.langSwitchToVi')}
              data-tip={lang === 'vi' ? t('nav.langSwitchToEn') : t('nav.langSwitchToVi')}
              onClick={() => setLang(lang === 'vi' ? 'en' : 'vi')}
            >
              {lang.toUpperCase()}
            </button>
          ) : (
            <div className="lang-switch" role="group" aria-label={t('nav.language')}>
              <button type="button" className="lang-btn" lang="vi" aria-pressed={lang === 'vi'} onClick={() => setLang('vi')}>
                VI
              </button>
              <button type="button" className="lang-btn" lang="en" aria-pressed={lang === 'en'} onClick={() => setLang('en')}>
                EN
              </button>
            </div>
          )}

          <div className="footer-actions">
            <button
              type="button"
              className="btn btn-sm footer-icon-btn"
              onClick={() => setTheme((cur) => (cur === 'dark' ? 'light' : 'dark'))}
              aria-label={t('nav.themeTitle')}
              data-tip={t('nav.themeTitle')}
            >
              {theme === 'dark' ? <Icons.Sun size={13} /> : <Icons.Moon size={13} />}
              <span className="footer-icon-text">{theme === 'dark' ? t('nav.themeLight') : t('nav.themeDark')}</span>
            </button>
            <button
              type="button"
              className="btn btn-sm footer-icon-btn"
              onClick={() => {
                persistToken('');
                setToken('');
                setConnected(false);
              }}
              aria-label={t('nav.logoutTitle')}
              data-tip={t('nav.logoutTitle')}
            >
              <Icons.LogOut size={13} /> <span className="footer-icon-text">{t('nav.logout')}</span>
            </button>
          </div>
        </div>
      </aside>

      {/* Main Right Workspace */}
      <div className="workspace-area">
        <header className="top-header">
          <div className="header-title-group">
            <h1 className="header-title">{VIEW_META[view].title}</h1>
            <span className="header-subtitle">{VIEW_META[view].sub}</span>
          </div>

          <div className="header-telemetry tabular">
            {status && (
              <div className="engine-cluster">
                <span className={`dot ${status.providers.claude.available ? 'dot-ok' : 'dot-off'}`} />
                <span>Claude</span>
                <span style={{ color: 'var(--border-strong)' }}>|</span>
                <span className={`dot ${status.providers.agy.available ? 'dot-ok' : 'dot-off'}`} />
                <span>AGY</span>
                <span style={{ color: 'var(--border-strong)' }}>|</span>
                <span className={`dot ${status.providers.gemini.available ? 'dot-ok' : 'dot-off'}`} />
                <span>Gemini</span>
              </div>
            )}

            <div className="mini-quota" title={t('hdr.claude5hTitle')}>
              <span>Claude 5h</span>
              <div className="mini-quota-track">
                <div
                  className={`mini-quota-fill ${pct5h >= 85 ? 'danger' : pct5h >= 60 ? 'warn' : ''}`}
                  style={{ width: `${Math.min(100, pct5h)}%` }}
                />
              </div>
              <strong style={{ color: 'var(--text-primary)' }}>{pct5h}%</strong>
            </div>

            {quota?.agy?.groups?.length > 0 && (
              <div
                className="mini-quota"
                title={t('hdr.agy5hTitle')}
                style={{ cursor: 'pointer' }}
                onClick={() => setView('system')}
              >
                <span>{t('hdr.agy5hLeft')}</span>
                {quota.agy.groups.map((g) => {
                  const b5 = (g.buckets ?? []).find((b) => b.window === '5h') ?? g.buckets?.[0];
                  if (!b5) return null;
                  const shortName = g.name.toLowerCase().includes('gemini') ? 'Gem' : '3P';
                  return (
                    <strong
                      key={g.name}
                      style={{ color: b5.remainingPct === 0 ? 'var(--danger)' : b5.remainingPct <= 25 ? 'var(--warn)' : 'var(--ok)' }}
                    >
                      {shortName}:{b5.remainingPct}%
                    </strong>
                  );
                })}
              </div>
            )}

            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                setView('dispatch');
                setTimeout(() => taskInputRef.current?.focus(), 40);
              }}
            >
              <Icons.Plus size={14} /> {t('hdr.newTask')}
            </button>
          </div>
        </header>

        <div className="content-body">
          <SmartGateStack approvals={approvals} onDecide={onDecideGate} />

          {view === 'dispatch' && (
            <div className="dispatch-grid">
              <div className="left-stack">
                <form
                  className="card"
                  onSubmit={(ev) => {
                    ev.preventDefault();
                    void submitTaskNow();
                  }}
                >
                  <div className="card-header">
                    <h2 className="card-title">
                      <Icons.Send size={14} /> {t('disp.createTitle')}
                    </h2>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Ctrl + Enter</span>
                  </div>

                  <div className="card-body">
                    <div className="mode-switch">
                      <button
                        type="button"
                        className={`btn btn-sm ${dispatchMode === 'task' ? 'btn-primary' : 'btn-ghost'}`}
                        onClick={() => setDispatchMode('task')}
                      >
                        {t('disp.modeTask')}
                      </button>
                      <button
                        type="button"
                        className={`btn btn-sm ${dispatchMode === 'goal' ? 'btn-primary' : 'btn-ghost'}`}
                        onClick={() => setDispatchMode('goal')}
                      >
                        {t('disp.modeGoal')}
                      </button>
                    </div>

                    <div className="field">
                      <label className="field-label">{t('disp.workspace')}</label>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <select
                          className="select"
                          value={workspace}
                          onChange={(e) => setWorkspace(e.target.value)}
                          required
                        >
                          {workspaces.length === 0 && <option value="">{t('disp.addWsOption')}</option>}
                          {workspaces.map((w) => (
                            <option key={w.name} value={w.name}>
                              {w.name} {w.isGit ? '· git' : ''} {w.source === 'custom' ? '· custom' : ''}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="btn btn-sm"
                          title={t('disp.addWsTitle')}
                          onClick={() => setWsModalOpen(true)}
                        >
                          <Icons.FolderPlus size={14} /> {t('disp.add')}
                        </button>
                      </div>
                    </div>

                    <div className="field-row-2">
                      <div className="field">
                        <label className="field-label">{t('disp.presetLabel')}</label>
                        <select className="select" value={preset} onChange={(e) => setPreset(e.target.value)}>
                          <option value="">{t('disp.defaultValue', { value: settingsData?.runtimeConfig?.preset || 'hybrid' })}</option>
                          <option value="hybrid">Hybrid (Claude + AGY)</option>
                          <option value="agy">100% Antigravity (AGY)</option>
                          <option value="claude">100% Claude Code</option>
                        </select>
                      </div>

                      <div className="field">
                        <label className="field-label">Thinking / Effort</label>
                        <select
                          className="select"
                          value={thinkingLevel}
                          onChange={(e) => {
                            setThinkingLevel(e.target.value);
                            if (!e.target.value) setModelOverride({});
                          }}
                        >
                          <option value="">{t('disp.perRoleConfig')}</option>
                          {EFFORT_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {t(opt.labelKey)}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    {!showAdvancedRoles && (
                      <ModelOverrideFields
                        idPrefix="dc"
                        preset={preset}
                        thinkingLevel={thinkingLevel}
                        modelOverride={modelOverride}
                        onChange={setModelOverride}
                        modelCatalog={modelCatalog}
                        disabled={submitting}
                      />
                    )}

                    <div className="field">
                      <label className="field-label">{t('disp.autopilotLabel')}</label>
                      <select
                        className="select"
                        value={autopilotMode}
                        onChange={(e) => setAutopilotMode(e.target.value)}
                      >
                        <option value="">
                          {t('disp.systemDefault', { value: settingsData?.runtimeConfig?.autopilotMode || 'trusted' })}
                        </option>
                        {AUTOPILOT_OPTIONS.map((o) => (
                          <option key={o.value} value={o.value}>
                            {t(o.labelKey)}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div style={{ marginBottom: 12 }}>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: '4px 6px', fontSize: 11.5 }}
                        onClick={toggleAdvancedRoles}
                      >
                        <Icons.Sliders size={13} />
                        {showAdvancedRoles
                          ? t('disp.hideAdvanced')
                          : t('disp.showAdvanced')}
                      </button>
                    </div>

                    {showAdvancedRoles && taskRoles && (
                      <div className="advanced-drawer">
                        {ROLE_META.map((role) => {
                          const r = taskRoles[role.key] || { provider: 'claude', model: 'opus', effort: 'high' };
                          return (
                            <div key={role.key} className="role-row-compact">
                              <span style={{ fontSize: 11.5, fontWeight: 600 }}>{t(role.labelKey)}</span>
                              <select
                                className="select"
                                style={{ padding: '4px 6px', fontSize: 11.5 }}
                                value={r.provider}
                                onChange={(e) => {
                                  const prov = e.target.value;
                                  setTaskRoles((prev) => ({
                                    ...prev,
                                    [role.key]: {
                                      ...prev[role.key],
                                      provider: prov,
                                      model: defaultModelForProtocol(prov, role.key),
                                    },
                                  }));
                                }}
                              >
                                <option value="claude">Claude</option>
                                <option value="agy">AGY</option>
                                {!role.coding && <option value="gemini">Gemini</option>}
                              </select>
                              <ModelSelect
                                provider={r.provider}
                                value={r.model}
                                modelCatalog={modelCatalog}
                                compact
                                onChange={(val) =>
                                  setTaskRoles((prev) => ({
                                    ...prev,
                                    [role.key]: { ...prev[role.key], model: val },
                                  }))
                                }
                              />
                              <select
                                className="select"
                                style={{ padding: '4px 6px', fontSize: 11.5 }}
                                value={r.effort}
                                onChange={(e) =>
                                  setTaskRoles((prev) => ({
                                    ...prev,
                                    [role.key]: { ...prev[role.key], effort: e.target.value },
                                  }))
                                }
                              >
                                {EFFORT_OPTIONS.map((o) => (
                                  <option key={o.value} value={o.value}>{o.value}</option>
                                ))}
                              </select>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    <div className="toggle-group">
                      <label className="check-pill">
                        <input type="checkbox" checked={gitBranch} onChange={(e) => setGitBranch(e.target.checked)} />
                        {t('disp.gitWorktree')} (<code>ai/...</code>)
                      </label>
                      <label className="check-pill">
                        <input type="checkbox" checked={gitPush} onChange={(e) => setGitPush(e.target.checked)} />
                        {t('disp.gitPushApproval')}
                      </label>
                    </div>

                    <div className="field">
                      <label className="field-label">
                        {dispatchMode === 'goal' ? t('disp.goalLabel') : t('disp.taskLabel')}
                      </label>
                      <textarea
                        ref={taskInputRef}
                        className="textarea"
                        rows={4}
                        maxLength={20000}
                        value={task}
                        onChange={(e) => setTask(e.target.value)}
                        onKeyDown={(e) => {
                          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                            e.preventDefault();
                            void submitTaskNow();
                          }
                        }}
                        placeholder={t('disp.taskPlaceholder')}
                        required
                      />
                    </div>

                    <button type="submit" className="btn btn-primary" style={{ width: '100%' }} disabled={submitting}>
                      <Icons.Send size={14} />
                      {submitting
                        ? dispatchMode === 'goal'
                          ? t('disp.submittingGoal')
                          : t('disp.submittingTask')
                        : dispatchMode === 'goal'
                          ? t('disp.submitGoal')
                          : t('disp.submitTask')}
                    </button>

                    {actionNotice && <div className="ok-banner">{actionNotice}</div>}
                    {formError && <div className="error-banner">{formError}</div>}
                  </div>
                </form>

                <section className="card">
                  <div className="card-header">
                    <h2 className="card-title">{t('disp.recentRuns', { n: runs.length })}</h2>
                    {runs.length > 6 && (
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setView('runs')}>
                        {t('disp.viewAll')}
                      </button>
                    )}
                  </div>
                  {runs.length === 0 ? (
                    <div className="empty-state" style={{ padding: '28px 16px' }}>
                      {t('disp.queueEmpty')}
                    </div>
                  ) : (
                    <div className="queue-mini-list tabular">
                      {runs.slice(0, 15).map((r) => (
                        <div
                          key={r.id}
                          className={`queue-row ${r.id === selectedRunId ? 'queue-row-selected' : ''}`}
                          onClick={() => setSelectedRunId(r.id)}
                        >
                          <div className="queue-row-top">
                            <span className="queue-row-ws">
                              <span className="mono" style={{ color: 'var(--text-muted)' }}>#{shortId(r.id)}</span>
                              <span>{r.workspace}</span>
                            </span>
                            <StatusBadge status={r.result?.status ?? r.status} />
                          </div>
                          <div className="queue-row-task">{r.task}</div>
                          <div className="queue-row-foot">
                            <span className="mono">{r.preset} · {r.stage || '—'}</span>
                            <span>{fmtClock(r.createdAt, locale)}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>

              <RunInspector
                token={token}
                run={selectedRun}
                events={events}
                visitedStages={visitedStages}
                onCancel={handleCancelRun}
                onMerge={handleMergeRun}
                onRollback={handleRollbackRun}
              />
            </div>
          )}

          {view === 'runs' && (
            <RunsExplorerView
              runs={runs}
              onOpenRun={(id) => {
                setSelectedRunId(id);
                setView('dispatch');
              }}
              onCancel={handleCancelRun}
            />
          )}

          {view === 'gates' && (
            <section className="card">
              <div className="card-header">
                <h2 className="card-title">{t('disp.pendingApprovals', { n: approvals.length })}</h2>
              </div>
              <div className="card-body">
                {approvals.length === 0 ? (
                  <div className="empty-state">
                    <Icons.Check size={28} />
                    <p style={{ marginTop: 8, fontWeight: 600, color: 'var(--text-secondary)' }}>
                      {t('disp.noBlocked')}
                    </p>
                    <p style={{ fontSize: 12.5 }}>
                      {t('disp.noBlockedHint')}
                    </p>
                  </div>
                ) : (
                  <SmartGateStack approvals={approvals} onDecide={onDecideGate} />
                )}
              </div>
            </section>
          )}

          {view === 'models' && (
            <ModelProtocolView
              token={token}
              settingsData={settingsData}
              modelCatalog={modelCatalog}
              customRoles={customRoles}
              onRefreshModels={async (force = true) => {
                const cat = await fetchModels(token, force);
                setModelCatalog(cat);
                return cat;
              }}
              onRolesChanged={(nextRoles) => setCustomRoles(nextRoles)}
              onSaved={(newCfg) => {
                setSettingsData((prev) => ({ ...(prev ?? {}), runtimeConfig: newCfg }));
                void refreshAll();
              }}
            />
          )}

          {view === 'schedules' && (
            <SchedulesView
              token={token}
              workspaces={workspaces}
              modelCatalog={modelCatalog}
              onOpenAddWs={() => setWsModalOpen(true)}
              onTaskTriggered={() => {
                setView('dispatch');
                void refreshAll();
              }}
            />
          )}

          {view === 'telegram' && (
            <TelegramView token={token} tick={tgTick} onChanged={() => fetchStatus(token).then(setStatus).catch(() => {})} />
          )}

          {view === 'system' && (
            <SystemTelemetryView
              status={status}
              quota={quota}
              workspaces={workspaces}
              onRefreshQuota={() => fetchQuota(token, true).then(setQuota).catch(() => {})}
              onCheckKey={async () => {
                await checkProviders(token);
                setStatus(await fetchStatus(token));
              }}
              onOpenAddWs={() => setWsModalOpen(true)}
              onRemoveWs={handleRemoveWs}
              onOpenWsDetails={(name) => setWsDetailTarget(name)}
            />
          )}
        </div>
      </div>
    </div>
  );
}
