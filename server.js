import { mkdir, rm } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import page from './page.js';

const jobs = new Map();
const limit = 512 * 1024 * 1024;
const storage = join(process.env.ACDE_APP_DATA ?? join(import.meta.dir, '.ffmpeg-data'), 'jobs');
const bundled = join(import.meta.dir, 'vendor', 'ffmpeg');
const ffmpeg = process.env.FFMPEG_PATH || join(bundled, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const ffprobe = process.env.FFPROBE_PATH || join(bundled, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');

function json(data, init = {}) { return Response.json(data, { headers: { 'Cache-Control': 'no-store' }, ...init }); }
function safeName(name) { return (name || 'input video').replace(/[^\w. -]/g, '_').slice(0, 80); }
function number(value, fallback = 0) { const n = Number(value); return Number.isFinite(n) ? n : fallback; }

async function spawn(command, args, options = {}) {
  const child = Bun.spawn([command, ...args], { stdin: options.stdin ?? 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const stdout = await new Response(child.stdout).text();
  const stderr = await new Response(child.stderr).text();
  const code = await child.exited;
  return { code, stdout, stderr };
}

async function probe(input) {
  const result = await spawn(ffprobe, ['-v', 'error', '-show_entries', 'format=duration:stream=index,codec_type,codec_name,width,height', '-of', 'json', input]);
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'ffprobe 读取失败');
  const data = JSON.parse(result.stdout);
  const video = data.streams?.find(stream => stream.codec_type === 'video');
  const audio = data.streams?.find(stream => stream.codec_type === 'audio');
  return {
    duration: number(data.format?.duration),
    durationText: formatDuration(number(data.format?.duration)),
    width: video?.width ?? null,
    height: video?.height ?? null,
    resolution: video?.width && video?.height ? `${video.width} × ${video.height}` : '—',
    videoCodec: video?.codec_name ?? '—',
    audioCodec: audio?.codec_name ?? '—',
    codec: [video?.codec_name, audio?.codec_name].filter(Boolean).join(' / ') || '—',
  };
}
function formatDuration(value) { if (!value) return '—'; const total = Math.round(value); return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`; }
function mimeFor(ext) { return { mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mp3: 'audio/mpeg' }[ext] || 'application/octet-stream'; }
function outputExt(operation, format) { return operation === 'extract' ? 'mp3' : format || 'mp4'; }

async function runJob(job, source, output, operation, format, start, end) {
  try {
    const duration = job.meta?.duration || 0;
    let args;
    if (operation === 'convert') {
      args = ['-y', '-i', source, '-progress', 'pipe:1', '-nostats', '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', output];
    } else if (operation === 'clip') {
      args = ['-y', '-ss', String(start), '-to', String(end), '-i', source, '-progress', 'pipe:1', '-nostats', '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', output];
    } else {
      args = ['-y', '-i', source, '-progress', 'pipe:1', '-nostats', '-vn', '-c:a', 'libmp3lame', '-q:a', '2', output];
    }
    const child = Bun.spawn([ffmpeg, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const stderrPromise = new Response(child.stderr).text();
    const stream = child.stdout.pipeThrough(new TextDecoderStream());
    let pending = '';
    for await (const chunk of stream) {
      const lines = (pending + chunk).split(/\r?\n/);
      pending = lines.pop() || '';
      for (const line of lines) {
        const match = /^out_time_ms=(\d+)/.exec(line);
        if (match && duration) job.progress = Math.max(job.progress, Math.min(99, Math.round(Number(match[1]) / 1000000 / duration * 100)));
      }
    }
    const stderr = await stderrPromise;
    const code = await child.exited;
    if (code !== 0 || !(await Bun.file(output).exists())) throw new Error(stderr.trim().split('\n').at(-1) || 'ffmpeg 转码失败');
    Object.assign(job, { state: 'done', progress: 100, result: `/result/${job.id}`, outputName: safeName(job.inputName) + '.' + outputExt(operation, format), mime: mimeFor(outputExt(operation, format)) });
  } catch (error) {
    job.state = 'failed'; job.error = error.message;
  } finally { await rm(source, { force: true }).catch(() => {}); }
}

async function saveUpload(request, id) {
  const input = await request.arrayBuffer();
  if (!input.byteLength || input.byteLength > limit) throw new Error('请选择不超过 512 MiB 的非空视频文件');
  const directory = join(storage, id); await mkdir(directory, { recursive: true });
  const source = join(directory, 'input' + (extname(request.headers.get('x-file-name') || '') || '.bin'));
  await Bun.write(source, input); return { directory, source };
}

export default { async fetch(request) {
  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname === '/') return new Response(page, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  if (request.method === 'POST' && url.pathname === '/api/probe') {
    const id = randomUUID();
    try { const { source } = await saveUpload(request, id); const metadata = await probe(source); await rm(join(storage, id), { recursive: true, force: true }); return json(metadata); }
    catch (error) { await rm(join(storage, id), { recursive: true, force: true }).catch(() => {}); return json({ error: error.message }, { status: 400 }); }
  }
  if (request.method === 'POST' && url.pathname === '/api/jobs') {
    const id = randomUUID(); const operation = request.headers.get('x-operation') || 'convert'; const format = request.headers.get('x-format') || 'mp4';
    try {
      const { directory, source } = await saveUpload(request, id); const metaHeader = request.headers.get('x-meta'); const meta = metaHeader ? JSON.parse(metaHeader) : {};
      const start = number(request.headers.get('x-start')); const end = number(request.headers.get('x-end'), meta.duration);
      if (operation === 'clip' && (start < 0 || end <= start || (meta.duration && end > meta.duration + 0.1))) throw new Error('剪辑起止时间无效');
      const output = join(directory, 'result.' + outputExt(operation, format)); const job = { id, state: 'running', progress: 0, operation, format, inputName: request.headers.get('x-file-name') || 'video', meta, error: null };
      jobs.set(id, job); void runJob(job, source, output, operation, format, start, end); return json({ id }, { status: 202 });
    } catch (error) { await rm(join(storage, id), { recursive: true, force: true }).catch(() => {}); return json({ error: error.message }, { status: 400 }); }
  }
  const status = /^\/api\/jobs\/([a-f0-9-]+)$/.exec(url.pathname);
  if (request.method === 'GET' && status && jobs.has(status[1])) return json(jobs.get(status[1]));
  const result = /^\/result\/([a-f0-9-]+)$/.exec(url.pathname);
  if (request.method === 'GET' && result && jobs.get(result[1])?.state === 'done') {
    const job = jobs.get(result[1]); const ext = outputExt(job.operation, job.format); const file = Bun.file(join(storage, result[1], 'result.' + ext));
    return new Response(file, { headers: { 'Content-Type': job.mime, 'Content-Disposition': `inline; filename="${job.outputName}"`, 'X-Content-Type-Options': 'nosniff' } });
  }
  return new Response('找不到资源', { status: 404 });
} };