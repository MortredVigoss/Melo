import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { decodedImageMime, imageResultConflict, requireDecodedImage } from './imageValidation.js';
import { pngBytes } from '../testSupport/validPng.js';

for (const format of ['png','jpeg','gif','webp']) {
  test(format+' verifies decoded pixels and a complete container regardless of metadata', async () => {
    const image = await sharp(pngBytes()).toFormat(format).toBuffer();
    assert.equal(await decodedImageMime(image),'image/'+format);
    assert.equal(await decodedImageMime(image.subarray(0,-1)),null);
    const corrupted = Buffer.from(image);
    // Destroy the payload, not just a few bytes of optional metadata.
    corrupted.fill(0,12,image.length-12);
    assert.equal(await sharp(corrupted,{failOn:'warning'}).raw().toBuffer().then(()=>true,()=>false),false);
    assert.equal(await decodedImageMime(corrupted), null);
    await assert.rejects(requireDecodedImage(corrupted),{code:'IMAGE_OUTCOME_UNKNOWN'});
  });
}

test('abort while decoding prevents a successful return', async () => {
  const controller = new AbortController();
  const done = requireDecodedImage(pngBytes(5137),controller.signal);
  controller.abort();
  await assert.rejects(done,{name:'AbortError'});
});

test('progress is valid only before the terminal receipt and unrelated nested data is opaque', () => {
  assert.equal(imageResultConflict({status:'in_progress'},true),false);
  for (const fields of [{status:'in_progress'},{status:null},{error:{}},{success:false},{is_error:true},{ok:false},{incomplete_details:{}}]) {
    assert.equal(imageResultConflict(fields),true);
    assert.equal(imageResultConflict({status:'completed',metadata:fields}),false);
  }
});
