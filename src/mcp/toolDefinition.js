import { specTypeSchemas } from '@modelcontextprotocol/client';
import { compileFunctionTool } from '../tools/functionSchema.js';

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Read one tool definition a server sent: `{ definition }`, or `{ problem }` when the tool cannot be called.
 * One bad definition used to fail the request to the model, and with it every message in the chat; now only
 * that tool is left out. Parts Melo does not need to call it are ignored when they are malformed.
 */
export function readDefinition(item) {
  if (!isObject(item)) return { problem: 'Not a tool definition.' };
  const schema = item.inputSchema ?? { type: 'object', properties: {} };
  const definition = {
    name: item.name,
    ...(typeof item.description === 'string' ? { description: item.description } : {}),
    inputSchema: isObject(schema) && schema.type === undefined ? { type: 'object', ...schema } : schema,
    ...(isObject(item.annotations) ? { annotations: item.annotations } : {}),
  };
  const issue = specTypeSchemas.Tool['~standard'].validate({ name: definition.name, inputSchema: definition.inputSchema }).issues?.[0];
  if (issue) return { problem: [(issue.path || []).map(part => part?.key ?? part).join('.'), issue.message].filter(Boolean).join(': ') };
  if (!definition.name.trim()) return { problem: 'name: empty' };
  const problem = compileFunctionTool({ id: 'mcp:check:tool', description: '', parametersSchema: definition.inputSchema }).schemaError;
  return problem ? { problem } : { definition };
}
