import {realpath} from 'node:fs/promises';
import { exactWorkspacePath, requireWorkspaceVersion, workspaceWriteTarget } from '../workspace/workspaceFiles.js';
import {chatWorkspacePath} from '../workspace/toolWorkspace.js';
import {chatWorkspaceStatus} from '../workspace/chatWorkspaceFiles.js';
import {projectWorkspaceStatus} from '../workspace/workspacePolicy.js';
import { createHash } from 'node:crypto';
import { hasCapability } from '../../domain/agent/capabilities.js';
import { effectiveAgentProfile } from '../../state/agentProfiles.js';

function deny(code, message, statusCode = 403) {
  throw Object.assign(new Error(message), { code, statusCode });
}

// A project ID, artifact ID or relative path alone is mutable. Bind the
// physical target, reviewed bytes and effective writer to the same request.
async function fileTarget(state, approval, home) {
  const {kind,chatId,projectId,payload} = approval;
  const chat = chatId ? state.chats.find(c=>c.id===chatId) : null;
  if ((chatId && (!chat || (chat.projectId || null) !== projectId)) ||
      payload.projectId !== projectId || payload.chatId !== chatId) {
    deny('WORKSPACE_CHANGED','对话工作区已变化，请重新发起文件操作。',409);
  }
  const agent = chat && (chat.agentId || 'main');
  if (chat && !hasCapability(effectiveAgentProfile(state,agent,projectId).capabilities,'writeFiles')) {
    deny('CAPABILITY_DENIED','当前 Agent 已无权写入文件。');
  }
  const artifact = kind === 'artifact-apply' && state.artifacts.find(a=>a.id===payload.artifactId && !a.deletedAt);
  const content = kind === 'file-save' ? payload.content : artifact?.content;
  if (typeof content !== 'string') deny('APPROVAL_CHANGED','写入内容不可用，请重新确认。',409);
  let root, base;
  if (projectId) {
    const project = state.projects.find(p=>p.id===projectId);
    const status = await projectWorkspaceStatus(project);
    if (!project || project.deleted || project.deletedAt || project.archived || !status.exists || !status.rootPath) {
      deny('WORKSPACE_CHANGED','项目工作目录已变化，请重新发起文件操作。',409);
    }
    root = status.identity.path;
  } else if (chat) {
    const status = await chatWorkspaceStatus(state,chat,home);
    const homePath = await realpath(home);
    root = chatWorkspacePath(homePath,chat.id);
    if (!status.exists) base = homePath;
  } else {
    deny('WORKSPACE_CHANGED','文件没有所属工作区。',409);
  }
  const target = workspaceWriteTarget(root,payload.filePath,base);
  requireWorkspaceVersion(target,payload.filePath,payload.fileVersion);
  const binding = createHash('sha256').update(JSON.stringify([
    'file-v2',approval.id,kind,chatId,projectId,agent,payload.filePath,payload.fileVersion,
    payload.editorSession,payload.fileDraftVersion,artifact?.id,artifact?.projectId,artifact?.chatId,content,target,
  ])).digest('hex');
  return {binding,target,content};
}

export async function bindFileApproval(state, approval, home) {
  if (!['file-save','artifact-apply'].includes(approval.kind)) return;
  const payload = approval.payload;
  exactWorkspacePath(payload.filePath);
  payload.fileBinding = (await fileTarget(state,approval,home)).binding;
}

export async function checkFileApproval(state, approval, home) {
  const file = await fileTarget(state,approval,home);
  if (approval.payload.fileBinding !== file.binding) {
    deny('WORKSPACE_CHANGED','文件、写入内容、Agent 或工作目录已变化，请刷新后重新发起审批。',409);
  }
  return file;
}
