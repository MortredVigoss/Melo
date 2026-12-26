import test from 'node:test';
import assert from 'node:assert/strict';
import { requestedImageCount } from './requestedImageCount.js';

test('the number of pictures written in a request for pictures', () => {
  for (const [text, count] of [['生成十二张图', 12], ['生成三张图片', 3], ['create 21 images', 21], ['画一张图', 1], ['画只猫', 1]]) assert.equal(requestedImageCount(text), count, text);
});
