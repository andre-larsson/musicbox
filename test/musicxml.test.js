import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '../src/score.js';
import { toMusicXML } from '../src/musicxml.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'bin/musicbox.js');
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
const xmlOf = (text, opts) => {
  const song = compile(text);
  assert.deepEqual(song.errors, []);
  return toMusicXML(song, opts);
};

// Each part's measures as short note lists: "D5:8" is D5 lasting 8 divisions, "~" a tie into the
// next note, "+" a note sounding with the one before it, "r" a rest.
function parts(xml) {
  return xml.split('<part id=').slice(1).map(part => part.split('<measure ').slice(1).map(ms =>
    [...ms.matchAll(/<note>(.*?)<\/note>/g)].map(([, n]) => {
      const p = /<step>(\w)<\/step>(?:<alter>(-?\d)<\/alter>)?<octave>(\d)/.exec(n);
      const name = p ? p[1] + (p[2] === '1' ? '#' : p[2] === '-1' ? 'b' : '') + p[3] : 'r';
      return (n.startsWith('<chord/>') ? '+' : '') + name + ':' + /<duration>(\d+)/.exec(n)[1] + (n.includes('<tie type="start"/>') ? '~' : '');
    })));
}

const BASIC = `title Test
tempo 90
key D minor
voice lead flute
voice pad strings oct=-1
voice kick kick
pattern A
lead | D5:8 F5:4 A5:4 | ---- C#5:4 . . . . [Dm]:4 |
pad  | [Dm]:16 | = |
kick | x... x... x... x... | % |
loop A
`;

test('notes, rests, ties across bar lines and chords', () => {
  const { xml, cue, parts: names, measures } = xmlOf(BASIC);
  assert.equal(cue, 'main');
  assert.deepEqual(names, ['lead', 'pad'], 'drums are left out');
  assert.equal(measures, 2);
  assert.match(xml, /<divisions>4<\/divisions><key><fifths>-1<\/fifths><mode>minor<\/mode><\/key><time><beats>4<\/beats><beat-type>4<\/beat-type><\/time>/);
  assert.match(xml, /<sound tempo="90"\/>/);
  assert.match(xml, /<part-name>lead<\/part-name><score-instrument id="P1-I1"><instrument-name>flute<\/instrument-name>/);
  const [lead, pad] = parts(xml);
  assert.deepEqual(lead, [['D5:8', 'F5:4', 'A5:4~'], ['A5:4', 'C#5:4', 'r:4', 'A3:4', '+D4:4', '+F4:4']]);
  assert.deepEqual(pad, [['A2:16~', '+D3:16~', '+F3:16~'], ['A2:16', '+D3:16', '+F3:16']], 'oct=-1, at sounding pitch');
  assert.match(xml, /<type>half<\/type>/);
  assert.match(xml, /<tie type="start"\/><voice>1<\/voice><type>quarter<\/type><notations><tied type="start"\/><\/notations>/);
  assert.match(xml, /<measure number="1">\n\s*<barline location="left"><repeat direction="forward"\/>/);
  assert.match(xml, /<repeat direction="backward"\/><\/barline>\n\s*<\/measure>\n\s*<\/part>/);
});

test('lengths without a single note value become tied notes, and steps in three make compound time', () => {
  const { xml } = xmlOf(`tempo 80
beats 2
steps 3
voice lead flute
pattern A
lead | E5:5 G5 |
loop A
`);
  assert.match(xml, /<time><beats>6<\/beats><beat-type>8<\/beat-type><\/time>/);
  assert.match(xml, /<beat-unit>quarter<\/beat-unit><beat-unit-dot\/><per-minute>80<\/per-minute><\/metronome><\/direction-type><sound tempo="120"\/>/);
  // five eighths: a half tied to an eighth
  assert.deepEqual(parts(xml)[0], [['E5:4~', 'E5:1', 'G5:1']]);
  assert.match(xml, /<duration>4<\/duration><tie type="start"\/><voice>1<\/voice><type>half<\/type>/);
});

test('intro, transposition, and pattern tempo and meter changes', () => {
  const { xml, measures } = xmlOf(`tempo 100
voice lead flute
pattern I
lead | C5:16 |
pattern A tempo=120 beats=3
lead | E5:12 |
play I
loop A A+2
`);
  assert.equal(measures, 3);
  assert.deepEqual(parts(xml)[0], [['C5:16'], ['E5:12'], ['F#5:12']]);
  const m = xml.split('<measure ');
  assert.doesNotMatch(m[1], /repeat/, 'the intro is outside the repeat');
  assert.match(m[2], /<repeat direction="forward"\/>.*<time><beats>3<\/beats>.*<words>A<\/words>.*<sound tempo="120"\/>/s);
  assert.match(m[3], /<words>A\+2<\/words>/);
  assert.doesNotMatch(m[3], /<time>|<sound/, 'nothing changed, so no new time or tempo');
});

test('random notes roll with the seed', () => {
  const text = `voice lead flute
pattern A
lead | {C5 E5 G5 B5}:2 {C5 E5 G5 B5}:2 {C5 E5 G5 B5}:2 {C5 E5 G5 B5}:2 {C5 E5 G5 B5}:2 {C5 E5 G5 B5}:2 {C5 E5 G5 B5}:2 {C5 E5 G5 B5}:2 |
loop A
`;
  assert.equal(xmlOf(text, { seed: 3 }).xml, xmlOf(text, { seed: 3 }).xml);
  assert.notEqual(xmlOf(text, { seed: 3 }).xml, xmlOf(text, { seed: 4 }).xml);
  for (const n of parts(xmlOf(text).xml)[0][0]) assert.match(n, /^(C5|E5|G5|B5):2$/);
});

test('every bar of every cue in the demo and fixture scores adds up', () => {
  const files = ['scores/demo', 'test/fixtures/scrimshaw'].flatMap(d => readdirSync(join(root, d)).filter(f => f.endsWith('.scrim')).map(f => join(root, d, f)));
  for (const file of files) {
    const song = compile(readFileSync(file, 'utf8'));
    for (const cue of song.cueOrder) {
      let xml;
      try { xml = toMusicXML(song, { cue }).xml; } catch (e) { assert.match(e.message, /no melodic notes/, `${file} ${cue}`); continue; }
      const div = +/<divisions>(\d+)/.exec(xml)[1];
      for (const part of xml.split('<part id=').slice(1)) {
        let bar;
        for (const ms of part.split('<measure ').slice(1)) {
          const t = /<beats>(\d+)<\/beats><beat-type>(\d+)/.exec(ms);
          if (t) bar = +t[1] * div * 4 / +t[2];
          const sum = [...ms.matchAll(/<note>(?!<chord\/>).*?<duration>(\d+)/g)].reduce((a, n) => a + +n[1], 0);
          assert.equal(sum, bar, `${file} cue ${cue}, measure ${/number="(\d+)"/.exec(ms)[1]}`);
        }
        assert.doesNotMatch(part, /<unpitched>/);
      }
    }
  }
});

test('unknown cues and voices, drums, and voices that do not play', () => {
  const song = compile(BASIC);
  assert.throws(() => toMusicXML(song, { cue: 'boss' }), /no cue called "boss". Cues: main/);
  assert.throws(() => toMusicXML(song, { voices: ['bass'] }), /no voice called "bass". Melodic voices: lead, pad/);
  assert.throws(() => toMusicXML(song, { voices: ['kick'] }), /"kick" is a drum voice/);
  assert.throws(() => toMusicXML(compile(BASIC + 'voice bell bell\n'), { voices: ['bell'] }), /"bell" doesn't play in cue "main"/);
  assert.deepEqual(toMusicXML(song, { voices: ['pad'] }).parts, ['pad']);
  assert.throws(() => toMusicXML(compile('voice x flute\npattern A\nx | C5 |\nloop A\n')), /errors/);
});

test('the musicxml command', () => {
  const dir = mkdtempSync(join(tmpdir(), 'musicbox-'));
  try {
    const score = join(dir, 'a.scrim'), out = join(dir, 'a.musicxml');
    writeFileSync(score, BASIC);
    const r = run('musicxml', '--voice', 'lead', '--out', out, score);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), `${out}: cue main, 2 bars, parts lead`);
    assert.equal(readFileSync(out, 'utf8'), xmlOf(BASIC, { voices: ['lead'] }).xml);
    assert.equal(run('musicxml', score).stdout, xmlOf(BASIC).xml);
    const bad = run('musicxml', '--voice', 'kick', score);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /drum voice/);
    assert.equal(run('musicxml', '--seed', 'x', score).status, 2);
    assert.equal(run('musicxml', '--cue').status, 2);
    assert.equal(run('musicxml', '--frob', score).status, 2);
    writeFileSync(score, 'voice x flute\npattern A\nx | C5 |\nloop A\n');
    const err = run('musicxml', score);
    assert.equal(err.status, 1);
    assert.match(err.stderr, /No MusicXML: fix the errors first/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
