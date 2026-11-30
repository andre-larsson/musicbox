import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '../src/score.js';
import { sungParts, vocalsStatus, partKey, clipFile, vocalsDir } from '../src/vocals.js';
import { toMusicXML } from '../src/musicxml.js';
import { MusicPlayer } from '../src/player.js';
import { plan } from '../bin/sing.js';

const cli = fileURLToPath(new URL('../bin/musicbox.js', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

const HEAD = `tempo 120
voice lead flute
voice pad strings
voice kick kick
`;
const SONG = HEAD + `pattern A
lead | E5:4 F5:4 E5:4 D5:4 | C5:8 . . . . A4:4 |
lyrics lead | tol- ~ -ling bell | home _ |
pad | [Am]:16 | = |
pattern B
lead | C5:16 | _ |
lyrics lead | ah | _ |
loop A A+2 B
`;
const errorsOf = text => compile(text).errors.map(e => `${e.line}: ${e.msg}`);

test('lyrics give each note that starts in a bar a syllable, a hold or _', () => {
  const s = compile(SONG);
  assert.deepEqual(s.errors, []);
  assert.deepEqual(s.warnings, []);
  const { notes, words } = s.patterns.A.sung.lead;
  assert.deepEqual(notes.map(n => [n.step, n.midi, n.syl, n.kind, n.word]), [
    [0, 76, 'tol', 'begin', 0], [4, 77, 'tol', 'hold', 0], [8, 76, 'ling', 'end', 0], [12, 74, 'bell', 'single', 1], [16, 72, 'home', 'single', 2]]);
  assert.deepEqual(words, [{ text: 'tolling', syllables: 2 }, { text: 'bell', syllables: 1 }, { text: 'home', syllables: 1 }]);
  assert.deepEqual(s.patterns.B.sung.lead.notes.map(n => n.syl), ['ah'], '_ for a bar with no notes');
  assert.deepEqual(Object.keys(s.patterns.A.sung), ['lead']);
});

test('lyrics that don\'t fit the notes are errors on the lyrics line', () => {
  const pat = (lyr, notes = 'E5:4 F5:4 E5:4 D5:4 | C5:16') => errorsOf(HEAD + `pattern A\nlead | ${notes} |\nlyrics lead | ${lyr} |\nloop A\n`);
  assert.match(pat('tol- -ling bell | home')[0], /^7: Bar 1 of the lyrics for "lead" in pattern A has 3 items, but 4 notes start/);
  assert.match(pat('a b c d | e | f')[0], /^7: .*has 1 item, but 0 notes/);
  assert.match(pat('a b c -d | e')[0], /"-d" in bar 1 .*continues a word, but no word was started/);
  assert.match(pat('a b c tol- | ling')[0], /the word "tol-" isn't finished: its next syllable starts with a hyphen, like -ling/);
  assert.match(pat('a b c tol- | _')[0], /the word "tol-" isn't finished before a note that isn't sung/);
  assert.match(pat('~ b c d | e')[0], /~ holds the syllable before it over this note, but no syllable comes right before it/);
  assert.match(pat('a b c d | ~', 'E5:4 F5:4 E5:4 D5:2 . . | C5:16')[0], /~ holds the syllable before it/);
  assert.match(pat('a b c tol- | -ling', 'E5:4 F5:4 E5:4 D5:2 . . | C5:16')[0], /a rest or an unsung note cuts the word "tol-"/);
  assert.match(pat('a b c tol-')[0], /Bar 2 of "lead" in pattern A has notes, but its lyrics stop at bar 1/);
  assert.match(pat('a b c 4ever | e')[0], /Can't read "4ever"/);
  assert.match(pat('a b c d | e', 'E5:4 F5:4 E5:4 [Am]:4 | C5:16')[0], /sings a chord/);
  assert.match(pat('a b c d | e', 'E5:4 F5:4 E5:4 {C5 D5}:4 | C5:16')[0], /sings a random note/);
  assert.match(errorsOf(HEAD + 'pattern A\nlead | C5:16 |\nlyrics lead | so- |\nloop A\n')[0], /"so-" .* isn't finished: its last syllable is missing/);
  assert.match(errorsOf(HEAD + 'pattern A\nlead | C5:16 |\nlyrics kick | ah |\nloop A\n')[0], /"kick" is a drum/);
  assert.match(errorsOf(HEAD + 'pattern A\nlead | C5:16 |\nlyrics pad | ah |\nloop A\n')[0], /lyrics for "pad" in pattern A, but it has no notes there/);
  assert.match(errorsOf(HEAD + 'pattern A\nlead | C5:16 |\nlyrics nobody | ah |\nloop A\n')[0], /isn't a voice/);
  assert.match(errorsOf(HEAD.replace('voice lead flute', 'voice lead flute arp=up') + 'pattern A\nlead | C5:16 |\nlyrics lead | ah |\nloop A\n')[0], /has arp=, so it can't sing/);
  assert.match(errorsOf(HEAD.replace('voice lead flute', 'voice lead flute chance=0.5') + 'pattern A\nlead | C5:16 |\nlyrics lead | ah |\nloop A\n')[0], /has chance=, so it can't sing/);
  assert.match(errorsOf('lyrics lead | ah |')[0], /Lyrics go inside a pattern/);
  assert.match(errorsOf(HEAD + 'pattern A\nlyrics lead ah\n').join('\n'), /Write lyrics as: lyrics VOICE \|/);
});

test('a pattern built "from" another keeps its lyrics, unless it gives the voice new notes', () => {
  const s = compile(SONG + `pattern C from A
pad | [Dm]:16 | = |
pattern D from A
lead | G5:16 | _ |
loop C D
`);
  assert.deepEqual(s.errors, []);
  assert.equal(s.patterns.C.sung.lead.notes.length, 5);
  assert.equal(s.patterns.D.sung.lead, undefined);
});

test('pronounce lines spell words in ARPAbet, and formant= and color= set how a voice sings', () => {
  const s = compile(SONG + 'pronounce Brinelight B R AY1 N L AY2 T\n');
  assert.deepEqual(s.pronounce, { brinelight: ['b', 'r', 'ay', 'n', 'l', 'ay', 't'] });
  assert.match(errorsOf(SONG + 'pronounce brinelight b r q n\n')[0], /Unknown sound "q" for "brinelight"/);
  assert.match(errorsOf(SONG + 'pronounce hmm h m\n')[0], /Unknown sound "h"/);
  assert.match(errorsOf(SONG + 'pronounce shh sh\n')[0], /needs at least one vowel/);
  const v = compile(SONG.replace('voice lead flute', 'voice lead flute formant=-0.6 color=Nectar')).voices[0];
  assert.equal(v.formant, -0.6); assert.equal(v.color, 'nectar');
  assert.match(compile(SONG.replace('voice pad strings', 'voice pad strings formant=-1')).warnings[0].msg, /"pad" has color= or formant=, which only change a voice with lyrics/);
});

test('sungParts lists each pattern, transposition and voice the cues play, with a hash of what it sounds like', () => {
  const s = compile(SONG);
  const parts = sungParts(s);
  assert.deepEqual(parts.map(p => p.key), ['A:lead', 'A+2:lead', 'B:lead']);
  const [a, a2] = parts;
  assert.deepEqual(a.notes.slice(0, 2), [{ t: 0, d: 0.5, midi: 76, syl: 'tol', kind: 'begin', word: 0 }, { t: 0.5, d: 0.5, midi: 77, syl: 'tol', kind: 'hold', word: 0 }]);
  assert.equal(a2.notes[0].midi, 78);
  assert.equal(a.dur, 4);
  assert.notEqual(a.hash, a2.hash);
  assert.equal(partKey('A', -3, 'lead'), 'A-3:lead');
  assert.equal(clipFile(a2), 'A.up2.lead.ogg');
  assert.equal(clipFile({ pattern: 'A', trans: -3, voice: 'lead' }), 'A.down3.lead.ogg');
  assert.equal(vocalsDir('scores/demo/song.scrim'), 'scores/demo/song.vocals/');
  const hash = t => sungParts(compile(t))[0].hash;
  // what doesn't change the singing keeps the hash; what does, changes it
  assert.equal(hash(SONG.replace('voice lead flute', 'voice lead flute vol=0.3 rev=0.1 pan=-0.5')), a.hash);
  assert.equal(hash(SONG.replace('pad | [Am]:16', 'pad | [Dm]:16')), a.hash);
  assert.notEqual(hash(SONG.replace('tol- ~ -ling bell', 'tol- ~ -ling well')), a.hash);
  assert.notEqual(hash(SONG.replace('lead | E5:4 F5:4', 'lead | E5:4 G5:4')), a.hash);
  assert.notEqual(hash(SONG.replace('tempo 120', 'tempo 100')), a.hash);
  assert.notEqual(hash(SONG.replace('voice lead flute', 'voice lead flute formant=-0.5')), a.hash);
  assert.notEqual(hash(SONG + 'pronounce bell b ae l\n'), a.hash);
  const st = vocalsStatus(s, { clips: [{ key: 'A:lead', hash: a.hash }, { key: 'B:lead', hash: 'old' }] });
  assert.deepEqual([st.ready.map(p => p.key), st.missing.map(p => p.key)], [['A:lead'], ['A+2:lead', 'B:lead']]);
});

// A fake clock and synth, as in player.test.js, that also records clips.
function fakes() {
  const ctx = { currentTime: 0, state: 'running', resume() {}, destination: {} };
  const played = [], clips = [];
  const param = () => ({ value: 1, cancelScheduledValues() {}, setValueAtTime() {}, setTargetAtTime() {} });
  const synth = {
    out: { gain: param() }, warm() {},
    session(song) {
      return {
        bus: { gain: param(), disconnect() {} }, sendBus: { gain: param(), disconnect() {} },
        ch: song.voices.map(v => ({ v, def: { level: 1 }, input: { gain: param() } })),
        play(ev, t) { played.push({ voice: song.voices[ev.v].name, t }); },
        playClip(vi, buffer, t, offset) { clips.push({ voice: song.voices[vi].name, id: buffer.id, t, offset }); },
        stop() {}
      };
    }
  };
  const player = new MusicPlayer({ context: ctx, synth, autoTick: false });
  const runTo = t => { while (ctx.currentTime < t) { ctx.currentTime = Math.min(t, ctx.currentTime + 0.025); player.tick(); } };
  return { ctx, player, played, clips, runTo };
}

test('the player plays a matching clip in place of the voice\'s notes, and the notes when there is none', () => {
  const s = compile(SONG);
  const [a, a2] = sungParts(s);
  const { player, played, clips, runTo } = fakes();
  player.load(s);
  player.addVocal({ key: a.key, hash: a.hash, offset: -0.1 }, { duration: 4.2, id: 'A' });
  player.addVocal({ key: a2.key, hash: 'from an older score', offset: 0 }, { duration: 4, id: 'A+2' });
  player.play();
  runTo(7.5);
  // A starts at 0.1 and its clip has a lead-in, so it starts as soon as it can, 0.1 s in
  assert.equal(clips.length, 1);
  assert.equal(clips[0].id, 'A');
  assert.ok(Math.abs(clips[0].t - 0.1) < 1e-9 && Math.abs(clips[0].offset - 0.1) < 1e-9);
  const leads = played.filter(p => p.voice === 'lead');
  assert.ok(leads.every(p => p.t >= 4.1 - 1e-9), 'no lead notes while the clip sings A');
  assert.equal(leads.length, 6, 'A+2 has no matching clip, so the flute plays its six notes');
  assert.ok(played.some(p => p.voice === 'pad' && p.t < 1), 'other voices play as usual');
});

test('a clip seeked into starts partway, and a clip due on the next pass is queued ahead of its beat', () => {
  const s = compile(HEAD + `pattern A
lead | C5:16 | D5:16 |
lyrics lead | so- | -lo |
loop A
`);
  const [a] = sungParts(s);
  const { player, clips, runTo } = fakes();
  player.load(s);
  player.addVocal({ key: a.key, hash: a.hash, offset: -0.05 }, { duration: 4.1, id: 'A' });
  player.play(null, { part: 'loop', time: 1.5 });
  runTo(2);
  assert.equal(clips.length, 1);
  assert.ok(Math.abs(clips[0].t - 0.1) < 1e-9);
  assert.ok(Math.abs(clips[0].offset - 1.55) < 1e-9, 'started 1.5 s into the pattern, 1.55 s into the clip');
  // the next pass begins at 2.6; its clip starts 0.05 s before
  runTo(3);
  assert.equal(clips.length, 2);
  assert.ok(Math.abs(clips[1].t - 2.55) < 1e-9 && clips[1].offset === 0);
});

test('MusicXML carries the lyrics, with held syllables as slurs', () => {
  const { xml } = toMusicXML(compile(SONG), { voices: ['lead'] });
  const m1 = xml.split('<measure number="2">')[0];
  assert.match(m1, /<step>E<\/step><octave>5<\/octave><\/pitch><duration>4<\/duration><voice>1<\/voice><type>quarter<\/type><notations><slur type="start" number="1"\/><\/notations><lyric number="1"><syllabic>begin<\/syllabic><text>tol<\/text><\/lyric>/);
  assert.match(m1, /<step>F<\/step><octave>5<\/octave><\/pitch><duration>4<\/duration><voice>1<\/voice><type>quarter<\/type><notations><slur type="stop" number="1"\/><\/notations><\/note>/);
  assert.match(m1, /<syllabic>end<\/syllabic><text>ling<\/text>/);
  assert.match(m1, /<syllabic>single<\/syllabic><text>bell<\/text>/);
});

test('musicbox check reports the vocals, and sing knows what needs rendering', () => {
  const dir = mkdtempSync(join(tmpdir(), 'musicbox-'));
  try {
    const file = join(dir, 'song.scrim');
    writeFileSync(file, SONG);
    const r = run('check', '--quiet', file);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /Vocals: 0 of 3 sung lines rendered; not rendered or out of date: A:lead, A\+2:lead, B:lead \(musicbox sing /);
    const s = compile(SONG), parts = sungParts(s), vdir = join(dir, 'song.vocals');
    mkdirSync(vdir);
    writeFileSync(join(vdir, 'A.lead.ogg'), 'not really audio');
    writeFileSync(join(vdir, 'vocals.json'), JSON.stringify({ clips: [
      { key: 'A:lead', hash: parts[0].hash, file: 'A.lead.ogg' }, { key: 'B:lead', hash: parts[2].hash, file: 'gone.ogg' }] }));
    const p = plan(s, vdir);
    assert.deepEqual([p.keep.map(c => c.key), p.todo.map(x => x.key)], [['A:lead'], ['A+2:lead', 'B:lead']]);
    assert.deepEqual(plan(s, vdir, true).todo.length, 3);
    assert.match(run('check', '--quiet', file).stdout, /Vocals: 2 of 3 sung lines rendered; not rendered or out of date: A\+2:lead/);
    writeFileSync(file, HEAD + 'pattern A\nlead | C5:16 |\nloop A\n');
    const none = run('sing', file);
    assert.equal(none.status, 0);
    assert.match(none.stdout, /no lyrics, so nothing to sing/);
    writeFileSync(file, 'voice x flute\npattern A\nx | C5 |\nloop A\n');
    assert.equal(run('sing', file).status, 1);
    assert.equal(run('sing', '--loud', file).status, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the vocals committed with the demo scores match their scores (rerun musicbox sing after changing a sung line)', async () => {
  const { listScores, listSung } = await import('../bin/list-scores.js');
  const { readFileSync } = await import('node:fs');
  const root = fileURLToPath(new URL('..', import.meta.url));
  const sung = listSung(root, listScores(root));
  assert.ok(sung.length > 0);
  for (const f of sung) {
    const st = vocalsStatus(compile(readFileSync(join(root, f), 'utf8')), JSON.parse(readFileSync(join(root, vocalsDir(f), 'vocals.json'), 'utf8')));
    assert.deepEqual(st.missing.map(p => p.key), [], f);
  }
});
