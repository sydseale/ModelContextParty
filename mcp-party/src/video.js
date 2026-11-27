// watch_video: download a video/audio URL with yt-dlp, then have a headless Gemini actually
// watch/listen to the local file (agy's read_file is multimodal) and answer a question.
//
// Env: PARTY_YTDLP_BIN (default yt-dlp), PARTY_VIDEO_MAX_S (max duration, default 3600),
//      PARTY_VIDEO_MAX_MB (max file size, default 300).

import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { askPeer } from './peers.js';

function run(cmd, argv, { timeout_s = 600, signal } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { if (err.length < 64 * 1024) err += d; });
    const kill = () => child.kill('SIGTERM');
    const t = setTimeout(kill, timeout_s * 1000);
    signal?.addEventListener('abort', kill, { once: true });
    child.on('error', (e) => { clearTimeout(t); signal?.removeEventListener('abort', kill); resolve({ code: -1, out, err: e.message }); });
    child.on('close', (code) => {
      clearTimeout(t);
      signal?.removeEventListener('abort', kill);
      resolve({ code, out, err });
    });
  });
}

export async function download(url, { mode = 'video', signal } = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`not a URL: ${url}`);
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('only http(s) URLs are allowed');
  const maxS = Number(process.env.PARTY_VIDEO_MAX_S || 3600);
  const maxMB = Number(process.env.PARTY_VIDEO_MAX_MB || 300);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mcp-party-video-'));
  const format = mode === 'audio'
    ? 'ba[ext=m4a]/ba/w*'
    // small but legible: <=360p video merged with audio (ffmpeg), else any combined stream
    : 'bv*[height<=360][ext=mp4]+ba[ext=m4a]/bv*[height<=360]+ba/b[height<=360]/w*+ba/w';
  const res = await run(process.env.PARTY_YTDLP_BIN || 'yt-dlp', [
    '--no-playlist', '--no-progress', '--no-warnings',
    '-f', format,
    ...(mode === 'audio' ? [] : ['--merge-output-format', 'mp4']),
    '--max-filesize', `${maxMB}M`,
    '--match-filter', `duration <=? ${maxS}`,
    '-o', path.join(dir, 'media.%(ext)s'),
    '--print', 'after_move:%(.{filepath,title,channel,duration,webpage_url})j',
    '--', url,
  ], { signal });
  const line = res.out.trim().split('\n').filter((l) => l.startsWith('{')).pop();
  if (res.code !== 0 || !line) {
    await fsp.rm(dir, { recursive: true, force: true });
    throw new Error(`yt-dlp failed (exit ${res.code}): ${res.err.trim().slice(-1500) || 'no output (filtered by duration/size?)'}`);
  }
  return { dir, ...JSON.parse(line) };
}

export async function watchVideo({ url, question, mode = 'video', timeout_s = 600, signal }) {
  const media = await download(url, { mode, signal });
  try {
    const q = question?.trim() || 'Summarize this video: key points as bullets, notable quotes, and any concrete facts/numbers mentioned.';
    const prompt = [
      `A ${mode === 'audio' ? 'audio track' : 'video'} has been downloaded to the local file:`,
      `  ${media.filepath}`,
      `Source: ${media.webpage_url ?? url} | title: ${media.title ?? '?'} | channel: ${media.channel ?? '?'} | duration_s: ${media.duration ?? '?'}`,
      '',
      'Use your read_file tool on that exact path to actually watch/listen to it. Do NOT use web search and do not rely on prior knowledge; base your answer only on the media.',
      'Do not create or modify any files.',
      '',
      `Task: ${q}`,
      '',
      'End with one line "MECHANISM: ..." stating honestly how you accessed the content.',
    ].join('\n');
    const r = await askPeer({ peer: 'gemini', prompt, timeout_s, cwd: media.dir, add_dirs: [media.dir], signal });
    return { ...r, media: { title: media.title, channel: media.channel, duration_s: media.duration, url: media.webpage_url ?? url, mode } };
  } finally {
    await fsp.rm(media.dir, { recursive: true, force: true });
  }
}
