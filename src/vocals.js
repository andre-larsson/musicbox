// Sung vocals: the lines a score sings, and the clips that play them.
//
// A voice with lyrics sings in every pattern that gives it lyrics. `musicbox sing FILE.scrim`
// renders each sung line the cues can play (each pattern, at each transposition it is played
// at) to an audio clip in a NAME.vocals/ folder next to the score, listed in vocals.json. The
// player plays a clip in place of the voice's own notes for that pattern while the clip's hash
// still matches the score. Without a matching clip the voice's instrument plays the notes, as a
// guide, so a score always plays, even before its vocals are rendered.
//
// The hash covers everything that changes the sound of a line: its notes, timing and pitch,
// the lyrics and their pronunciations, the voice's color= and formant=, and RENDER_VERSION.
// It needs no crypto, so the browser and Node compute the same one.

export const RENDER_VERSION = 1;

/** The key of one sung line: pattern, transposition and voice, like "verse+2:lead". */
export function partKey(pattern, trans, voice) {
  return `${pattern}${trans ? (trans > 0 ? '+' : '') + trans : ''}:${voice}`;
}

/** A clip's file name in the vocals folder, like "verse.up2.lead.ogg". */
export function clipFile(part) {
  const t = part.trans > 0 ? `.up${part.trans}` : part.trans < 0 ? `.down${-part.trans}` : '';
  return `${part.pattern}${t}.${part.voice}.ogg`;
}

/** Where a score's vocals live: song.scrim -> song.vocals/ */
export function vocalsDir(scorePath) {
  return scorePath.replace(/\.scrim$/i, '') + '.vocals/';
}

const round = x => Math.round(x * 1e6) / 1e6;

// cyrb53, a small, well-mixed 53-bit string hash
function hash53(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

// One sung line. Times are seconds from the start of the pattern, at the written lengths (gate=
// doesn't shorten sung notes), with the pattern's swing.
function buildPart(song, p, trans, voice) {
  const stepDur = 60 / p.tempo / p.steps;
  const sw = p.steps % 2 === 0 ? p.swing : 0;
  const timeOf = s => (s + (s % 2 === 1 ? sw : 0)) * stepDur;
  const total = p.bars * p.barSteps;
  const { notes, words } = p.sung[voice.name];
  const part = {
    key: partKey(p.name, trans, voice.name), pattern: p.name, trans, voice: voice.name,
    color: voice.color || null, formant: voice.formant || 0, dur: round(timeOf(total)),
    notes: notes.filter(n => n.step < total).map(n => ({
      t: round(timeOf(n.step)), d: round(timeOf(Math.min(total, n.step + n.len)) - timeOf(n.step)),
      midi: n.midi + voice.trans + trans, syl: n.syl, kind: n.kind, word: n.word
    })),
    words: words.map(w => ({ text: w.text, sounds: (song.pronounce && song.pronounce[w.text]) || null }))
  };
  part.hash = hash53(JSON.stringify([RENDER_VERSION, part.color, part.formant, part.notes, part.words]));
  return part;
}

/** Every sung line the score's cues and transitions can play, once each. */
export function sungParts(song) {
  const out = new Map();
  const tls = [];
  for (const name of song.cueOrder || []) {
    const c = song.cues[name];
    tls.push(c.intro, c.loop, ...(c.introSlots || []).flat(), ...(c.loopSlots || []).flat());
  }
  for (const t of song.transitions || []) if (t.via) tls.push(t.via);
  for (const tl of tls) {
    for (const sec of (tl && tl.sections) || []) {
      const p = song.patterns[sec.name];
      if (!p || !p.sung) continue;
      for (const vName of Object.keys(p.sung)) {
        const key = partKey(sec.name, sec.trans, vName);
        if (out.has(key)) continue;
        const voice = song.voices.find(v => v.name === vName);
        if (voice) out.set(key, buildPart(song, p, sec.trans, voice));
      }
    }
  }
  return [...out.values()];
}

/**
 * How a vocals.json manifest matches a score: `ready`, the sung lines with a clip that matches,
 * `missing`, the ones without (not rendered yet, or rendered from an older version of the score).
 */
export function vocalsStatus(song, manifest) {
  const clips = new Map(((manifest && manifest.clips) || []).map(c => [c.key, c]));
  const ready = [], missing = [];
  for (const part of sungParts(song)) {
    const c = clips.get(part.key);
    (c && c.hash === part.hash ? ready : missing).push(part);
  }
  return { ready, missing };
}
