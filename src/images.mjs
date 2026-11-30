import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The images Claude reads, and the limits it reads them within: at most 5 MB each in base64,
// and at most 2000 pixels a side once a conversation holds many of them.
export const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
export const IMAGE_MAX_BYTES = 3.75 * 1024 ** 2;
export const IMAGE_MAX_SIDE = 2000;
export const MAX_IMAGES = 8;
const SHRINK_TO = 1568; // the size Claude scales larger images down to anyway
const SHRINK_FROM_MAX = 30 * 1024 ** 2;

// An image made to fit within `side` pixels, as a JPEG, with the `sips` that comes with macOS.
// Null elsewhere, or when it fails: the caller then takes Slack's own smaller copy.
export async function shrinkImage(bytes, side = SHRINK_TO, { platform = process.platform } = {}) {
  if (platform !== 'darwin') return null;
  const dir = await mkdtemp(join(tmpdir(), 'beckon-image-'));
  try {
    const src = join(dir, 'in');
    const out = join(dir, 'out.jpg');
    await writeFile(src, bytes);
    await new Promise((resolve, reject) => {
      execFile('/usr/bin/sips', ['-Z', String(side), '-s', 'format', 'jpeg', src, '--out', out], { timeout: 30_000 }, (e) => (e ? reject(e) : resolve()));
    });
    const small = await readFile(out);
    return small.length <= IMAGE_MAX_BYTES ? { type: 'image/jpeg', bytes: small } : null;
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// What people attached to Slack messages, for Claude: images as { name, mediaType, data }
// (base64), and a note for each file that does not reach it (not an image, too many, or not
// downloadable), so the agent says it did not see that file instead of guessing what it shows.
export async function slackFiles(slack, files, { shrink = shrinkImage, log = () => {}, max = MAX_IMAGES } = {}) {
  const images = [];
  const notes = [];
  for (let f of files ?? []) {
    // Files from other workspaces can come without their addresses until asked for.
    if (!f.url_private && f.id) {
      try {
        f = (await slack.call('files.info', { file: f.id })).file ?? f;
      } catch (e) {
        log(`Could not look up file ${f.id} in Slack: ${e.message}`);
      }
    }
    const name = f.name || f.title || 'a file';
    if (!/^image\//.test(f.mimetype ?? '')) {
      notes.push(`${name} (${f.pretty_type || f.filetype || 'a file'}) is attached, but beckon passes on only images, so you cannot open it. Say so if it matters.`);
      continue;
    }
    if (images.length >= max) {
      notes.push(`${name} is attached, but only the first ${max} images of a message reach you.`);
      continue;
    }
    try {
      const image = await fetchImage(slack, f, shrink);
      if (!image) throw new Error('Slack has no copy of it that Claude can read');
      images.push({ name, mediaType: image.type, data: image.bytes.toString('base64') });
    } catch (e) {
      log(`Could not download ${name} from Slack: ${e.message}`);
      notes.push(e.code === 'missing_scope'
        ? `${name} is attached, but beckon cannot download files yet: its Slack app needs the files:read scope. Say that you cannot see it and why, and do not guess what it shows.`
        : `${name} is attached, but beckon could not download it (${e.message}). Do not guess what it shows.`);
    }
  }
  return { images, notes };
}

async function fetchImage(slack, f, shrink) {
  if (typeof slack.download !== 'function') throw new Error('this beckon cannot download files');
  const original = f.url_private_download ?? f.url_private;
  const side = Math.max(f.original_w ?? 0, f.original_h ?? 0);
  const fits = IMAGE_TYPES.has(f.mimetype) && side > 0 && side <= IMAGE_MAX_SIDE && (f.size ?? 0) <= IMAGE_MAX_BYTES;
  if (original && fits) {
    const got = await slack.download(original, { maxBytes: IMAGE_MAX_BYTES });
    if (IMAGE_TYPES.has(got.type)) return got;
  }
  // Large (or an unknown size, or a type like HEIC): make it smaller here, else take Slack's copy.
  if (original && (f.size ?? 0) <= SHRINK_FROM_MAX) {
    const got = await slack.download(original, { maxBytes: SHRINK_FROM_MAX });
    if (IMAGE_TYPES.has(got.type) && got.bytes.length <= IMAGE_MAX_BYTES && side > 0 && side <= IMAGE_MAX_SIDE) return got;
    const small = await shrink(got.bytes);
    if (small) return small;
  }
  const thumb = f.thumb_1024 ?? f.thumb_960 ?? f.thumb_800 ?? f.thumb_720 ?? f.thumb_480;
  if (!thumb) return null;
  const got = await slack.download(thumb, { maxBytes: IMAGE_MAX_BYTES });
  return IMAGE_TYPES.has(got.type) ? got : null;
}

// A message's words with notes on its attachments; an image alone still makes a message.
export function withFiles(text, { images = [], notes = [] } = {}) {
  const words = text || (images.length ? (images.length === 1 ? 'See the attached image.' : 'See the attached images.') : '');
  return [words, ...notes.map((n) => `(${n})`)].filter(Boolean).join('\n\n');
}
