'use strict';
const test = require('node:test');
const assert = require('node:assert');
const v = require('../../app/lib/validate');
const q = require('../../app/lib/query');

test('sniff recognises a JPEG by its bytes, not its name', () => {
  const jpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual(v.sniff(jpeg), { kind: 'image', format: 'jpeg' });
});

test('video files are spotted by extension', () => {
  assert.ok(v.hasVideoExtension('clip.MOV'));
  assert.ok(!v.hasVideoExtension('photo.jpg'));
  assert.strictEqual(v.extOf('x.JPG'), 'jpg');
});

test('a made-up page cursor is rejected with a clear code', () => {
  assert.throws(() => q.decodeCursor('not-a-cursor'), (e) => e.code === 'bad_cursor' && e.statusCode === 400);
});

test('an empty filter is empty', () => {
  assert.ok(q.isEmptyFilter({}));
});
