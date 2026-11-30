import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slackFiles, withFiles, IMAGE_MAX_BYTES } from '../src/images.mjs';
import { userMessage } from '../src/claude.mjs';
import { FakeSlack } from './helpers.mjs';

const png = (n = 10) => ({ type: 'image/png', bytes: Buffer.alloc(n, 1) });
const shot = (extra) => ({ id: 'F1', name: 'shot.png', mimetype: 'image/png', size: 10, original_w: 800, original_h: 600, url_private_download: 'https://files/shot.png', url_private: 'https://files/shot.png', thumb_1024: 'https://files/shot_1024.png', ...extra });

test('a screenshot that fits goes to Claude as it is', async () => {
  const slack = new FakeSlack();
  slack.files = { 'https://files/shot.png': png() };
  const { images, notes } = await slackFiles(slack, [shot()]);
  assert.deepEqual(notes, []);
  assert.equal(images.length, 1);
  assert.equal(images[0].mediaType, 'image/png');
  assert.equal(images[0].data, Buffer.alloc(10, 1).toString('base64'));
});

test('a large image is made smaller here, or else Slack\'s smaller copy is used', async () => {
  const slack = new FakeSlack();
  slack.files = { 'https://files/big.png': png(20), 'https://files/big_1024.png': png(5) };
  const big = shot({ name: 'big.png', original_w: 1179, original_h: 2556, url_private_download: 'https://files/big.png', thumb_1024: 'https://files/big_1024.png' });

  const shrunk = await slackFiles(slack, [big], { shrink: async () => ({ type: 'image/jpeg', bytes: Buffer.from('small') }) });
  assert.equal(shrunk.images[0].mediaType, 'image/jpeg');
  assert.equal(shrunk.images[0].data, Buffer.from('small').toString('base64'));

  const thumb = await slackFiles(slack, [big], { shrink: async () => null });
  assert.equal(thumb.images[0].data, Buffer.alloc(5, 1).toString('base64'), 'no sips: the thumbnail');
});

test('an image too heavy to download whole still comes through its thumbnail', async () => {
  const slack = new FakeSlack();
  slack.files = { 'https://files/huge_1024.png': png(5) };
  const huge = shot({ size: 40 * 1024 ** 2, original_w: 9000, original_h: 9000, url_private_download: 'https://files/huge.png', thumb_1024: 'https://files/huge_1024.png' });
  const { images } = await slackFiles(slack, [huge], { shrink: async () => assert.fail('not downloaded, so nothing to shrink') });
  assert.equal(images.length, 1);
  assert.ok(!slack.calls.some((c) => c.body.url === 'https://files/huge.png'));
});

test('files that are not images, extra images and refused downloads become notes, never silence', async () => {
  const slack = new FakeSlack();
  slack.files = { 'https://files/shot.png': png() };
  const pdf = { id: 'F2', name: 'spec.pdf', mimetype: 'application/pdf', pretty_type: 'PDF', url_private: 'https://files/spec.pdf' };
  const { images, notes } = await slackFiles(slack, [shot(), pdf, shot({ name: 'two.png' })], { max: 1 });
  assert.equal(images.length, 1);
  assert.match(notes[0], /spec\.pdf \(PDF\) is attached, but beckon passes on only images/);
  assert.match(notes[1], /two\.png is attached, but only the first 1 images/);

  const refused = await slackFiles(new FakeSlack(), [shot()]);
  assert.equal(refused.images.length, 0);
  assert.match(refused.notes[0], /needs the files:read scope.*do not guess/i);
});

test('a file Slack sends without its address is looked up first', async () => {
  const slack = new FakeSlack();
  slack.files = { 'https://files/shot.png': png() };
  slack.call = async (method, body) => {
    slack.calls.push({ method, body });
    return { ok: true, file: shot() };
  };
  const { images } = await slackFiles(slack, [{ id: 'F1', file_access: 'check_file_info' }]);
  assert.equal(images.length, 1);
  assert.equal(slack.calls[0].method, 'files.info');
});

test('the image limits keep a base64 image under 5 MB', () => {
  assert.ok(Math.ceil(IMAGE_MAX_BYTES / 3) * 4 <= 5 * 1024 ** 2);
});

test('withFiles: words first, notes after; an image alone still says something', () => {
  assert.equal(withFiles('fix this', { images: [{}] }), 'fix this');
  assert.equal(withFiles('', { images: [{}] }), 'See the attached image.');
  assert.equal(withFiles('', { images: [{}, {}] }), 'See the attached images.');
  assert.equal(withFiles('look', { notes: ['a.pdf is attached'] }), 'look\n\n(a.pdf is attached)');
  assert.equal(withFiles('', {}), '');
});

test('userMessage puts the images ahead of the words', () => {
  const m = JSON.parse(userMessage('what is this?', [{ mediaType: 'image/png', data: 'AAAA' }]));
  assert.deepEqual(m.message.content, [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    { type: 'text', text: 'what is this?' },
  ]);
  assert.deepEqual(JSON.parse(userMessage('hi')).message.content, [{ type: 'text', text: 'hi' }]);
});
