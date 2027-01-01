import { applyConnectorChange, sameConnectorAuthority } from '../../domain/connector/externalConnector.js';
import { bindConnectorApproval, checkConnectorApproval } from '../approval/connectorAuthority.js';
import { normalizeApprovals } from '../../domain/approval/approvalService.js';
import { serverText } from '../../shared/serverText.js';
import { createRequestContext } from '../../runtime/requestContext.js';
import { currentRequestContext, runWithRequestContext } from '../../runtime/requestScope.js';
// External-connector mutation handlers — sub-phase 7d-5ε commit 1 of
// the desktopStore decomposition. byte-for-byte port (CLAUDE.md §5).
//
// The seven exported functions in this module form the desktopStore-side
// CRUD surface for external (MCP-compatible) connectors. Every one is
// a small read-modify-persist orchestrator on top of the pure helpers
// already in `externalConnector.js`. They were originally LOCAL exports
// in desktopStore.js; server.js calls them directly from HTTP route
// handlers, and the desktopStore.js back-compat re-exports keep the
// existing import paths working.
//
// Members (all exported, source-order):
//
//   • createExternalConnector
//   • updateExternalConnector
//   • removeExternalConnector
//   • pingExternalConnector
//   • readExternalConnectorResource
//   • previewExternalConnectorPrompt
//   • invokeExternalConnectorTool
//
// All upstream deps live in dedicated leaf modules — no reverse imports
// from desktopStore are needed.

import { randomUUID } from 'node:crypto';
import { nowIso } from '../../shared/helpers.js';
import {
  loadState,
  startAuthorizedEffect,
  updateStateAtomically,
} from '../../state/stateStore.js';
import { ensureSelectedEntities } from '../../state/stateSelections.js';
import {
  findExternalConnectorById,
  findProjectById,
} from '../../state/stateLookups.js';
import { BUILTIN_CONNECTORS } from '../../state/stateHydration.js';
import { getDesktopBootstrap } from '../desktop/bootstrap.js';
import { buildWorkspaceSnapshot } from '../workspace/workspaceSnapshot.js';
import {
  normalizeExternalConnector,
  refreshExternalConnectorStatus,
  readExternalConnectorResourcePayload,
  readExternalConnectorPromptPayload,
  requestExternalConnectorJson,
  connectorFailure,
} from './externalConnector.js';
import { normalizeExternalToolRuns } from '../../domain/activity/activityLog.js';

export async function createExternalConnector({
  name,
  description,
  endpoint,
  prompt,
  authToken,
  healthPath,
  manifestPath,
  contextPath,
  resourcePath,
  promptPath,
  invokePath,
}) {
  if (!currentRequestContext()) return runWithRequestContext(createRequestContext(), () => createExternalConnector(...arguments));
  await updateStateAtomically(state => {
    const connector = normalizeExternalConnector({
      id: randomUUID(), authorizationRevision:randomUUID(),
      name: name?.trim() || 'External connector',
      description: description?.trim() || '',
      endpoint,
      prompt: prompt?.trim() || '',
      authToken: authToken?.trim() || '',
      healthPath,
      manifestPath,
      contextPath,
      resourcePath,
      promptPath,
      invokePath,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    });

    if (!connector.endpoint) {
      throw new Error('Connector endpoint is required.');
    }

    state.externalConnectors.unshift(connector);
    if (!state.settings.enabledConnectorIds.includes(connector.id)) {
      state.settings.enabledConnectorIds.push(connector.id);
    }
    state.settings.selectedConnectorId = connector.id;
    state.settings.selectedCustomizeSection = 'connectors';
    state.settings.activeView = 'customize';
    return state;
  });

  return getDesktopBootstrap();
}

export async function updateExternalConnector(connectorId, patch) {
  if (!currentRequestContext()) return runWithRequestContext(createRequestContext(), () => updateExternalConnector(...arguments));
  // Sanitize the patch so blank strings on secret-like fields are dropped
  // instead of overwriting the persisted value. See
  // feedback_preserve_user_config.md. The existing authToken line below is
  // kept for belt-and-suspenders correctness even though the sanitizer would
  // already strip it.
  const SECRET_LIKE_CONNECTOR_KEYS = [
    'authToken',
    'apiKey',
    'clientSecret',
    'username',
    'password',
  ];
  const safePatch = { ...(patch || {}) };
  for (const key of SECRET_LIKE_CONNECTOR_KEYS) {
    if (!(key in safePatch)) continue;
    const v = safePatch[key];
    if (typeof v !== 'string' || !v.trim()) {
      delete safePatch[key];
    }
  }

  // The connector lives inside persistent state, so wrap the read-modify-write
  // in updateStateAtomically (same reasoning as updateAgentProfile above).
  await updateStateAtomically(async latestState => {
    const state = ensureSelectedEntities(latestState);
    const connector = findExternalConnectorById(state, connectorId);
    if (!connector) {
      throw new Error('External connector not found.');
    }

    applyConnectorChange(
      connector,
      normalizeExternalConnector({
        ...connector,
        ...safePatch,
        id: connector.id,
        createdAt: connector.createdAt,
        authToken:
          safePatch?.authToken && String(safePatch.authToken).trim()
            ? String(safePatch.authToken).trim()
            : connector.authToken,
        updatedAt: nowIso(),
      }),
    );

    return state;
  });

  return getDesktopBootstrap();
}

export async function removeExternalConnector(connectorId) {
  if (!currentRequestContext()) return runWithRequestContext(createRequestContext(), () => removeExternalConnector(...arguments));
  await updateStateAtomically(state => {
    const nextConnectors = state.externalConnectors.filter(connector => connector.id !== connectorId);
    if (nextConnectors.length === state.externalConnectors.length) {
      throw new Error('External connector not found.');
    }

    state.externalConnectors = nextConnectors;
    state.settings.enabledConnectorIds = state.settings.enabledConnectorIds.filter(
      id => id !== connectorId,
    );
    if (state.settings.selectedConnectorId === connectorId) {
      state.settings.selectedConnectorId = BUILTIN_CONNECTORS[0].id;
    }

    return state;
  });
  return getDesktopBootstrap();
}

export async function pingExternalConnector(connectorId) {
  if (!currentRequestContext()) return runWithRequestContext(createRequestContext(), () => pingExternalConnector(...arguments));
  const state = ensureSelectedEntities(await loadState());
  const connector = findExternalConnectorById(state, connectorId);
  if (!connector) {
    throw new Error('External connector not found.');
  }

  const refreshed = await refreshExternalConnectorStatus(connector);
  await updateStateAtomically(latest => {
    const current = findExternalConnectorById(latest, connectorId);
    // A response from an old endpoint must not overwrite edited credentials/configuration.
    if (!sameConnectorAuthority(current,connector)) return;
    applyConnectorChange(current, {
      lastStatus:refreshed.lastStatus, lastError:refreshed.lastError,
      lastCheckedAt:refreshed.lastCheckedAt, manifest:refreshed.manifest,
    });
    current.updatedAt = nowIso();
  });
  return getDesktopBootstrap();
}

export async function readExternalConnectorResource({
  connectorId,
  resourceId,
  projectId,
}) {
  if (!currentRequestContext()) return runWithRequestContext(createRequestContext(), () => readExternalConnectorResource(...arguments));
  const state = ensureSelectedEntities(await loadState());
  const connector = findExternalConnectorById(state, connectorId);
  if (!connector) {
    throw new Error('External connector not found.');
  }

  const project = findProjectById(state, projectId);
  const workspace = await buildWorkspaceSnapshot(state, project);
  return readExternalConnectorResourcePayload(connector, {
    resourceId,
    activeMode: state.settings.activeMode,
    project,
    selectedFile: workspace.selectedFile
      ? {
          path: workspace.selectedFile.path,
          language: workspace.selectedFile.language,
        }
      : null,
  });
}

export async function previewExternalConnectorPrompt({
  connectorId,
  promptId,
  projectId,
}) {
  if (!currentRequestContext()) return runWithRequestContext(createRequestContext(), () => previewExternalConnectorPrompt(...arguments));
  const state = ensureSelectedEntities(await loadState());
  const connector = findExternalConnectorById(state, connectorId);
  if (!connector) {
    throw new Error('External connector not found.');
  }

  const project = findProjectById(state, projectId);
  const workspace = await buildWorkspaceSnapshot(state, project);
  return readExternalConnectorPromptPayload(connector, {
    promptId,
    activeMode: state.settings.activeMode,
    project,
    selectedFile: workspace.selectedFile
      ? {
          path: workspace.selectedFile.path,
          language: workspace.selectedFile.language,
        }
      : null,
  });
}

// Transport success is insufficient for a write. Keep the established
// output-only protocol, but do not guess when the evidence conflicts.
function validateToolReceipt(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw connectorFailure(false);
  const {ok,success,isError,error,output} = payload;
  const status = typeof payload.status === 'string' ? payload.status.trim().toLowerCase() : '';
  const completed = ['success','ok','completed','succeeded'].includes(status);
  const rejected = ['failed','failure','rejected','error','denied','cancelled','canceled'].includes(status);
  // A declared status takes precedence over progress text. Unknown states
  // and conflicting signals cannot establish either success or safe retry.
  if ((Object.hasOwn(payload,'status') && !completed && !rejected) ||
      ['ok','success','isError'].some(key => Object.hasOwn(payload,key) && typeof payload[key] !== 'boolean')) {
    throw connectorFailure(false);
  }
  const hasError = !!error && (typeof error !== 'string' || !!error.trim());
  const negative = rejected || ok === false || success === false || isError === true || hasError;
  const positive = completed || ok === true || success === true;
  if (negative) throw connectorFailure(!positive);
  const hasOutput = typeof output === 'string' ? !!output.trim() :
    output != null && (typeof output !== 'object' || Object.keys(output).length > 0);
  if (!positive && !hasOutput) throw connectorFailure(false);
  return output ?? payload;
}

export async function invokeExternalConnectorTool({connectorId,toolName,input,projectId}, approvalId = null) {
  if (!currentRequestContext()) return runWithRequestContext(createRequestContext(), () => invokeExternalConnectorTool(...arguments));
  const home = currentRequestContext().home;
  const state = ensureSelectedEntities(await loadState({home}));
  const name = String(toolName || '').trim();
  if (!name) throw new Error('Tool name is required.');

  // Bind a direct management call for the duration of workspace preparation.
  // An approved call must retain its original private binding across both reads.
  const direct = !approvalId && {
    kind:'external-tool', manual:true, id:randomUUID(), projectId:projectId || null,
    payload:{connectorId,toolName:name,input},
  };
  if (direct) bindConnectorApproval(state,direct);
  function validate(live) {
    const claim = direct || live.approvals.find(a=>a.id===approvalId);
    if (claim?.kind !== 'external-tool' || (!direct && claim.status !== 'running') ||
        claim.payload.connectorId !== connectorId || claim.payload.toolName !== name ||
        claim.projectId !== (projectId || null) || JSON.stringify(claim.payload.input) !== JSON.stringify(input)) {
      throw Object.assign(new Error(serverText('connectorRetired')), {code:'CONNECTOR_CHANGED',statusCode:409});
    }
    return checkConnectorApproval(live,claim);
  }
  const initial = validate(state);
  const workspace = initial.context.selectedFilePath
    ? await buildWorkspaceSnapshot(state,findProjectById(state,projectId)) : null;
  const parsedInput = typeof input === 'string' && input.trim() ? JSON.parse(input)
    : input && typeof input === 'object' ? input : {};

  const {authorized:{connector,attemptedAt}, pending} = await startAuthorizedEffect({
    home,
    authorize: live => {
      const target = validate(live);
      if (target.context.selectedFilePath && workspace?.selectedFile?.path !== target.context.selectedFilePath) {
        throw Object.assign(new Error(serverText('connectorRetired')), {code:'CONNECTOR_CHANGED',statusCode:409});
      }
      return {...target,attemptedAt:nowIso()};
    },
    start: ({connector:target,context}) => requestExternalConnectorJson(target, target.invokePath, {
      method:'POST', toolInvocation:true,
      body: {
        tool:name, input:parsedInput, activeMode:context.activeMode, project:context.project,
        selectedFile: context.selectedFilePath ? {
          path:workspace.selectedFile.path, language:workspace.selectedFile.language,
        } : null,
      },
    }),
  });

  // No raw network exception or upstream error body is persisted. A terminal
  // negative and an interruption require different follow-up by the user.
  let failure, output;
  try {
    const result = validateToolReceipt(await pending);
    output = typeof result === 'string' ? result : JSON.stringify(result,null,2);
  } catch (error) {
    failure = error?.code === 'CONNECTOR_REPORTED_FAILURE' ? error : connectorFailure(false);
    output = failure.message;
  }
  const clean = text => connector.authToken ? text.replaceAll(connector.authToken,'[redacted]') : text;
  const toolRun = {
    id:randomUUID(), ...(approvalId && {approvalId}), connectorId:connector.id,
    connectorName:clean(connector.name), toolName:clean(name), success:!failure,
    outcome:!failure ? 'approved' : failure.code === 'CONNECTOR_OUTCOME_UNKNOWN' ? 'uncertain' : 'failed',
    input:clean(JSON.stringify(parsedInput,null,2)), output:clean(output),
    attemptedAt, executedAt:failure ? null : nowIso(),
  };
  try {
    await persistConnectorToolOutcome(connector,toolRun,home);
  } catch {
    // Only the local, idempotent transaction can be retried.
    try { await persistConnectorToolOutcome(connector,toolRun,home); }
    catch {
      if (failure) throw failure;
      throw Object.assign(connectorFailure(false),{message:serverText('connectorReceiptUnstored')});
    }
  }
  if (failure) throw failure;
  if (approvalId) return {toolRun};
  return {bootstrap:await getDesktopBootstrap(),toolRun};
}

async function persistConnectorToolOutcome(connector,toolRun,home) {
  await updateStateAtomically(latest => {
    if (latest.externalToolRuns.some(run=>run.id===toolRun.id)) return;
    if (toolRun.approvalId) {
      const claim = latest.approvals.find(a=>a.id===toolRun.approvalId);
      if (claim?.kind !== 'external-tool' || claim.status !== 'running' || claim.payload.connectorId !== connector.id) {
        throw new Error('Connector approval is no longer running.');
      }
      claim.status=toolRun.outcome;
      claim.executedAt=toolRun.executedAt;
      claim.updatedAt=nowIso();
      claim.resultSummary=toolRun.success ? toolRun.toolName : toolRun.output;
      latest.approvals=normalizeApprovals(latest.approvals);
    }
    latest.externalToolRuns = normalizeExternalToolRuns([toolRun, ...latest.externalToolRuns]);
    const current = findExternalConnectorById(latest, connector.id);
    if (!sameConnectorAuthority(current,connector)) return;
    current.lastStatus = toolRun.success ? 'connected' : 'error';
    current.lastError = toolRun.success ? '' : toolRun.output;
    current.lastCheckedAt = nowIso();
    current.updatedAt = nowIso();
  },{home});
}
