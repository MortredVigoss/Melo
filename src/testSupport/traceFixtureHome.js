import { rm } from 'node:fs/promises';
import { waitForLoopTraceWrites } from '../runtime/loopTrace.js';

// The live graph can deliver a reply before its last trace write finishes.
export async function removeTraceFixtureHome(home, options = {}) {
  await waitForLoopTraceWrites(home);
  await rm(home, { ...options, recursive: true, force: true });
}
