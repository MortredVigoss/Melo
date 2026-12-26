import test from 'node:test';
import assert from 'node:assert/strict';
import { callEffect, toolEffect } from '../../../shared/agent/toolEffects.js';
import { clipboardTool } from './clipboardTool.js';
import { developmentTool } from './developmentTool.js';
import { deviceLocationTool } from './deviceLocationTool.js';
import { mediaApiTool } from './mediaApiTool.js';
import { reminderTool } from './reminderTool.js';
import { scheduledTaskTool } from './scheduledTaskTool.js';

test('a tool says which of its calls only look something up', () => {
  const effect = (tool, args = {}) => callEffect(tool.id, args, tool);
  assert.deepEqual([effect(deviceLocationTool), effect(mediaApiTool, { operation: 'lookup' })], ['read', 'read']);
  const calls = [[reminderTool, ['list'], ['set', 'cancel']], [scheduledTaskTool, ['list'], ['create', 'pause', 'delete']],
    [clipboardTool, ['read'], ['write']], [developmentTool, ['list', 'status', 'progress', 'capabilities'], ['start', 'stop']]];
  for (const [tool, reads, acts] of calls) {
    // Every action of the tool is one or the other, so a new one cannot pass unnoticed.
    assert.deepEqual([...reads, ...acts].sort(), [...tool.parametersSchema.properties.action.enum].sort(), tool.id);
    for (const action of reads) assert.equal(effect(tool, { action }), 'read', `${tool.id} ${action}`);
    for (const action of [...acts, undefined]) assert.equal(effect(tool, { action }), 'unknown', `${tool.id} ${action}`);
    // What may run while nobody is present does not go by what a tool says of itself.
    assert.equal(toolEffect(tool.id, { action: reads[0] }, tool), 'unknown', tool.id);
  }
});
