// The cut: trims and joins the chosen takes with ffmpeg, keeps their sound, and
// checks the file it delivered. A workprint is the same cut made early and
// small, with a held still wherever a shot has no take yet, so the whole film
// can be watched before any credits are spent on video.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { FlowError } from './errors.js';
import * as films from './film.js';

const INSTALL = 'Install it (macOS: brew install ffmpeg, Windows: winget install ffmpeg, Linux: sudo apt install ffmpeg) or set FLOW_MCP_FFMPEG to the ffmpeg binary.';
let found;

/** Paths of ffmpeg and ffprobe with the version line, or { ok: false, message }. */
export function findFfmpeg({ fresh = false } = {}) {
  if (found && !fresh) return found;
  const ffmpeg = process.env.FLOW_MCP_FFMPEG || 'ffmpeg';
  const ffprobe = process.env.FLOW_MCP_FFPROBE || (process.env.FLOW_MCP_FFMPEG ? path.join(path.dirname(ffmpeg), `ffprobe${path.extname(ffmpeg)}`) : 'ffprobe');
  const v = spawnSync(ffmpeg, ['-version'], { encoding: 'utf8' });
  const p = spawnSync(ffprobe, ['-version'], { encoding: 'utf8' });
  if (v.error || v.status !== 0) found = { ok: false, message: `ffmpeg was not found, and the cut needs it to trim and join takes. ${INSTALL}` };
  else if (p.error || p.status !== 0) found = { ok: false, message: `ffmpeg was found but ffprobe was not; both are needed. ${INSTALL}` };
  else found = { ok: true, ffmpeg, ffprobe, version: v.stdout.split('\n')[0].replace(/ Copyright.*$/, '') };
  return found;
}

function need() {
  const f = findFfmpeg();
  if (!f.ok) throw new FlowError('FFMPEG_NOT_FOUND', f.message);
  return f;
}

function exec(bin, args, { onLine } = {}) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d;
      if (onLine) for (const line of String(d).split('\n')) onLine(line);
    });
    child.stderr.on('data', (d) => {
      err = (err + d).slice(-20000);
    });
    child.on('error', (e) => resolve({ code: -1, out, err: String(e.message) }));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

/** Duration, size, frame rate and audio of a media file; null when ffprobe is missing or the file is unreadable. */
export async function probe(file) {
  const f = findFfmpeg();
  if (!f.ok) return null;
  const r = await exec(f.ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]);
  if (r.code !== 0) return null;
  const data = JSON.parse(r.out);
  const v = data.streams.find((s) => s.codec_type === 'video');
  const a = data.streams.find((s) => s.codec_type === 'audio');
  const [n, d] = (v?.r_frame_rate || '24/1').split('/').map(Number);
  const num = (x) => (x == null || Number.isNaN(Number(x)) ? null : Number(x));
  return {
    duration: num(v?.duration) ?? num(data.format?.duration),
    formatDuration: num(data.format?.duration),
    videoDuration: num(v?.duration),
    audioDuration: num(a?.duration),
    width: v?.width,
    height: v?.height,
    fps: d ? n / d : 24,
    hasAudio: !!a,
    colorSpace: v?.color_space,
    bytes: num(data.format?.size),
  };
}

const ms = (seconds) => Math.round(seconds * 1000) / 1000;
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

/** Frame size for an aspect ratio whose short side is `short` pixels. */
export function frameSize(aspect, short) {
  const [w, h] = aspect.split(':').map(Number);
  return w >= h ? { width: even((short * w) / h), height: even(short) } : { width: even(short), height: even((short * h) / w) };
}

/**
 * The cut as a list of segments, decided from the film file alone.
 * A shot contributes its chosen take between its trim points; in a workprint a
 * shot with only a still is held for its planned length. Shots with neither are skipped.
 */
export function planCut(dir, film, { workprint = false } = {}) {
  const segments = [];
  const skipped = [];
  film.shots.forEach((shot, i) => {
    const take = films.chosenTake(shot);
    const base = { shotId: shot.id, number: i + 1, title: shot.title };
    if (take) {
      segments.push({ ...base, source: 'take', file: films.abs(dir, take.file), in: shot.trim.in, out: shot.trim.out, takeDuration: take.duration });
    } else if (workprint && shot.still) {
      segments.push({ ...base, source: 'still', file: films.abs(dir, shot.still.file), in: 0, out: films.shotDuration(film, shot, { workprint: true }) });
    } else {
      skipped.push({ ...base, reason: shot.still && !workprint ? 'no take yet (a workprint would hold its still)' : shot.status === 'generating' ? 'still generating' : 'nothing generated yet' });
    }
  });
  return { segments, skipped };
}

function cropTo(aspect, size) {
  const [w, h] = aspect.split(':').map(Number);
  return `crop='min(iw,ih*${w}/${h})':'min(ih,iw*${h}/${w})',scale=${size.width}:${size.height}:flags=lanczos,setsar=1`;
}

let rendering = Promise.resolve();

/**
 * Renders the film. Returns the files written, the cut list, the delivery
 * checks and a review sheet of frames around every join. One render at a time.
 */
export function renderFilm(options) {
  const next = rendering.then(() => render(options), () => render(options));
  rendering = next.catch(() => {});
  return next;
}

async function render({ dir, workprint = false, variants = [], outputDir, onProgress = () => {} }) {
  const ff = need();
  const film = films.loadFilm(dir);
  const { segments, skipped } = planCut(dir, film, { workprint });
  if (!segments.length) {
    throw new FlowError(
      'NOTHING_TO_RENDER',
      workprint
        ? 'No shot has a still or a take yet, so there is nothing to put on the timeline.'
        : 'No shot has a chosen take yet. Generate clips first, or render a workprint (workprint: true) to watch the stills as a timed cut for free.',
    );
  }

  // Measure every source, so trims are real and the frame size fits the footage.
  for (const seg of segments) {
    if (!fs.existsSync(seg.file)) throw new FlowError('FILE_NOT_FOUND', `Shot ${seg.number} points at "${seg.file}", which is missing.`);
    if (seg.source === 'still') {
      seg.duration = seg.out;
      continue;
    }
    const info = await probe(seg.file);
    if (!info?.duration) throw new FlowError('RENDER_FAILED', `Could not read "${seg.file}" (shot ${seg.number}). It may be damaged; pick another take.`);
    Object.assign(seg, { hasAudio: info.hasAudio, fps: info.fps, height: Math.min(info.width, info.height), colorSpace: info.colorSpace });
    const end = Math.min(seg.out ?? info.duration, info.duration);
    seg.in = Math.min(seg.in, Math.max(0, end - 0.1));
    seg.out = end;
    seg.duration = end - seg.in;
    seg.room = info.duration - seg.in;
  }
  const takes = segments.filter((s) => s.source === 'take');
  const fps = Math.round(takes[0]?.fps || 24) || 24;
  // A cut can only fall between frames. Each segment is given a whole number of them, so the picture and the
  // sound of every shot are the same length and the cut list says where the joins really are.
  for (const seg of segments) {
    seg.frames = Math.max(1, Math.round(seg.duration * fps));
    if (seg.room != null) seg.frames = Math.max(1, Math.min(seg.frames, Math.floor(seg.room * fps + 0.01))); // never past the take's last frame
    seg.duration = seg.frames / fps;
    if (seg.source === 'take') seg.out = seg.in + seg.duration;
  }
  const short = workprint ? 540 : Math.max(720, Math.min(1080, Math.max(0, ...takes.map((s) => s.height || 0)) || 1080));
  const size = frameSize(film.aspectRatio, short);
  const bt601 = /smpte170m|bt470bg/.test(takes[0]?.colorSpace || '');
  const total = segments.reduce((n, s) => n + s.duration, 0);

  // Music tracks: each is a stretch of a file placed on the timeline, from the film's start or from a shot's first frame.
  const startOf = new Map();
  segments.reduce((t, seg) => (startOf.set(seg.shotId, t), t + seg.duration), 0);
  const tracks = [];
  const musicSkipped = [];
  for (const m of film.music) {
    const name = m.label || path.basename(m.file);
    const base = m.shotId ? startOf.get(m.shotId) : 0;
    if (base == null) {
      musicSkipped.push({ id: m.id, label: name, reason: 'the shot it is pinned to is not in this cut' });
      continue;
    }
    const file = films.abs(dir, m.file);
    if (!fs.existsSync(file)) throw new FlowError('FILE_NOT_FOUND', `Music track "${name}" points at "${file}", which is missing.`);
    const info = await probe(file);
    const length = info?.audioDuration ?? info?.formatDuration;
    if (!info?.hasAudio || !length) throw new FlowError('RENDER_FAILED', `Music track "${name}" has no sound that ffmpeg can read ("${file}").`);
    let at = base + m.at;
    let from = m.from;
    if (at < 0) {
      from -= at; // a track that starts before the film is cut at the film's first frame
      at = 0;
    }
    const play = Math.min((m.to ?? length) - from, length - from, total - at);
    if (play < 0.05) {
      musicSkipped.push({ id: m.id, label: name, reason: at >= total ? 'it starts after the film ends' : 'nothing of it falls inside the film' });
      continue;
    }
    tracks.push({ id: m.id, label: name, file, at, from, play, gain: m.gain, fadeIn: Math.min(m.fadeIn, play / 2), fadeOut: Math.min(m.fadeOut, play / 2), lowpass: m.lowpass });
  }

  // One ffmpeg run: normalise each segment, join them, and split the result into every aspect asked for.
  const inputs = [];
  const graph = [];
  segments.forEach((seg, i) => {
    const fit = `scale=${size.width}:${size.height}:force_original_aspect_ratio=decrease:flags=lanczos`;
    const pad = `pad=${size.width}:${size.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p,trim=end_frame=${seg.frames}`;
    const reach = (seg.duration + 0.5 / fps).toFixed(6); // read half a frame past the end; the trim above decides the length
    if (seg.source === 'still') {
      inputs.push('-loop', '1', '-framerate', String(fps), '-t', reach, '-i', seg.file);
      graph.push(`[${inputs.filter((x) => x === '-i').length - 1}:v]${fit}:out_color_matrix=${bt601 ? 'bt601' : 'bt709'}:out_range=tv,${pad}[v${i}]`);
    } else {
      inputs.push('-ss', String(seg.in), '-t', reach, '-i', seg.file);
      graph.push(`[${inputs.filter((x) => x === '-i').length - 1}:v]${fit},${pad},setpts=PTS-STARTPTS[v${i}]`);
    }
    const vIndex = inputs.filter((x) => x === '-i').length - 1;
    const fade = seg.duration > 0.2 ? `,afade=t=in:d=0.02,afade=t=out:st=${(seg.duration - 0.02).toFixed(3)}:d=0.02` : '';
    if (seg.hasAudio) {
      graph.push(`[${vIndex}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=${seg.duration.toFixed(6)},asetpts=PTS-STARTPTS${fade}[a${i}]`);
    } else {
      graph.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${seg.duration.toFixed(6)}[a${i}]`);
    }
  });
  const wanted = [film.aspectRatio, ...variants.filter((v) => v !== film.aspectRatio && /^\d+:\d+$/.test(v))].filter((v, i, all) => all.indexOf(v) === i);
  graph.push(`${segments.map((_, i) => `[v${i}][a${i}]`).join('')}concat=n=${segments.length}:v=1:a=1[vcat][ajoin]`);
  let mixed = '[ajoin]';
  if (tracks.length) {
    tracks.forEach((tr, i) => {
      inputs.push('-i', tr.file);
      const chain = [`[${inputs.filter((x) => x === '-i').length - 1}:a]atrim=${tr.from.toFixed(3)}:${(tr.from + tr.play).toFixed(3)}`, 'asetpts=PTS-STARTPTS', 'aresample=48000', 'aformat=sample_fmts=fltp:channel_layouts=stereo'];
      if (tr.lowpass) chain.push(`lowpass=f=${tr.lowpass}`);
      if (tr.fadeIn > 0) chain.push(`afade=t=in:d=${tr.fadeIn.toFixed(3)}`);
      if (tr.fadeOut > 0) chain.push(`afade=t=out:st=${(tr.play - tr.fadeOut).toFixed(3)}:d=${tr.fadeOut.toFixed(3)}`);
      chain.push(`volume=${tr.gain}`, `adelay=${Math.round(tr.at * 1000)}:all=1`);
      graph.push(`${chain.join(',')}[m${i}]`);
    });
    // normalize=0 keeps every layer at the level it was given instead of turning all of them down as tracks are added.
    graph.push(`[ajoin]volume=${film.mix.shots}[shots]`, `[shots]${tracks.map((_, i) => `[m${i}]`).join('')}amix=inputs=${tracks.length + 1}:normalize=0:duration=first[amixed]`);
    mixed = '[amixed]';
  }
  // Generated clips often peak at full scale; a limiter leaves the mix alone and gives the delivered file headroom.
  graph.push(`${mixed}alimiter=limit=0.8:level=false:attack=5:release=60,aresample=48000[acat]`);
  graph.push(`[vcat]split=${wanted.length}${wanted.map((_, i) => `[vs${i}]`).join('')}`);
  graph.push(`[acat]asplit=${wanted.length}${wanted.map((_, i) => `[as${i}]`).join('')}`);

  const outDir = path.resolve(outputDir || path.join(dir, films.EXPORTS_DIR));
  fs.mkdirSync(outDir, { recursive: true });
  const kind = workprint ? 'workprint' : 'cut';
  const taken = fs.readdirSync(outDir).map((n) => Number(n.match(new RegExp(`-${kind}-(\\d+)`))?.[1] || 0));
  const serial = String(Math.max(0, ...taken) + 1).padStart(2, '0');
  const stem = `${film.id}-${kind}-${serial}`;
  const outputs = [];
  wanted.forEach((aspect, i) => {
    const out = aspect === film.aspectRatio ? size : frameSize(aspect, short);
    const file = path.join(outDir, `${stem}-${aspect.replace(':', 'x')}.mp4`);
    if (aspect === film.aspectRatio) graph.push(`[vs${i}]null[vo${i}]`);
    else graph.push(`[vs${i}]${cropTo(aspect, out)}[vo${i}]`);
    outputs.push({ aspect, file, width: out.width, height: out.height });
  });

  const args = ['-hide_banner', '-nostdin', '-y', '-v', 'error', ...inputs, '-filter_complex', graph.join(';')];
  outputs.forEach((o, i) => {
    args.push(
      '-map', `[vo${i}]`, '-map', `[as${i}]`,
      '-c:v', 'libx264', '-preset', workprint ? 'veryfast' : 'medium', '-crf', workprint ? '24' : '18', '-pix_fmt', 'yuv420p',
      '-colorspace', bt601 ? 'smpte170m' : 'bt709',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
      '-t', total.toFixed(6), '-movflags', '+faststart', o.file,
    );
  });
  args.push('-progress', 'pipe:1', '-nostats');
  onProgress({ progress: 0, note: 'Encoding' });
  const run = await exec(ff.ffmpeg, args, {
    onLine: (line) => {
      const m = line.match(/^out_time_us=(\d+)/);
      if (m) onProgress({ progress: Math.min(99, Math.round((Number(m[1]) / 1e6 / total) * 100)), note: 'Encoding' });
    },
  });
  if (run.code !== 0) {
    for (const o of outputs) fs.rmSync(o.file, { force: true });
    throw new FlowError('RENDER_FAILED', `ffmpeg could not render the cut: ${run.err.trim().split('\n').slice(-3).join(' | ') || `exit code ${run.code}`}`);
  }

  onProgress({ progress: 99, note: 'Checking the delivered file' });
  const main = outputs[0];
  const cuts = [];
  let t = 0;
  for (const seg of segments) {
    cuts.push({ shotId: seg.shotId, number: seg.number, title: seg.title, source: seg.source, in: ms(seg.in), out: ms(seg.out), duration: ms(seg.duration), frames: seg.frames, startsAt: ms(t) });
    t += seg.duration;
  }
  const checks = await checkDelivery(main.file, { expected: total, fps });
  const sheet = await reviewSheet(main.file, { cuts, fps, total }).catch(() => null);
  for (const o of outputs) o.bytes = fs.statSync(o.file).size;

  const render = {
    id: `${kind}-${serial}`,
    kind,
    at: new Date().toISOString(),
    duration: Math.round(total * 1000) / 1000,
    fps,
    files: outputs.map((o) => ({ aspect: o.aspect, path: o.file, width: o.width, height: o.height, bytes: o.bytes })),
    cuts,
    skipped,
    music: tracks.map((tr) => ({ id: tr.id, label: tr.label, startsAt: ms(tr.at), endsAt: ms(tr.at + tr.play), from: ms(tr.from), gain: tr.gain, lowpass: tr.lowpass || undefined })),
    musicSkipped: musicSkipped.length ? musicSkipped : undefined,
    shotsGain: tracks.length ? film.mix.shots : undefined,
    checks: checks.list,
    ok: checks.list.every((c) => c.ok),
    sheet,
    sound: 'Levels and sync were measured on the delivered file. Nobody listened to it: how the sound feels and balances is unchecked until a person plays it.',
  };
  films.addRender(dir, render);
  onProgress({ progress: 100, note: 'Done' });
  return render;
}

/** Step 5 of a careful delivery: measure the file that was actually written, not the sources. */
export async function checkDelivery(file, { expected, fps = 24 }) {
  const ff = need();
  const list = [];
  const decode = await exec(ff.ffmpeg, ['-v', 'error', '-xerror', '-i', file, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-']);
  list.push({ name: 'Decodes cleanly', ok: decode.code === 0 && !decode.err.trim(), detail: decode.code === 0 && !decode.err.trim() ? 'every frame and sample decoded' : decode.err.trim().split('\n')[0] || `exit code ${decode.code}` });

  const info = await probe(file);
  const length = info?.formatDuration ?? 0;
  const slack = Math.max(0.12, 3 / fps);
  list.push({ name: 'Length', ok: Math.abs(length - expected) <= slack, detail: `${length.toFixed(2)}s delivered, ${expected.toFixed(2)}s planned` });

  const drift = info?.videoDuration != null && info?.audioDuration != null ? Math.abs(info.videoDuration - info.audioDuration) : null;
  list.push({ name: 'Picture and sound line up', ok: drift != null && drift <= 0.1, detail: drift == null ? 'could not read both streams' : `streams end ${Math.round(drift * 1000)} ms apart` });

  const loud = await exec(ff.ffmpeg, ['-hide_banner', '-nostats', '-i', file, '-map', '0:a:0', '-af', 'ebur128=peak=true', '-f', 'null', '-']);
  const tail = loud.err.slice(loud.err.lastIndexOf('Summary:'));
  const lufs = Number(tail.match(/I:\s+(-?[\d.]+|-inf) LUFS/)?.[1]);
  const peak = Number(tail.match(/Peak:\s+(-?[\d.]+|-inf) dBFS/)?.[1]);
  const silent = !Number.isFinite(lufs) || lufs <= -69;
  list.push({
    name: 'Sound has headroom',
    ok: silent || (Number.isFinite(peak) && peak <= -1),
    detail: silent ? 'the track is silent' : `true peak ${peak.toFixed(1)} dBFS, loudness ${lufs.toFixed(1)} LUFS${peak > -1 ? '; peaks above -1 dBFS can clip on playback' : ''}`,
  });
  return { list, loudness: Number.isFinite(lufs) ? lufs : null, truePeak: Number.isFinite(peak) ? peak : null };
}

/**
 * Frames decoded from the delivered file at the places films break: the first
 * frame, both sides of every join, and the last frame, tiled into one image.
 */
export async function reviewSheet(file, { cuts, fps, total }) {
  const ff = need();
  const frames = [{ label: `First frame (shot ${cuts[0].number})`, t: 0 }];
  for (let i = 1; i < cuts.length; i++) {
    const at = cuts[i].startsAt;
    frames.push({ label: `End of shot ${cuts[i - 1].number}`, t: Math.max(0, at - 2 / fps) });
    frames.push({ label: `Start of shot ${cuts[i].number}`, t: at + 1 / fps });
  }
  frames.push({ label: `Last frame (shot ${cuts.at(-1).number})`, t: Math.max(0, total - 2 / fps) });
  const numbers = [...new Set(frames.map((f) => Math.round(f.t * fps)))];
  const cols = Math.min(4, numbers.length);
  const sheet = file.replace(/-\d+x\d+\.mp4$/, '-review.jpg');
  const select = numbers.map((n) => `eq(n\\,${n})`).join('+');
  const r = await exec(ff.ffmpeg, ['-hide_banner', '-nostdin', '-y', '-v', 'error', '-i', file, '-vf', `select='${select}',scale=480:-2,tile=${cols}x${Math.ceil(numbers.length / cols)}:padding=6:margin=6:color=0x101012`, '-frames:v', '1', '-fps_mode', 'vfr', '-q:v', '3', sheet]);
  if (r.code !== 0 || !fs.existsSync(sheet)) return null;
  return { path: sheet, columns: cols, frames: frames.map((f) => ({ label: f.label, at: Math.round(f.t * 100) / 100 })), note: 'Read left to right, top to bottom. Look at each pair around a join: does the cut read, does anything jump?' };
}

/**
 * A track described for someone who cannot hear it: level and bass level over time, where it gets suddenly
 * louder (entries, drops, hits), where it goes quiet, an estimated tempo, and a picture (spectrogram over waveform).
 */
export async function audioMap(file, { step = 0.5, from = 0, to = null, pictureDir = null } = {}) {
  const ff = need();
  if (!path.isAbsolute(file) || !fs.existsSync(file)) throw new FlowError('FILE_NOT_FOUND', `"${file}" must be an absolute path to an existing audio or video file.`);
  const info = await probe(file);
  if (!info?.hasAudio) throw new FlowError('BAD_INPUT', `"${path.basename(file)}" has no sound that ffmpeg can read.`);
  const RATE = 8000;
  const pcm = await new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-nostdin', '-v', 'error', '-ss', String(from), ...(to != null ? ['-t', String(Math.max(0.1, to - from))] : []), '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-'];
    const child = spawn(ff.ffmpeg, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    child.stdout.on('data', (d) => chunks.push(d));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new FlowError('RENDER_FAILED', `ffmpeg could not decode "${path.basename(file)}".`))));
  });
  const n = Math.floor(pcm.length / 2);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = pcm.readInt16LE(i * 2) / 32768;
  const low = new Float32Array(n); // what is under about 120 Hz: kick and bass
  const k = Math.exp((-2 * Math.PI * 120) / RATE);
  for (let i = 0, y = 0; i < n; i++) low[i] = y = (1 - k) * x[i] + k * y;
  const db = (v) => Math.round(Math.max(-90, 20 * Math.log10(Math.max(v, 1e-9))) * 10) / 10;
  const rms = (arr, a, b) => {
    let sum = 0;
    for (let i = a; i < b; i++) sum += arr[i] * arr[i];
    return Math.sqrt(sum / Math.max(1, b - a));
  };

  const win = Math.max(1, Math.round(step * RATE));
  const levels = [];
  for (let i = 0; i + win <= n; i += win) levels.push({ t: ms(from + i / RATE), level: db(rms(x, i, i + win)), bass: db(rms(low, i, i + win)) });

  // Sudden entries: the level over 0.25 s against the second before it, measured every 50 ms.
  const hop = Math.round(0.05 * RATE);
  const short = Math.round(0.25 * RATE);
  const back = RATE;
  const jumps = [];
  for (let i = back; i + short <= n; i += hop) {
    const now = db(rms(x, i, i + short));
    const before = db(rms(x, i - back, i));
    if (now > -30 && now - before >= 5) jumps.push({ t: ms(from + i / RATE), rise: Math.round((now - before) * 10) / 10, level: now });
  }
  const entries = [];
  for (const j of jumps) {
    const last = entries.at(-1);
    if (last && j.t - last.t < 1) {
      if (j.rise > last.rise) Object.assign(last, j);
    } else entries.push({ ...j });
  }
  const quiet = [];
  for (const l of levels) {
    const last = quiet.at(-1);
    if (l.level < -30) {
      if (last && Math.abs(last.to - l.t) < 1e-6) last.to = ms(l.t + step);
      else quiet.push({ from: l.t, to: ms(l.t + step) });
    }
  }

  // Tempo: the beat period at which the onset curve best repeats.
  const frame = Math.round(0.01 * RATE);
  const env = [];
  for (let i = 0; i + frame <= n; i += frame) env.push(rms(x, i, i + frame));
  const onset = env.map((v, i) => Math.max(0, v - (env[i - 1] ?? v)));
  let bpm = null;
  let best = 0;
  for (let b = 70; b <= 180; b += 0.5) {
    const lag = 6000 / b; // in 10 ms frames
    let score = 0;
    for (let i = 0; i + lag * 4 < onset.length; i++) score += onset[i] * (onset[Math.round(i + lag)] + 0.5 * onset[Math.round(i + lag * 2)] + 0.25 * onset[Math.round(i + lag * 4)]);
    if (score > best) [best, bpm] = [score, b];
  }

  let picture = null;
  if (pictureDir) {
    fs.mkdirSync(pictureDir, { recursive: true });
    picture = path.join(pictureDir, `${path.basename(file, path.extname(file)).replace(/[^\w.-]+/g, '_')}-map.jpg`);
    const r = await exec(ff.ffmpeg, ['-hide_banner', '-nostdin', '-y', '-v', 'error', '-ss', String(from), ...(to != null ? ['-t', String(Math.max(0.1, to - from))] : []), '-i', file, '-filter_complex', '[0:a:0]asplit[a][b];[a]showspectrumpic=s=1800x420:legend=0:scale=log:fscale=log:start=30:stop=16000,format=rgb24[s];[b]showwavespic=s=1800x180:colors=white:split_channels=0,format=rgb24[w];[s][w]vstack', '-frames:v', '1', '-q:v', '3', picture]);
    if (r.code !== 0) picture = null;
  }
  const length = n / RATE;
  return {
    file,
    from: ms(from),
    to: ms(from + length),
    seconds: ms(length),
    estimatedBpm: bpm,
    beatSeconds: bpm ? ms(60 / bpm) : null,
    entries: entries.sort((a, b) => b.rise - a.rise).slice(0, 12).sort((a, b) => a.t - b.t),
    quiet,
    levels,
    picture,
    pictureNote: picture ? `Time runs left to right across ${ms(length)} seconds. Top: pitch (low at the bottom); bright columns are drum hits, an empty band is a break. Bottom: loudness.` : undefined,
    note: 'Measured, not heard. "entries" are moments the level jumps at least 5 dB above the second before (a beat coming in, a drop, a hit); "bass" is the level under about 120 Hz. The tempo is an estimate and can be half or double the real one. Use step 0.05 on a short from-to range to place a cut to the frame.',
  };
}
