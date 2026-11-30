// musicbox sing: render a score's sung lines (its lyrics) to audio clips in NAME.vocals/, next to
// the score, with a vocals.json the player reads. Only lines that changed are rendered again.
//
// The rendering runs in Python (bin/sing.py) with onnxruntime, in an environment of its own in
// the cache folder ($MUSICBOX_CACHE, else $XDG_CACHE_HOME/musicbox or ~/.cache/musicbox). The
// first run creates it and downloads the voicebank, the vocoder and the pronouncing dictionary,
// about 600 MB. With an NVIDIA GPU it renders on the GPU, otherwise on the CPU.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '../src/score.js';
import { sungParts, vocalsDir, clipFile } from '../src/vocals.js';

export const CREDITS = [
  'Vocals: Hoshino Hanami -LoveSong- AI for DiffSinger by Lotte V (https://lottev.moe), CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/)',
  'Vocoder: Potluck Vocoder by tigermeat (https://github.com/mrtigermeat/potluck-vocoder), under its licence: https://github.com/mrtigermeat/potluck-vocoder/blob/main/LICENSE'
];
const VOICE = 'Hoshino Hanami -LoveSong- AI for DiffSinger, beta 2, with the Potluck vocoder v100';
const here = dirname(fileURLToPath(import.meta.url));

export function cacheDir() {
  if (process.env.MUSICBOX_CACHE) return process.env.MUSICBOX_CACHE;
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'musicbox');
}

export function readManifest(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'vocals.json'), 'utf8')); } catch { return null; }
}

/** The sung lines of `song` that need rendering, given the clips already in `dir`. */
export function plan(song, dir, force = false) {
  const parts = sungParts(song);
  const old = new Map(((readManifest(dir) || {}).clips || []).map(c => [c.key, c]));
  const todo = [], keep = [];
  for (const p of parts) {
    const c = old.get(p.key);
    if (!force && c && c.hash === p.hash && existsSync(join(dir, c.file))) keep.push(c);
    else todo.push(p);
  }
  return { parts, todo, keep, old };
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, Object.assign({ stdio: 'inherit' }, opts));
  if (r.error) throw r.error;
  return r;
}

// A Python environment with onnxruntime, numpy, pyyaml and soundfile, made once.
function python(cache, cpu) {
  const venv = join(cache, 'sing-venv');
  const py = join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const stamp = join(venv, 'musicbox.json');
  if (existsSync(stamp)) return py;
  const sys = ['python3', 'python'].find(p => { try { return spawnSync(p, ['-c', 'import sys, venv; sys.exit(sys.version_info < (3, 9))']).status === 0; } catch { return false; } });
  if (!sys) throw new Error('musicbox sing needs Python 3.9 or later, with its venv module (on Debian and Ubuntu: apt install python3-venv).');
  let gpu = false;
  if (!cpu) try { gpu = spawnSync('nvidia-smi', ['-L']).status === 0; } catch { /* no NVIDIA driver */ }
  console.error(`Setting up the singing environment in ${venv} (${gpu ? 'GPU' : 'CPU'}). This happens once.`);
  mkdirSync(cache, { recursive: true });
  if (run(sys, ['-m', 'venv', venv]).status !== 0) throw new Error(`Could not create a Python environment in ${venv}.`);
  const pkgs = [gpu ? 'onnxruntime-gpu[cuda,cudnn]' : 'onnxruntime', 'numpy', 'pyyaml', 'soundfile'];
  if (run(py, ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', ...pkgs]).status !== 0) {
    rmSync(venv, { recursive: true, force: true });
    throw new Error('Could not install the Python packages musicbox sing needs (see above).');
  }
  writeFileSync(stamp, JSON.stringify({ gpu, packages: pkgs }) + '\n');
  return py;
}

/**
 * Render the sung lines of the score in `file` that aren't rendered yet or have changed.
 * Returns the process exit code.
 */
export function sing(file, opts = {}) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) { console.error(`${file}: can't read: ${e.message}`); return 1; }
  const song = compile(text);
  if (song.errors.length) {
    for (const e of song.errors) console.error(`${file}:${e.line}: error: ${e.msg}`);
    console.error('Not singing: fix the errors first (musicbox check shows them all).');
    return 1;
  }
  const dir = vocalsDir(file);
  const { parts, todo, keep, old } = plan(song, dir, opts.force);
  if (!parts.length) { console.log(`${file}: no lyrics, so nothing to sing.`); return 0; }
  const done = new Map(keep.map(c => [c.key, c]));
  let failed = false;
  if (todo.length) {
    console.error(`Singing ${todo.length} of ${parts.length} sung line${parts.length === 1 ? '' : 's'}: ${todo.map(p => p.key).join(', ')}`);
    const cache = cacheDir();
    let py;
    try { py = python(cache, opts.cpu); } catch (e) { console.error(e.message); return 1; }
    const work = mkdtempSync(join(tmpdir(), 'musicbox-sing-'));
    try {
      const jobs = join(work, 'jobs.json');
      writeFileSync(jobs, JSON.stringify({ parts: todo.map(p => Object.assign({ file: clipFile(p) }, p)) }));
      const r = spawnSync(py, ['-I', join(here, 'sing.py'), 'render', cache, jobs, dir, ...(opts.cpu ? ['--cpu'] : [])],
        { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 1 << 24 });
      if (r.error) throw r.error;
      for (const line of r.stdout.split('\n').filter(Boolean)) {
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.unknown) {
          console.error(`The pronouncing dictionary doesn't know ${msg.unknown.map(w => `"${w}"`).join(', ')}. Add a pronounce line for each, with its sounds in ARPAbet, like:\n  pronounce ${msg.unknown[0]} …`);
          return 1;
        }
        if (msg.error) { console.error(`${msg.key}: ${msg.error}`); failed = true; continue; }
        const p = todo.find(x => x.key === msg.key);
        if (p) done.set(p.key, { key: p.key, pattern: p.pattern, trans: p.trans, voice: p.voice, hash: p.hash, file: msg.file, offset: msg.offset, duration: msg.duration });
      }
      if (r.status !== 0 && r.status !== 3) failed = true;
    } finally { rmSync(work, { recursive: true, force: true }); }
  }
  // the manifest lists the clips for this version of the score; clips nothing uses any more go
  const clips = parts.map(p => done.get(p.key)).filter(Boolean);
  const used = new Set(clips.map(c => c.file));
  for (const c of old.values()) if (!used.has(c.file) && /^[\w.+-]+\.ogg$/.test(c.file)) rmSync(join(dir, c.file), { force: true });
  if (clips.length) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'vocals.json'), JSON.stringify({ format: 1, voice: VOICE, credits: CREDITS, clips }, null, 1) + '\n');
  }
  const missing = parts.length - clips.length;
  console.log(`${file}: ${clips.length} of ${parts.length} sung line${parts.length === 1 ? '' : 's'} rendered in ${dir}${missing ? `, ${missing} failed` : ''}.`);
  if (todo.length && clips.length) console.log(`Credit them where the music is used:\n  ${CREDITS.join('\n  ')}`);
  return failed || missing ? 1 : 0;
}
