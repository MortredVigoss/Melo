import { publishGeneratedImage } from '../safety/imagePublication.js';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { IMAGE_PIXEL_LIMIT } from './imageValidation.js';
import { signWorkspaceFileUrl } from '../web/urlSigning.js';

async function pngBytes(buffer,signal) {
  signal?.throwIfAborted();
  const png = await sharp(buffer, { limitInputPixels: IMAGE_PIXEL_LIMIT }).png().toBuffer();
  signal?.throwIfAborted();
  return png;
}

export async function savePrivateScreenshot(buffer, { signal, privateOutput }) {
  const png = await pngBytes(buffer,signal);
  const {path,contentSha256} = await privateOutput(png,signal);
  return { path, url: signWorkspaceFileUrl(path), buffer: png, contentSha256 };
}

export async function saveImageArtifact(workspacePath, buffer, { prefix = 'image', signal } = {}) {
  const directory = join(workspacePath, 'generated');
  const png = await pngBytes(buffer,signal);
  const path = join(directory, `${prefix}-${randomUUID()}.png`);
  const {contentSha256}=await publishGeneratedImage(workspacePath,path,png,{signal});
  return { path, url: signWorkspaceFileUrl(path), buffer: png, contentSha256 };
}
