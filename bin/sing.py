#!/usr/bin/env python3
"""Renders sung lines with a DiffSinger voicebank, for `musicbox sing` (bin/sing.js runs it in
its own Python environment).

    sing.py render CACHE JOBS.json OUT_DIR [--cpu]

JOBS.json holds the sung lines (src/vocals.js sungParts()): notes in seconds from the start of
their pattern, the kind of syllable on each (single, begin, middle, end, hold) and the words.
Each line becomes OUT_DIR/<file>, an Ogg Vorbis clip, and one JSON line on stdout:
{"key", "file", "offset", "duration"}, where offset is when the clip starts, in seconds from the
start of the pattern (below 0 when the first consonant comes before the beat). Words the
dictionary doesn't know stop the run before anything renders, with {"unknown": [...]}.

The voicebank, the vocoder and the CMU pronouncing dictionary are downloaded into CACHE on first
use, from their original links, and checked against pinned SHA-256 sums.

The rendering follows OpenUtau's DiffSinger pipeline (OpenUtau.Core/DiffSinger): phonemes ->
linguistic encoder and duration model, aligned to the notes -> pitch model -> acoustic model ->
vocoder. A line is split into phrases at rests of more than PHRASE_GAP seconds.
"""
import hashlib, json, os, sys, urllib.request, zipfile

ASSETS = {
    'hanami': {
        'url': 'https://github.com/lottev1991/LotteV-Voicebank-Update-Repo/releases/download/v0.0.2b/Hoshino.Hanami.-LoveSong-.AI.For.DiffSinger.Beta2.zip',
        'sha256': '130ac04ebbf43c3ad13d80a3a9ae87c9d7b245f88bf3ff895a9e98fd78415a74', 'size': 535986796, 'zip': True},
    'potluck': {
        'url': 'https://github.com/mrtigermeat/potluck-vocoder/releases/download/v100/dsvocoder.zip',
        'sha256': '0bf6c58ba572225db8dbe773075fae21159435c9c6253c0ad01d8a76ced5e912', 'size': 52705814, 'zip': True},
    'cmudict': {
        'url': 'https://raw.githubusercontent.com/cmusphinx/cmudict/74790861f652b15e4ac49015a90074ad62a27690/cmudict.dict',
        'sha256': '81917843c7f44ce2b094ac63873c2c7a4cf802040792c455ba3ca406891c3d22', 'size': 3700000, 'zip': False},
}
VOICEBANK, VOCODER = 'hanami', 'potluck'
PHRASE_GAP = 0.3     # seconds of rest that end a phrase; shorter rests are sung as silence (SP)
HEAD = TAIL = 8      # frames of silence around each phrase, as OpenUtau
STEPS, PITCH_STEPS, DEPTH = 20, 10, 1.0


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def fetch(cache, name):
    """The asset's folder (zips) or file, downloading and checking it first if needed."""
    a = ASSETS[name]
    dest = os.path.join(cache, name)
    if os.path.exists(dest + '.ok'):
        return dest
    os.makedirs(cache, exist_ok=True)
    tmp = dest + '.download'
    log(f'Downloading {name} ({a["size"] / 1e6:.0f} MB) from {a["url"]}')
    h = hashlib.sha256()
    with urllib.request.urlopen(a['url']) as r, open(tmp, 'wb') as f:
        got, mark = 0, 0
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            f.write(chunk); h.update(chunk); got += len(chunk)
            if got - mark > 50e6:
                mark = got; log(f'  {got / 1e6:.0f} MB')
    if h.hexdigest() != a['sha256']:
        os.remove(tmp)
        sys.exit(f'{name}: the download does not match its pinned SHA-256; not using it.')
    if a['zip']:
        with zipfile.ZipFile(tmp) as z:
            root = os.path.realpath(dest)
            for m in z.namelist():  # nothing may land outside the folder
                if not os.path.realpath(os.path.join(dest, m)).startswith(root + os.sep):
                    sys.exit(f'{name}: the archive has an unsafe path ({m}); not extracting it.')
            z.extractall(dest)
        os.remove(tmp)
    else:
        os.replace(tmp, dest)
    open(dest + '.ok', 'w').close()
    return dest


def find_config(folder, key):
    """The folder under `folder` whose dsconfig.yaml (or vocoder.yaml) has `key`."""
    import yaml
    for d, _, files in sorted(os.walk(folder)):
        for f in ('dsconfig.yaml', 'vocoder.yaml'):
            if f in files:
                c = yaml.safe_load(open(os.path.join(d, f), encoding='utf-8')) or {}
                if key in c:
                    return d
    sys.exit(f'No {key} model found in {folder}.')


def load_cmudict(path):
    words = {}
    for line in open(path, encoding='utf-8', errors='replace'):
        line = line.split('#')[0].split()
        if len(line) < 2 or '(' in line[0]:
            continue  # alternative pronunciations: the first one wins
        words.setdefault(line[0].lower(), [p.lower().rstrip('012') for p in line[1:]])
    return words


class Singer:
    def __init__(self, vb, vocoder_dir, cpu):
        import numpy as np, yaml, onnxruntime as ort
        self.np, self.vb = np, vb
        ort.set_default_logger_severity(3)
        if not cpu and hasattr(ort, 'preload_dlls'):
            try:
                ort.preload_dlls()
            except Exception:
                pass
        prov = ['CPUExecutionProvider'] if cpu else [p for p in ('CUDAExecutionProvider', 'CPUExecutionProvider') if p in ort.get_available_providers()]
        P = lambda *p: os.path.normpath(os.path.join(vb, *p))
        yml = lambda p: yaml.safe_load(open(p, encoding='utf-8'))
        sess = lambda p: ort.InferenceSession(p, providers=prov)
        phon = lambda p: {s: i for i, s in enumerate(open(p, encoding='utf-8').read().split('\n')) if s}
        self.root, self.durc, self.pitc = yml(P('dsconfig.yaml')), yml(P('dsdur/dsconfig.yaml')), yml(P('dspitch/dsconfig.yaml'))
        self.sr, hop = self.durc['sample_rate'], self.durc['hop_size']
        self.frame = hop / self.sr * 1000
        d = yml(P('dsdur/dsdict-en.yaml') if os.path.exists(P('dsdur/dsdict-en.yaml')) else P('dsdur/dsdict.yaml'))
        self.types = {s['symbol']: s['type'] for s in d['symbols']}
        self.types['SP'] = self.types['AP'] = 'vowel'
        self.tok_dur = phon(P('dsdur', self.durc['phonemes']))
        self.tok_pit = phon(P('dspitch', self.pitc['phonemes']))
        self.tok_ac = phon(P(self.root['phonemes']))
        self.ling = sess(P('dsdur', self.durc['linguistic']))
        self.dur = sess(P('dsdur', self.durc['dur']))
        self.pling = sess(P('dspitch', self.pitc['linguistic']))
        self.pitch = sess(P('dspitch', self.pitc['pitch']))
        self.acoustic = sess(P(self.root['acoustic']))
        voc = yml(os.path.join(vocoder_dir, 'vocoder.yaml'))
        self.vocoder = sess(os.path.join(vocoder_dir, voc['model']))
        mb_s, mb_v = str(self.root.get('mel_base', '10')), str(voc.get('mel_base', '10'))
        self.mel_k = 1.0 if mb_s == mb_v else (2.30259 if mb_v == 'e' else 0.434294)  # log10 <-> ln mels
        self.depth = min(DEPTH, self.root.get('max_depth', 1.0)) if self.root.get('use_variable_depth') else 1.0
        self.speakers = [os.path.basename(s) for s in self.root.get('speakers') or []]
        self.P, self.provider = P, self.ling.get_providers()[0]

    def colors(self):
        return [s.lower() for s in self.speakers]

    def emb(self, cfg, base, color):
        names = cfg.get('speakers') or []
        pick = next((s for s in names if os.path.basename(s).lower() == color), None)
        if pick is None:  # variance embeds may carry a prefix (variance_Core for acoustic_Core)
            pick = next((s for s in names if os.path.basename(s).lower().split('_')[-1] == color.split('_')[-1]), names[0])
        return self.np.fromfile(os.path.join(base, pick + '.emb'), dtype=self.np.float32)

    def frames(self, ms_list):
        out, acc, prev = [], 0.0, 0
        for ms in ms_list:
            acc += ms
            f = int(self.np.round(acc / self.frame + 0.5))  # rounds half to even, as OpenUtau
            out.append(f - prev); prev = f
        return out

    def vowel(self, s):
        return self.types.get(s) == 'vowel'

    def glide(self, s):
        return self.types.get(s) in ('semivowel', 'liquid')

    def phrase(self, notes, color, formant):
        """Render one phrase: notes with start, dur (ms), midi, lyric ('word' head with
        'sounds', '+' next syllable, '+~' held vowel, '-' rest). Returns (start_ms, samples)."""
        np, F = self.np, self.frame
        for n in notes:
            n['end'] = n['start'] + n['dur']
        words = []
        for n in notes:
            if n['lyric'].startswith('+') and words:
                words[-1]['notes'].append(n)
            else:
                words.append({'notes': [n], 'sym': ['SP'] if n['lyric'] == '-' else list(n['sounds'])})
        # each vowel (or a glide before it) starts a note; leading consonants go before the note
        groups = [{'pos': None, 'tone': notes[0]['midi'], 'ph': ['SP']}]
        for w in words:
            sym = w['sym']
            starts = [False] * len(sym)
            if not any(self.vowel(s) for s in sym):
                starts[0] = True
            for i, s in enumerate(sym):
                if self.vowel(s):
                    if i >= 2 and self.glide(sym[i - 1]) and not self.vowel(sym[i - 2]):
                        starts[i - 1] = True
                    else:
                        starts[i] = True
            sung = [n for n in w['notes'] if not n['lyric'].startswith('+~')]
            k, cur = 0, groups[-1]
            for i, s in enumerate(sym):
                if starts[i] and k < len(sung):
                    cur = {'pos': sung[k]['start'], 'tone': sung[k]['midi'], 'ph': []}
                    groups.append(cur); k += 1
                cur['ph'].append(s)
        groups.append({'pos': notes[-1]['end'], 'tone': notes[-1]['midi'], 'ph': []})
        groups[0]['pos'] = groups[1]['pos'] - 500

        ph = [p for g in groups[:-1] for p in g['ph']]
        tokens = np.array([[self.tok_dur[p] for p in ph]], dtype=np.int64)
        word_div = np.array([[len(g['ph']) for g in groups[:-1]]], dtype=np.int64)
        word_dur = np.array([self.frames([groups[i + 1]['pos'] - groups[i]['pos'] for i in range(len(groups) - 1)])], dtype=np.int64)
        enc, mask = self.ling.run(None, {'tokens': tokens, 'word_div': word_div, 'word_dur': word_dur})
        ph_midi = np.array([[g['tone'] for g in groups[:-1] for _ in g['ph']]], dtype=np.int64)
        spk = self.emb(self.durc, self.P('dsdur'), color)
        inputs = {'encoder_out': enc, 'x_masks': mask, 'ph_midi': ph_midi, 'spk_embed': np.tile(spk, (1, len(ph), 1))}
        names = {i.name for i in self.dur.get_inputs()}
        if 'word_div' in names:
            inputs.update(word_div=word_div, word_dur=word_dur)
        dur = self.dur.run(None, {k: v for k, v in inputs.items() if k in names})[0][0].astype(np.float64)

        def stretch(src, ratio, end):
            start = end - src.sum() * ratio
            return list(start + np.concatenate([[0], np.cumsum(src * ratio)])[:-1])
        cum = np.cumsum([len(g['ph']) for g in groups])
        align = [(cum[k], groups[k + 1]['pos']) for k in range(len(groups) - 1)]
        pos = stretch(dur[1:align[0][0]], F, align[0][1])
        for (i0, p0), (i1, p1) in zip(align, align[1:]):
            grp = dur[i0:i1]
            pos += stretch(grp, (p1 - p0) / max(grp.sum(), 1e-6), p1)
        phones = [{'ph': ph[i], 'start': pos[i - 1]} for i in range(1, len(ph))]
        for i, p in enumerate(phones):
            p['end'] = phones[i + 1]['start'] if i + 1 < len(phones) else notes[-1]['end']

        start_ms = phones[0]['start'] - HEAD * F
        seg = [('SP', HEAD * F)] + [(p['ph'], p['end'] - p['start']) for p in phones] + [('SP', TAIL * F)]
        ph_dur = np.array([self.frames([s[1] for s in seg])], dtype=np.int64)
        T = int(ph_dur.sum())
        nd, nm, nr = [notes[0]['start'] - start_ms], [notes[0]['midi']], [True]
        for n in notes:
            nd.append(n['dur']); nm.append(n['midi'])
            if n['lyric'].startswith('+'):
                nr.append(nr[-1])
            else:
                here = [p for p in phones if p['end'] > n['start'] + 1 and p['start'] < n['end'] - 1]
                nr.append(not here or all(p['ph'] in ('SP', 'AP') or not self.vowel(p['ph']) for p in here))
        nd.append(TAIL * F); nm.append(notes[-1]['midi']); nr.append(True)
        note_dur = self.frames(nd)
        note_dur[-1] += T - sum(note_dur)

        enc, _ = self.pling.run(None, {'tokens': np.array([[self.tok_pit[s[0]] for s in seg]], dtype=np.int64), 'ph_dur': ph_dur})
        pin = {
            'encoder_out': enc, 'ph_dur': ph_dur, 'note_midi': np.array([nm], dtype=np.float32),
            'note_rest': np.array([nr], dtype=bool), 'note_dur': np.array([note_dur], dtype=np.int64),
            'pitch': np.full((1, T), 60, np.float32), 'expr': np.ones((1, T), np.float32),
            'retake': np.ones((1, T), bool), 'spk_embed': np.tile(self.emb(self.pitc, self.P('dspitch'), color), (1, T, 1)),
            'steps': np.array(PITCH_STEPS, dtype=np.int64)}
        names = {i.name for i in self.pitch.get_inputs()}
        pitch = self.pitch.run(None, {k: v for k, v in pin.items() if k in names})[0]
        f0 = (440 * 2 ** ((pitch - 69) / 12)).astype(np.float32)

        ain = {
            'tokens': np.array([[self.tok_ac[s[0]] for s in seg]], dtype=np.int64), 'durations': ph_dur, 'f0': f0,
            'gender': np.full((1, T), formant, np.float32), 'velocity': np.ones((1, T), np.float32),
            'spk_embed': np.tile(self.emb(self.root, self.vb, color), (1, T, 1)),
            'depth': np.array(self.depth, dtype=np.float32), 'steps': np.array(STEPS, dtype=np.int64)}
        names = {i.name for i in self.acoustic.get_inputs()}
        mel = self.acoustic.run(None, {k: v for k, v in ain.items() if k in names})[0] * self.mel_k
        wav = self.vocoder.run(None, {'mel': mel.astype(np.float32), 'f0': f0})[0][0]
        return start_ms, wav


def phrases(part, sounds):
    """The line's notes as renderer phrases: split at rests longer than PHRASE_GAP, shorter
    rests filled with silence."""
    out, cur, prev_end = [], [], None
    for n in sorted(part['notes'], key=lambda n: n['t']):
        start, dur = n['t'] * 1000, n['d'] * 1000
        if prev_end is not None and start - prev_end > PHRASE_GAP * 1000:
            out.append(cur); cur = []
        elif prev_end is not None and start - prev_end > 1:
            cur.append({'start': prev_end, 'dur': start - prev_end, 'midi': cur[-1]['midi'], 'lyric': '-'})
        k = n['kind']
        lyric = '+~' if k == 'hold' else '+' if k in ('middle', 'end') else 'w'
        note = {'start': start, 'dur': dur, 'midi': n['midi'], 'lyric': lyric}
        if lyric == 'w':
            note['sounds'] = sounds[n['word']]
        cur.append(note)
        prev_end = start + dur
    if cur:
        out.append(cur)
    return out


def render(cache, jobs_path, out_dir, cpu):
    import numpy as np, soundfile as sf
    jobs = json.load(open(jobs_path, encoding='utf-8'))
    words = load_cmudict(fetch(cache, 'cmudict'))
    unknown, sounds = set(), {}
    for part in jobs['parts']:
        s = []
        for w in part['words']:
            got = w.get('sounds') or words.get(w['text'])
            if not got:
                unknown.add(w['text'])
            s.append(got)
        sounds[part['key']] = s
    if unknown:
        print(json.dumps({'unknown': sorted(unknown)}), flush=True)
        return 3
    vb = find_config(fetch(cache, VOICEBANK), 'acoustic')
    voc = find_config(fetch(cache, VOCODER), 'model')
    singer = Singer(vb, voc, cpu)
    log(f'Voicebank loaded ({singer.provider.replace("ExecutionProvider", "")}).')
    os.makedirs(out_dir, exist_ok=True)
    for part in jobs['parts']:
        color = (part.get('color') or singer.colors()[0]).lower()
        if color not in singer.colors():
            print(json.dumps({'key': part['key'], 'error': f'There is no voice color "{color}". Colors: {", ".join(singer.colors())}.'}), flush=True)
            continue
        log(f'Singing {part["key"]} ({part["dur"]:.1f} s)')
        rendered = [singer.phrase(ph, color, float(part.get('formant') or 0)) for ph in phrases(part, sounds[part['key']])]
        first = min(s for s, _ in rendered)
        length = max(int(round((s - first) / 1000 * singer.sr)) + len(w) for s, w in rendered)
        clip = np.zeros(length, np.float32)
        for s, w in rendered:
            i = int(round((s - first) / 1000 * singer.sr))
            clip[i:i + len(w)] += w
        sf.write(os.path.join(out_dir, part['file']), clip, singer.sr, format='OGG', subtype='VORBIS')
        print(json.dumps({'key': part['key'], 'file': part['file'], 'offset': round(first / 1000, 4),
                          'duration': round(length / singer.sr, 4)}), flush=True)
    return 0


if __name__ == '__main__':
    a = sys.argv[1:]
    if len(a) < 4 or a[0] != 'render':
        sys.exit(__doc__)
    sys.exit(render(a[1], a[2], a[3], '--cpu' in a[4:]))
