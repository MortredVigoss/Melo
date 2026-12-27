import test from 'node:test';
import assert from 'node:assert/strict';
import { requestedImageCount } from './requestedImageCount.js';

test('the number of pictures written in a request for pictures', () => {
  for (const [text, count] of [['生成十二张图', 12], ['生成三张图片', 3], ['create 21 images', 21], ['画一张图', 1], ['画只猫', 1]]) assert.equal(requestedImageCount(text), count, text);
});

test('a number inside the artwork is not an order for that many outputs',()=>{
  for(const text of ['生成一份拼贴海报，画面中放三张照片，只交付一张','Create a single poster containing 4 pictures of planets.', '生成一本画册，内含16张图片', 'draw a scene with 9 posters', '画面中有七张照片','生成海报，三张照片并排排版','Create a collage, 4 pictures arranged as tiles','draw a diagram; 5 illustrations below it'])assert.equal(requestedImageCount(text),1,text);
  assert.equal(requestedImageCount('生成五张海报，内含12张照片'),5);
});
