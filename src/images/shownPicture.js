/** A picture for a tool result: small enough to travel with it, large enough to read text in it. */
export async function shownPicture(source) {
  const sharp = (await import('sharp')).default;
  const bytes = Buffer.isBuffer(source) ? source : Buffer.from(source.slice(source.indexOf(',') + 1), 'base64');
  const draw = (edge, quality) => sharp(bytes, { limitInputPixels: 80_000_000 }).rotate().resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#fff' }).jpeg({ quality }).toBuffer();
  let shown = await draw(1600, 80);
  if (shown.length > 400_000) shown = await draw(1024, 70);
  return `data:image/jpeg;base64,${shown.toString('base64')}`;
}
