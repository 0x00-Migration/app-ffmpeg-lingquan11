import { mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import { randomUUID } from 'node:crypto';

const jobs = new Map();
const limit = 512 * 1024 * 1024;
const storage = join(process.env.ACDE_APP_DATA ?? join(import.meta.dir, '.ffmpeg-data'), 'jobs');
const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
const probeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
const binCandidates = [join(import.meta.dir, '..', 'web', 'bin'), join(import.meta.dir, 'public', 'bin'), join(import.meta.dir, 'vendor', 'ffmpeg')];
const binDir = binCandidates.find(dir => existsSync(join(dir, exeName))) ?? binCandidates[0];
const ffmpeg = process.env.FFMPEG_PATH || join(binDir, exeName);
const ffprobe = process.env.FFPROBE_PATH || join(binDir, probeName);

function json(data, init = {}) { return Response.json(data, { headers: { 'Cache-Control': 'no-store' }, ...init }); }
function safeName(name) { return (name || 'input video').replace(/[^\w. -]/g, '_').slice(0, 80); }
function number(value, fallback = 0) { const n = Number(value); return Number.isFinite(n) ? n : fallback; }

async function spawn(command, args) {
  const child = Bun.spawn([command, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const stdout = await new Response(child.stdout).text();
  const stderr = await new Response(child.stderr).text();
  const code = await child.exited;
  return { code, stdout, stderr };
}

function formatDuration(value) { if (!value) return '—'; const total = Math.round(value); return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`; }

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

function mimeFor(ext) { return { mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mp3: 'audio/mpeg' }[ext] || 'application/octet-stream'; }
function outputExt(operation, format) { return operation === 'extract' ? 'mp3' : format || 'mp4'; }

function codecArgs(format) {
  if (format === 'webm') return ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '32', '-deadline', 'good', '-c:a', 'libopus'];
  return ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'];
}

function buildArgs(job, source, output) {
  const args = ['-hide_banner', '-y'];
  if (job.operation === 'clip') {
    args.push('-ss', String(job.start), '-i', source, '-t', String(job.end - job.start), ...codecArgs(job.format));
  } else if (job.operation === 'extract') {
    args.push('-i', source, '-vn', '-c:a', 'libmp3lame', '-q:a', '2');
  } else {
    args.push('-i', source, ...codecArgs(job.format));
    if (job.format === 'mp4') args.push('-movflags', '+faststart');
  }
  args.push('-progress', 'pipe:1', '-nostats', output);
  return args;
}

async function runJob(job, source, output) {
  try {
    const total = job.operation === 'clip' ? job.end - job.start : job.meta?.duration || 0;
    const child = Bun.spawn([ffmpeg, ...buildArgs(job, source, output)], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const stderrPromise = new Response(child.stderr).text();
    const stream = child.stdout.pipeThrough(new TextDecoderStream());
    let pending = '';
    for await (const chunk of stream) {
      const lines = (pending + chunk).split(/\r?\n/);
      pending = lines.pop() || '';
      for (const line of lines) {
        const match = /^out_time_ms=(\d+)/.exec(line);
        if (match && total > 0) job.progress = Math.min(99, Math.floor(Number(match[1]) / 1e6 / total * 100));
      }
    }
    const stderr = await stderrPromise;
    const code = await child.exited;
    if (code !== 0 || !(await Bun.file(output).exists())) throw new Error(stderr.trim().split('\n').at(-1) || 'ffmpeg 转码失败');
    job.progress = 100;
    job.state = 'done';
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
  if (request.method === 'GET' && url.pathname === '/') return new Response(Bun.file(join(import.meta.dir, 'index.html')), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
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
      const ext = outputExt(operation, format);
      const base = safeName(request.headers.get('x-file-name') || 'video').replace(/\.[^.]*$/, '');
      const job = { id, state: 'running', progress: 0, operation, format, start, end, meta, mime: mimeFor(ext), outputName: `${base}.${ext}`, error: null };
      const output = join(directory, 'result.' + ext);
      jobs.set(id, job); void runJob(job, source, output); return json({ id }, { status: 202 });
    } catch (error) { await rm(join(storage, id), { recursive: true, force: true }).catch(() => {}); return json({ error: error.message }, { status: 400 }); }
  }
  const status = /^\/api\/jobs\/([a-f0-9-]+)$/.exec(url.pathname);
  if (request.method === 'GET' && status && jobs.has(status[1])) { const j = jobs.get(status[1]); return json({ id: j.id, state: j.state, progress: j.progress, operation: j.operation, format: j.format, outputName: j.outputName, error: j.error }); }
  const result = /^\/result\/([a-f0-9-]+)$/.exec(url.pathname);
  if (request.method === 'GET' && result && jobs.get(result[1])?.state === 'done') {
    const job = jobs.get(result[1]); const ext = outputExt(job.operation, job.format); const file = Bun.file(join(storage, result[1], 'result.' + ext));
    return new Response(file, { headers: { 'Content-Type': job.mime, 'Content-Disposition': `inline; filename="${job.outputName}"`, 'X-Content-Type-Options': 'nosniff' } });
  }
  return new Response('找不到资源', { status: 404 });
} };
