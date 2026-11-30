// MusicXML export: a cue's melodic voices as a score, for notation programs and for singing
// synthesizers (OpenUtau imports MusicXML). One part per voice and one measure per bar, at
// sounding pitch, written as the score is written rather than as one playthrough sounds:
// chance= and jitter= are left out, gate= doesn't shorten notes, and swing is played straight.
// Random {…} notes and {B C} pattern choices are rolled once, with a seed. Drums are left out.
// Sung voices carry their lyrics: one syllable per note, and a held syllable (~) as a slur.
//
// The output suits OpenUtau's importer, which reads score-partwise only, takes tempo from
// <sound tempo> (quarter notes per minute), merges notes joined by <tie>, and crashes on notes
// without a pitch.

import { MODE_OFFSET } from './score.js';
import { createRng, pass } from './random.js';
import { pcName } from './analyze.js';

const gcd = (a, b) => (b ? gcd(b, a % b) : a);
const lcm = (a, b) => (a / gcd(a, b)) * b;
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = x => String(+x.toFixed(3));

// Note values, in 128ths of a quarter note.
const TYPES = [['whole', 512], ['half', 256], ['quarter', 128], ['eighth', 64], ['16th', 32], ['32nd', 16], ['64th', 8], ['128th', 4]];
// Plain, dotted, and a triplet (3 in the time of 2).
const FORMS = [{ n: 1, d: 1, dots: 0 }, { n: 3, d: 2, dots: 1 }, { n: 2, d: 3, dots: 0, triplet: true }];

// A pattern's meter. Steps that split in three (steps 3, 6, 12) make compound time, where a beat
// is a dotted quarter: beats 2 steps 3 is 6/8. Otherwise a beat is a quarter note.
function meter(sec) {
  const compound = sec.steps % 3 === 0;
  const n = compound ? 3 : 1, d = compound ? 2 * sec.steps : sec.steps; // one step, in quarter notes
  const g = gcd(n, d);
  return {
    stepNum: n / g, stepDen: d / g,
    beats: compound ? sec.beats * 3 : sec.beats, beatType: compound ? 8 : 4,
    tempo: sec.tempo, compound, quarterBpm: compound ? sec.tempo * 1.5 : sec.tempo
  };
}

// Key signatures: the relative major's pitch class -> sharps (+) or flats (-).
const FIFTHS = [0, -5, 2, -3, 4, -1, 6, 1, -4, 3, -2, 5];
function keyXml(key) {
  if (!key) return '<key><fifths>0</fifths></key>';
  const rel = (key.tonic - MODE_OFFSET[key.mode] + 12) % 12;
  let f = FIFTHS[rel];
  if (rel === 1 && key.spell === 'sharp') f = 7;
  if (rel === 6 && key.spell === 'flat') f = -6;
  if (rel === 11 && key.spell === 'flat') f = -7;
  return `<key><fifths>${f}</fifths><mode>${key.mode === 'harmonic' ? 'minor' : key.mode}</mode></key>`;
}

function pitchXml(midi, spell) {
  const name = pcName(midi, spell);
  const alter = name[1] === '#' ? 1 : name[1] === 'b' ? -1 : 0;
  return `<pitch><step>${name[0]}</step>${alter ? `<alter>${alter}</alter>` : ''}<octave>${Math.floor(midi / 12) - 1}</octave></pitch>`;
}

/**
 * Write one cue of a compiled score as MusicXML.
 * opts.cue: the cue (default: the score's default cue). Its intro, then one pass of its loop
 *   between repeat signs.
 * opts.voices: voice names to export (default: every melodic voice that plays in the cue).
 * opts.seed: the dice for random notes and pattern choices (default 1).
 * Returns { xml, cue, parts, measures }. Throws an Error with a readable message for a score
 * with errors, an unknown cue or voice, a drum voice, or nothing to export.
 */
export function toMusicXML(song, opts = {}) {
  if (song.errors && song.errors.length) throw new Error('The score has errors. Fix them first (musicbox check shows them all).');
  const cueName = opts.cue || song.defaultCue;
  const cue = song.cues[cueName];
  if (!cue) throw new Error(`There's no cue called "${cueName}". Cues: ${song.cueOrder.join(', ')}.`);
  const rng = createRng(opts.seed == null ? 1 : opts.seed);
  const intro = pass(cue, 'intro', rng), loop = pass(cue, 'loop', rng);
  const sections = intro.sections.map(s => ({ ...s, loop: false })).concat(loop.sections.map(s => ({ ...s, loop: true })));
  if (!sections.length) throw new Error(`Cue "${cueName}" has nothing to play.`);

  const melodic = song.voices.filter(v => !v.drum);
  const asked = opts.voices && opts.voices.length ? opts.voices.map(n => {
    const v = song.voices.find(x => x.name === n);
    if (!v) throw new Error(`There's no voice called "${n}". Melodic voices: ${melodic.map(x => x.name).join(', ') || 'none'}.`);
    if (v.drum) throw new Error(`"${n}" is a drum voice (${v.inst}). MusicXML export writes melodic voices only.`);
    return v;
  }) : null;

  // Divisions per quarter note: enough for every pattern's step to be a whole number of them.
  const meters = sections.map(meter);
  const L = meters.reduce((a, m) => lcm(a, m.stepDen), 1);
  const stepDiv = m => L * m.stepNum / m.stepDen;
  const measures = [], secStart = [];
  let pos = 0;
  sections.forEach((sec, i) => {
    const p = song.patterns[sec.name], m = meters[i];
    secStart.push(pos);
    for (let b = 0; b < p.bars; b++) {
      measures.push({ start: pos, len: p.barSteps * stepDiv(m), sec, m, key: p.key, first: b === 0, loopStart: b === 0 && sec.loop && !(sections[i - 1] && sections[i - 1].loop) });
      pos += p.barSteps * stepDiv(m);
    }
  });
  const looped = sections[sections.length - 1].loop;

  // A voice's notes, in divisions from the start, at sounding pitch.
  function notesOf(v) {
    const out = [];
    sections.forEach((sec, i) => {
      const p = song.patterns[sec.name], sd = stepDiv(meters[i]), total = p.bars * p.barSteps;
      const sung = p.sung && p.sung[v.name] ? new Map(p.sung[v.name].notes.map(n => [n.step, n])) : null;
      for (const e of p.perVoice[v.name] || []) {
        if (e.step >= total) continue;
        const ms = e.pick ? e.pick[Math.floor(rng() * e.pick.length)] : e.notes;
        if (!ms || !ms.length) continue;
        out.push({
          start: secStart[i] + e.step * sd, end: secStart[i] + Math.min(total, e.step + e.len) * sd,
          m: [...new Set(ms.map(n => n + v.trans + sec.trans))].sort((a, b) => a - b),
          lyric: sung ? sung.get(e.step) || null : null
        });
      }
    });
    out.sort((a, b) => a.start - b.start);
    for (let k = 0; k + 1 < out.length; k++) if (out[k].end > out[k + 1].start) out[k].end = out[k + 1].start;
    const kept = out.filter(n => n.end > n.start);
    // a held syllable (~) is a slur from the syllable's note to the last note that holds it
    kept.forEach((n, k) => {
      if (!n.lyric || n.lyric.kind !== 'hold') return;
      const before = kept[k - 1], after = kept[k + 1];
      if (before && before.lyric && !before.slur) before.slur = 'start';
      n.slur = after && after.lyric && after.lyric.kind === 'hold' ? 'continue' : 'stop';
    });
    return kept;
  }
  const parts = [];
  for (const v of asked || melodic) {
    const notes = notesOf(v);
    if (notes.length) parts.push({ v, notes });
    else if (asked) throw new Error(`"${v.name}" doesn't play in cue "${cueName}".`);
  }
  if (!parts.length) throw new Error(`Cue "${cueName}" has no melodic notes to export.`);

  // Lengths with a single written value, longest first; longer lengths are tied pieces of these.
  const written = new Map();
  for (const [type, u] of TYPES) for (const f of FORMS) {
    const c = u * L * f.n / (128 * f.d);
    if (Number.isInteger(c) && !written.has(c)) written.set(c, { type, dots: f.dots, triplet: f.triplet });
  }
  const lengths = [...written.keys()].sort((a, b) => b - a);
  function pieces(d) {
    const out = [];
    while (d > 0) {
      const c = lengths.find(x => x <= d);
      if (!c) { out.push(d); break; } // no written value: the duration alone still places it
      out.push(c);
      d -= c;
    }
    return out;
  }
  function typeXml(d) {
    const w = written.get(d);
    if (!w) return '';
    return `<type>${w.type}</type>${'<dot/>'.repeat(w.dots)}` +
      (w.triplet ? '<time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification>' : '');
  }
  const rests = d => pieces(d).map(c => `<note><rest/><duration>${c}</duration><voice>1</voice>${typeXml(c)}</note>`);
  function sounding(n, s, e, spell) {
    const ps = pieces(e - s), out = [];
    ps.forEach((c, k) => {
      const stop = k > 0 || s > n.start, start = k < ps.length - 1 || e < n.end;
      const ties = (stop ? '<tie type="stop"/>' : '') + (start ? '<tie type="start"/>' : '');
      // lyrics and slurs go on a note's first piece only; the tied pieces carry on from it
      const first = k === 0 && s === n.start, L = first && n.lyric;
      const slur = first && n.slur ? `<slur type="${n.slur}" number="1"/>` : '';
      const tied = stop || start || slur ? `<notations>${stop ? '<tied type="stop"/>' : ''}${start ? '<tied type="start"/>' : ''}${slur}</notations>` : '';
      const lyric = L && L.kind !== 'hold' ? `<lyric number="1"><syllabic>${L.kind}</syllabic><text>${esc(L.syl)}</text></lyric>` : '';
      n.m.forEach((midi, j) => out.push(`<note>${j ? '<chord/>' : ''}${pitchXml(midi, spell)}<duration>${c}</duration>${ties}<voice>1</voice>${typeXml(c)}${tied}${lyric}</note>`));
    });
    return out;
  }

  function partXml({ v, notes }, pi) {
    const mean = notes.reduce((a, n) => a + n.m.reduce((x, y) => x + y, 0) / n.m.length, 0) / notes.length;
    const clef = mean < 57 ? '<clef><sign>F</sign><line>4</line></clef>' : '<clef><sign>G</sign><line>2</line></clef>';
    const out = [`  <part id="P${pi + 1}">`];
    let k = 0;
    measures.forEach((ms, mi) => {
      const prev = measures[mi - 1], end = ms.start + ms.len;
      const spell = ms.key ? ms.key.spell : 'neutral';
      const body = [];
      if (ms.loopStart) body.push('<barline location="left"><repeat direction="forward"/></barline>');
      const attrs = [];
      if (!prev) attrs.push(`<divisions>${L}</divisions>`);
      if (!prev || (ms.key && ms.key.name) !== (prev.key && prev.key.name)) attrs.push(keyXml(ms.key));
      if (!prev || ms.m.beats !== prev.m.beats || ms.m.beatType !== prev.m.beatType) attrs.push(`<time><beats>${ms.m.beats}</beats><beat-type>${ms.m.beatType}</beat-type></time>`);
      if (!prev) attrs.push(clef);
      if (attrs.length) body.push(`<attributes>${attrs.join('')}</attributes>`);
      if (pi === 0 && ms.first) {
        const label = ms.sec.name + (ms.sec.trans ? (ms.sec.trans > 0 ? '+' : '') + ms.sec.trans : '');
        body.push(`<direction placement="above"><direction-type><words>${esc(label)}</words></direction-type></direction>`);
      }
      if (pi === 0 && (!prev || ms.m.quarterBpm !== prev.m.quarterBpm)) {
        body.push(`<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit>${ms.m.compound ? '<beat-unit-dot/>' : ''}` +
          `<per-minute>${num(ms.m.tempo)}</per-minute></metronome></direction-type><sound tempo="${num(ms.m.quarterBpm)}"/></direction>`);
      }
      while (k < notes.length && notes[k].end <= ms.start) k++;
      let cur = ms.start, any = false;
      for (let j = k; j < notes.length && notes[j].start < end; j++) {
        const n = notes[j], s = Math.max(n.start, ms.start), e = Math.min(n.end, end);
        if (s > cur) body.push(...rests(s - cur));
        body.push(...sounding(n, s, e, spell));
        cur = e;
        any = true;
      }
      if (!any) body.push(`<note><rest measure="yes"/><duration>${ms.len}</duration><voice>1</voice></note>`);
      else if (cur < end) body.push(...rests(end - cur));
      if (mi === measures.length - 1) {
        body.push(`<barline location="right"><bar-style>light-heavy</bar-style>${looped ? '<repeat direction="backward"/>' : ''}</barline>`);
      }
      out.push(`    <measure number="${mi + 1}">`, ...body.map(x => '      ' + x), '    </measure>');
    });
    out.push('  </part>');
    return out.join('\n');
  }

  const head = [
    '<?xml version="1.0" encoding="UTF-8" standalone="no"?>',
    '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">',
    '<score-partwise version="4.0">',
    `  <work><work-title>${esc(song.title)}</work-title></work>`,
    `  <movement-title>${esc(cueName)}</movement-title>`,
    `  <identification>${song.composer ? `<creator type="composer">${esc(song.composer)}</creator>` : ''}<encoding><software>musicbox</software></encoding></identification>`,
    '  <part-list>',
    ...parts.map(({ v }, i) => `    <score-part id="P${i + 1}"><part-name>${esc(v.name)}</part-name><score-instrument id="P${i + 1}-I1"><instrument-name>${esc(v.inst)}</instrument-name></score-instrument></score-part>`),
    '  </part-list>'
  ];
  const xml = head.concat(parts.map(partXml), '</score-partwise>', '').join('\n');
  return { xml, cue: cueName, parts: parts.map(p => p.v.name), measures: measures.length };
}
