// The server sends some of its own labels in English: the model reads the same
// text, or other clients match on it. This page shows them in its own language.
// Anything the user or an outside service wrote is not in these tables and stays as is.
import { t } from './i18n.js';
import { formatRelative } from './format.js';

const own = (table, key) => (Object.hasOwn(table, key ?? '') ? t(table[key]) : null);

// One name per built-in worker, wherever a task shows who runs it.
const WORKERS = { main: '主 Agent', research: '调研', builder: '实施', reviewer: '复核' };
export const workerName = id => own(WORKERS, id) ?? String(id || '');

// Names nobody has changed yet; a name the user typed is never touched.
export function agentLabel(agent) {
  const name = String(agent?.name || ''), numbered = /^Custom agent (\w+)$/.exec(name);
  return name === 'Main agent' ? t('主 Agent') : numbered ? t('自定义 Agent {number}', { number: numbered[1] }) : name;
}
// What a recalled memory is; a kind added later shows as plain "memory".
const MEMORY_KINDS = { fact: '事实', 'session-fact': '事实', 'speaker-fact': '事实', 'project-book': '项目记忆', 'personal-profile': '个人记忆', 'verification-correction': '更正', scene: '情景', frame: '情景', task: '任务' };
export const memoryKind = kind => own(MEMORY_KINDS, kind) ?? t('记忆');
export const chatTitle = title => (title === 'New chat' ? t('新对话') : String(title || ''));

const SKILLS = {
  'skill-creator': '创建新技能、改进提示词，把反复出现的做法变成可以重复使用的流程。',
  'project-planner': '把工作拆成阶段，把功能对应到架构层次，让计划切实可行。',
  'connector-builder': '设计工具、API 和本地数据源在应用里的接入方式。',
  'artifact-curator': '把可以重复使用的代码、计划和输出存成成果，方便以后再看。',
};
export const skillDescription = skill => (skill?.source === 'built-in' && own(SKILLS, skill.id)) || String(skill?.description || '');
const SKILL_TAGS = {
  architecture: '架构', artifacts: '成果', authoring: '编写', engineering: '工程', integration: '集成',
  meta: '技能管理', planning: '规划', productivity: '效率', project: '项目',
};
export const skillTag = tag => own(SKILL_TAGS, tag) ?? String(tag || '');
export const maskedKey = value => (value === '(not set)' ? t('未设置') : value);
const CALLERS = { User: '你', Melo: 'Melo', 'User or Melo': '你或 Melo' };
export const skillCaller = value => own(CALLERS, value) ?? String(value || '');

const COMMANDS = {
  pwd: { label: '查看工作目录', description: '确认当前项目工作区的根目录。' },
  'list-files': { label: '列出文件', description: '显示工作区根目录下的文件。' },
  'git-status': { label: 'Git 状态', description: '查看本地仓库的状态。' },
  'npm-build': { label: '运行构建', description: '项目支持时，运行工作区的构建命令。' },
  'search-text': { label: '搜索文字', description: '用 ripgrep 在工作区里搜索。', inputPlaceholder: '搜索词' },
};
export const commandTemplateText = (template, field) => (COMMANDS[template?.id] && own(COMMANDS[template.id], field)) ?? String(template?.[field] || '');

const STORAGE = { models: '本地模型', data: '对话与设置', cache: '可重建的缓存', logs: '日志', tools: '本地工具与源码', other: '其他文件' };
export const storageLabel = category => own(STORAGE, category?.id) ?? String(category?.label || '');

// Pages keep the name they have in the sidebar.
const FEATURES = {
  'feature-search': ['搜索', '查找对话、功能、项目、知识、文件和工具。'],
  'feature-customize': ['Agent、技能与连接器', '管理 Agent、技能、连接器、记忆和安全设置。'],
  'feature-agents': ['Agent管理', '设置 Agent 的人设、能力与消息渠道'],
  'feature-model': ['模型', '选择本地模型、API 或账号登录。'],
  'feature-skills': ['技能', '查看内置技能，决定哪些会影响 Melo 的回答。'],
  'feature-connectors': ['连接器', '设置模型、工作区、命令和外部 MCP 连接器。'],
  'feature-advanced': ['工具与任务', 'MCP、后台任务与运行状态'],
  'feature-schedules': ['定时任务', '查看、暂停和删除到时间自动做的事。'],
  'feature-memory': ['记忆', '长期记忆与检索状态'],
  'feature-safety': ['安全', '查看文件权限与授权规则'],
  'feature-projects': ['项目总览', '切换项目，管理工作区指令。'],
  'feature-artifacts': ['知识与成果', '查看保存的知识、笔记和可以重复使用的代码。'],
  'feature-chat-mode': ['对话模式', '回到和 Melo 的对话。'],
  'feature-cowork-mode': ['协作模式', '一起规划和研究。'],
  'feature-code-mode': ['编程模式', '打开文件、运行命令，在编程界面里工作。'],
  'feature-tasks': ['任务与执行成员', '查看待执行的任务和各成员的工作。'],
};
const LABELS = {
  Feature: '页面', Mode: '模式', 'Built-in skill': '内置技能', 'Custom skill': '自定义技能', 'Enabled skill': '已启用的技能', 'Disabled skill': '已停用的技能',
  Model: '模型', Workspace: '工作区', Connector: '连接器', File: '文件', 'Workspace file': '工作区文件', 'Project workspace': '项目工作区',
  'Prompt history': '历史提示词', 'Empty prompt': '空的提示词', 'Empty message': '空消息', 'Empty memory': '空记忆', 'New chat': '新对话', 'No messages yet.': '还没有消息。',
  'Speaker fact': '关于你的事实', 'Audio transcript': '音频转写', 'Linked content': '链接内容', 'Image OCR': '图片文字', 'Media context': '媒体内容', 'Prompt memory': '对话记忆',
};
const label = value => own(LABELS, value) ?? String(value || '');
// A title or summary is the user's own text unless it is one of these stand-ins.
const STAND_INS = new Set(['Project workspace', 'Prompt history', 'Empty prompt', 'Empty message', 'Empty memory', 'New chat', 'No messages yet.', 'Workspace file']);
const textOf = value => (STAND_INS.has(value) ? label(value) : value);
// These kinds carry a time, not a name, in `meta`.
const TIMED = new Set(['prompt-history', 'chat-thread', 'chat-hit', 'project', 'artifact']);

function lineText(value) {
  const many = /^(\d+) lines$/.exec(value), one = /^Line (\d+)$/.exec(value);
  return many ? t('{count} 行', { count: many[1] }) : one ? t('第 {line} 行', { line: one[1] }) : null;
}
/** A search result with the server's own words in the interface language. */
export function searchBucketItem(item, { skills = [] } = {}) {
  const feature = item.kind === 'feature' ? FEATURES[item.id] : null;
  if (feature) return { ...item, title: t(feature[0]), subtitle: t(feature[1]), meta: label(item.meta) };
  const id = String(item.id || '');
  const skill = item.kind === 'skill' ? skills.find(row => `skill:${row.id}` === id) : null;
  const builtInConnector = item.kind === 'connector' && ['Model', 'Workspace', 'Connector'].includes(item.meta);
  return {
    ...item,
    title: builtInConnector ? t(item.title) : textOf(item.title),
    subtitle: skill?.source === 'built-in' ? skillDescription(skill) : builtInConnector ? t(item.subtitle)
      : item.kind === 'chat-hit' ? String(item.subtitle || '').replace(/^You · /, () => `${t('你')} · `) : textOf(item.subtitle),
    badge: item.badge ? label(item.badge) : item.badge,
    meta: TIMED.has(item.kind) || item.badge ? formatRelative(item.updatedAt) || label(item.meta) : lineText(item.meta) ?? label(item.meta),
  };
}
