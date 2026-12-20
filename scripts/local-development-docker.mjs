import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export async function localDocker() {
  // Pass no Docker credentials or remote context. The runner resolves the
  // installed image to an ID and starts each worker with networking off.
  const host = process.env.DOCKER_HOST;
  if (host && !host.startsWith('unix:///')) throw Error('This exercise requires a local Docker socket.');
  const sockets = host ? [host.slice(7)] : ['/var/run/docker.sock',
    join(homedir(), '.docker/run/docker.sock'), join(homedir(), '.colima/default/docker.sock')];
  for (const path of sockets) {
    if ((await stat(path).catch(() => null))?.isSocket()) return 'unix://' + path;
  }
  throw Error('Start local Docker with node:22-bookworm already installed. No image is pulled.');
}
