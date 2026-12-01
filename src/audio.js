//AudioBus: music + SFX for the web port, ported from the engine's sound layer
//(sound/sound.cpp). The engine uses OpenAL with AL_LINEAR_DISTANCE_CLAMPED,
//min/max 10/5000 m, Doppler 0.1 (sound.cpp:17-18, 65-66) — mirrored here with
//THREE.PositionalAudio (linear distance model, ref 10, max 5000, rolloff 1).
//Music/UI cues are 2D (listener-relative); world SFX are 3D one-shots at pos.
//
//Buffer layout comes from tools/convert.py --sound (public/assets/sound/):
//sound.json {cue: {files:[<cue>.<n>.<wav|ogg>], loopStart, loopEnd,
//type: "3d"|"2d"}} — cue names map 1:1 to the engine's ACB cue table
//(verified name→wave-id identical to the engine's in-memory table via
//tools/ref/cue_oracle.cpp + tools/cue_compare.py).
//
//Module is node-safe: everything browser/DOM/WebAudio is guarded behind
//typeof window checks so mission_smoke imports stay clean in node.

import * as THREE from 'three';

const IS_BROWSER = typeof window !== 'undefined' && typeof document !== 'undefined';

//demo.cpp:191, 238-240 — the 7 mission BGM names (music lives in DATA10.PAC,
//absent from the pack; forward-compat only: files dropped into
//public/assets/music/BGM_<name>.ogg|wav|mp3 are picked up automatically).
export const MUSIC_NAMES = [
  'BGM_menu', 'BGM_ms10_08', 'BGM_ms06', 'BGM_ms08x',
  'BGM_ms11a', 'BGM_ms11b', 'BGM_ms12_02',
];

//engine loop wiring (plane.cpp:180-243). The cue-table oracle
//(tools/ref/cue_oracle.cpp — the engine's own load_cues) says f15.acb's
//canonical loop cues point to: 75p→wave 1, JET_REAR→wave 0,
//VULCAN_REAR→wave 9, JET_REAR_AB→wave 4. The user's ear, however, is the
//spec here: the waveform that sounds like the engine loop is f15.acb wave 8
//(cue NOZZLE_OPEN_SLOW, variant index 1 — .1/.2 are the same wave), and the
//machine-gun waveform is game.acb wave 28 (cue ms11b_EXPLO_AIR, variant
//index 2). Both picked waveforms carry HCA loop markers; 75p's wave 1 does
//not even loop. Both cues hold several random variants, so loops must pin
//each exported cue now contains exactly the variants the game plays
//(convert.py USED_SOUNDS), so loops simply take buffers[0].
export const ENGINE_CUE = 'NOZZLE_OPEN_SLOW'; //engine loop (wave 8), volume = get_thrust()
export const AB_CUE = 'JET_REAR_AB';         //afterburner loop (wave 4), volume = get_ab()
export const GUN_CUE = 'ms11b_EXPLO_AIR';    //gun loop while firing (wave 28)
//cues decoded before `ready` flips — everything the game plays at start
export const ESSENTIAL_CUES = [
  ENGINE_CUE, AB_CUE, GUN_CUE,
  'SHOT_MSL', 'MISL_HIT', 'HUD_WEP_CHANGE_NORMAL',
  'MISSION_CLEAR', 'MISSION_FAILED', 'PLAYER_CRASH_AIRPLANE',
];

//exact loop variant indices (loops must NOT random-pick a variant)

const MAX_3D_ONESHOTS = 16;
const LS_MASTER = 'oh_master';
const LS_MUSIC = 'oh_music';

function clamp01(v) { return Math.max(0, Math.min(1, v)); }

class AudioBus {
  constructor() {
    this.listener = null;       //THREE.AudioListener (created lazily)
    this.masterGain = null;     //GainNode after master volume
    this.musicGain = null;
    this.ready = false;         //sound.json + all buffers decoded
    this.defs = {};             //cue name → {files, loopStart, loopEnd, type}
    this.buffers = {};          //cue name → [AudioBuffer] (variants)
    this.loops = new Map();     //cue name → looped THREE.Audio/PositionalAudio
    this.oneshots = new Map();  //cue name → pool of 3D one-shot instances
    this.active3d = 0;
    this.music = null;          //current music source
    this.musicName = null;
    this.masterVolume = clamp01(parseFloat(IS_BROWSER ? localStorage.getItem(LS_MASTER) : 1) || 1);
    this.musicVolume = clamp01(parseFloat(IS_BROWSER ? localStorage.getItem(LS_MUSIC) : 0.5) || 0.5);
    this._warnedContext = false;
    this._warnedMusic = false;
    this._warnedCue = {};
    this._gestureBound = false;
    this.debugPlayed = {}; //cue name → times played (headless verification)
  }

  //--- boot -------------------------------------------------------------------

  async init() {
    if (this.ready || !IS_BROWSER) return;
    //listener/context may be created before a user gesture (it starts
    //suspended); we resume on the first keydown/click (autoplay policy)
    this.listener = new THREE.AudioListener();
    const ctx = this.listener.context;
    //master volume = the listener's gain (affects every cue); the music bus
    //is a separate gain feeding the listener input
    this.listener.setMasterVolume(this.masterVolume);
    this.musicGain = ctx.createGain();
    this.musicGain.gain.value = this.musicVolume;
    this.musicGain.connect(this.listener.getInput());
    //dynamics compressor before the destination: the engine loop runs hot
    //(near full-scale PCM) and launch/explosion one-shots stack on top —
    //without it the mix hard-clips (the "buffer overflow" crackle)
    {
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -12;
      comp.knee.value = 20;
      comp.ratio.value = 6;
      comp.attack.value = 0.003;
      comp.release.value = 0.25;
      try {
        this.listener.gain.disconnect();
        this.listener.gain.connect(comp);
        comp.connect(ctx.destination);
      } catch (e) { /*older three: gain already chained — skip */ }
    }
    this._bindGesture();

    let doc = null;
    try {
      const r = await fetch('/assets/sound/sound.json');
      if (r.ok) doc = await r.json();
    } catch (e) {
      console.warn('audio: sound.json missing — sound disabled', e && e.message);
    }
    if (!doc) {
      console.warn('audio: no cue table; run tools/convert.py --sound');
      return;
    }
    this.defs = doc;
    let loaded = 0;
    const decodeCue = async (name) => {
      const def = this.defs[name];
      if (!def || this.buffers[name]) return;
      this.buffers[name] = [];
      for (const file of def.files) {
        try {
          const r = await fetch('/assets/sound/' + file);
          if (!r.ok) continue;
          const buf = await ctx.decodeAudioData(await r.arrayBuffer());
          this.buffers[name].push(buf);
          loaded++;
        } catch (e) {
          console.warn('audio: decode failed for', file, e && e.message);
        }
      }
      if (!this.buffers[name].length) delete this.buffers[name];
    };
    //decode order: the cues the game actually plays FIRST (loops + wired
    //one-shots) so audio is live within ~a second of boot; the remaining
    //~540 waveforms decode in the background. Decoding everything before
    //flipping `ready` left the game silent for the first seconds of play.
    for (const n of ESSENTIAL_CUES) await decodeCue(n);
    this.ready = true;
    console.log(`audio: ready — essential cues live (${Object.keys(this.buffers).length})`);
    //background: everything else + music probe
    this._background = (async () => {
      for (const name of Object.keys(this.defs)) await decodeCue(name);
      const music = await this._probeMusic();
      console.log(`audio: all ${loaded} buffers, ${Object.keys(this.buffers).length} cues` +
        (music ? `, music: ${music}` : ', music: ABSENT (no BGM_* files in public/assets/music — drop them in later; running silent)'));
    })();
  }

  _bindGesture() {
    if (!IS_BROWSER || this._gestureBound) return;
    this._gestureBound = true;
    const resume = () => {
      const ctx = this.listener.context;
      if (ctx.state === 'suspended') ctx.resume();
    };
    //one-time listeners on the first user gesture of any kind
    const opts = { once: true };
    for (const ev of ['keydown', 'mousedown', 'pointerdown', 'touchstart'])
      addEventListener(ev, resume, opts);
  }

  get running() {
    return this.listener && this.listener.context.state === 'running';
  }

  //game pause: suspend the WHOLE context — every loop/one-shot/music stops,
  //resume() brings them back exactly where they were
  setPaused(v) {
    if (!this.listener) return;
    const ctx = this.listener.context;
    if (v && ctx.state === 'running') ctx.suspend();
    else if (!v && ctx.state === 'suspended' && this.ready) ctx.resume();
  }

  _checkContext() {
    if (!this.ready) return false;
    if (!this.running) {
      if (!this._warnedContext) {
        console.log('audio: context suspended until first user gesture — cue calls skipped');
        this._warnedContext = true;
      }
      return false;
    }
    return true;
  }

  //--- cue playing ------------------------------------------------------------

  //opts: {pos?: THREE.Vector3-like, volume=1, loop=false}
  playCue(name, opts = {}) {
    if (!this.ready) return null; //still decoding — skip silently
    if (!this.buffers[name]) {
      if (!this._warnedCue[name]) {
        this._warnedCue[name] = true;
        console.warn('audio: cue not available:', name);
      }
      return null;
    }
    if (!this._checkContext()) return null;
    const def = this.defs[name];
    const vol = opts.volume === undefined ? 1 : opts.volume;
    const bufs = this.buffers[name];
    //variant selection: engine call-site index ranges (sound.json
    //"variants", e.g. MISL_HIT 2-4, SHOT_MSL 0-2) — cues may carry unused
    //wave_ids outside the range the engine ever plays
    let buf;
    const vr = def.variants;
    if (Array.isArray(vr) && bufs.length > 1) {
      const lo = Math.max(0, Math.min(vr[0], bufs.length - 1));
      const hi = Math.max(lo, Math.min(vr[1], bufs.length - 1));
      buf = bufs[lo + ((Math.random() * (hi - lo + 1)) | 0)];
    } else {
      buf = bufs[(Math.random() * bufs.length) | 0]; //random variants
    }
    if (def.type === '2d' || !opts.pos) {
      const s = new THREE.Audio(this.listener);
      s.setBuffer(buf);
      s.setVolume(vol);
      this._applyLoop(s, def, opts.loop);
      s.play();
      this.debugPlayed[name] = (this.debugPlayed[name] || 0) + 1;
      return s;
    }
    //3D one-shot (engine: sound.cpp:459+ world one-shots at pos)
    if (this.active3d >= MAX_3D_ONESHOTS) return null; //voice cap
    const s = this._pooled3d(name);
    if (!s) return null;
    s.setBuffer(buf);
    s.position.copy(opts.pos);
    s.setVolume(vol);
    this._applyLoop(s, def, opts.loop);
    s.play();
    this.debugPlayed[name] = (this.debugPlayed[name] || 0) + 1;
    this.active3d++;
    //keep three's isPlaying bookkeeping, add the voice-count decrement
    s.onEnded = () => { s.isPlaying = false; this.active3d--; };
    return s;
  }

  _pooled3d(name) {
    let pool = this.oneshots.get(name);
    if (!pool) { pool = []; this.oneshots.set(name, pool); }
    let s = pool.find(p => !p.isPlaying);
    if (!s) {
      if (pool.length >= 4) return null; //per-name pool cap
      s = new THREE.PositionalAudio(this.listener);
      s.setDistanceModel('linear');
      s.setRefDistance(10);       //sound.cpp:17 min_distance
      s.setMaxDistance(5000);     //sound.cpp:18 max_distance
      s.setRolloffFactor(1);
      pool.push(s);
    }
    return s;
  }

  _applyLoop(source, def, loop) {
    if (loop || def.loopStart != null) {
      source.setLoop(true);
      if (def.loopStart != null) {
        source.setLoopStart(def.loopStart / source.buffer.sampleRate);
        source.setLoopEnd((def.loopEnd || source.buffer.duration) / source.buffer.sampleRate);
      }
    }
  }

  //--- loops (engine/AB/gun — volume set per frame, no crossfade) -------------

  setLoopVolume(name, v) {
    //direct gain set (engine sound.cpp:180-190 sets AL_GAIN per frame).
    //v <= 0 stops the loop entirely (gun/AB start-stop behavior).
    if (!this.ready || !this.buffers[name]) return;
    if (!this._checkContext()) return;
    const cur = this.loops.get(name);
    if (v <= 0) {
      if (cur) { this.stopCue(name); }
      return;
    }
    if (!cur) {
      //3D loop attached at the player position each frame? the engine plays
      //the engine loops relative to the player — 2D is equivalent for the
      //local player, so use the listener bus
      const bufs = this.buffers[name];
      //loop variant: the exported set IS the play set
      //(loops must not random-pick; e.g. NOZZLE_OPEN_SLOW.1 = the
      //user-auditioned engine waveform, ms11b_EXPLO_AIR.2 = the gun),
      //otherwise variant 0
      const buf = bufs[0];
      const s = new THREE.Audio(this.listener);
      s.setBuffer(buf);
      this._applyLoop(s, this.defs[name], true);
      s.setVolume(v);
      s.play();
      this.loops.set(name, s);
      return;
    }
    cur.setVolume(v);
  }

  stopCue(name) {
    const s = this.loops.get(name);
    if (s) {
      s.stop();
      s.disconnect();
      this.loops.delete(name);
    }
  }

  stopAllLoops() {
    for (const name of [...this.loops.keys()]) this.stopCue(name);
  }

  //--- music ------------------------------------------------------------------

  async _probeMusic() {
    for (const n of MUSIC_NAMES) {
      if (await this._musicUrl(n)) return n;
    }
    return null;
  }

  async _musicUrl(name) {
    for (const ext of ['ogg', 'wav', 'mp3']) {
      try {
        //GET + content-type check: dev-server SPA fallback would answer
        //200/text-html for any HEAD on a missing path
        const r = await fetch(`/assets/music/${name}.${ext}`);
        if (r.ok) {
          const ct = r.headers.get('content-type') || '';
          if (!ct.includes('text/html')) return `/assets/music/${name}.${ext}`;
        }
      } catch { /* no file */ }
    }
    return null;
  }

  async playMusic(name) {
    if (!IS_BROWSER) return;
    const url = await this._musicUrl(name);
    if (!url) {
      if (!this._warnedMusic) {
        this._warnedMusic = true;
        console.log(`audio: music "${name}" not present (needs the original DATA10.PAC) — running silent`);
      }
      return;
    }
    if (!this._checkContext()) return;
    this.stopMusic();
    try {
      const r = await fetch(url);
      const ctx = this.listener.context;
      const buf = await ctx.decodeAudioData(await r.arrayBuffer());
      const s = new THREE.Audio(this.listener);
      s.setBuffer(buf);
      s.setLoop(true);
      s.gain.disconnect();          //route via the music bus
      s.gain.connect(this.musicGain);
      s.setVolume(1);
      s.play();
      this.music = s;
      this.musicName = name;
      console.log('audio: music playing', name);
    } catch (e) {
      console.warn('audio: music failed', name, e && e.message);
    }
  }

  stopMusic() {
    if (this.music) {
      this.music.stop();
      this.music.disconnect();
      this.music = null;
      this.musicName = null;
    }
  }

  //--- volumes (persisted; [ ] master, - = music) ------------------------------
  //key bindings registered from main.js (see README later): '[' / ']' adjust
  //master volume in 0.1 steps, '-' / '=' adjust music volume.

  setMasterVolume(v) {
    this.masterVolume = clamp01(v);
    if (this.listener) this.listener.setMasterVolume(this.masterVolume);
    if (IS_BROWSER) localStorage.setItem(LS_MASTER, String(this.masterVolume));
    return this.masterVolume;
  }

  setMusicVolume(v) {
    this.musicVolume = clamp01(v);
    if (this.musicGain) this.musicGain.gain.value = this.musicVolume;
    if (IS_BROWSER) localStorage.setItem(LS_MUSIC, String(this.musicVolume));
    return this.musicVolume;
  }

  //--- per-frame engine-loop wiring (called from the fixed substep) ------------
  //engine plane.cpp:180-190/219-243: engine loop volume = get_thrust(),
  //afterburner loop volume = get_ab(), gun loop while firing. Cues/variants
  //are the user-auditioned waveforms (convert.py USED_SOUNDS).

  updateEngineLoops(plane, weapons) {
    if (!this.ready) return;
    this.setLoopVolume(ENGINE_CUE, plane.get_thrust());
    this.setLoopVolume(AB_CUE, plane.get_ab() ? 1 : 0);
    this.setLoopVolume(GUN_CUE, weapons && weapons.gunFiring ? 1 : 0);
  }
}

export const audio = new AudioBus();

if (IS_BROWSER) {
  window.__audio = audio; //debug handle for headless verification (CDP)
  //volume keys: [ ] master, - = music (persisted via localStorage)
  addEventListener('keydown', e => {
    if (e.repeat || audio.constructor !== AudioBus) return;
    let v = null, isMaster = false;
    if (e.code === 'BracketLeft') { v = audio.masterVolume - 0.1; isMaster = true; }
    else if (e.code === 'BracketRight') { v = audio.masterVolume + 0.1; isMaster = true; }
    else if (e.code === 'Minus') v = audio.musicVolume - 0.1;
    else if (e.code === 'Equal') v = audio.musicVolume + 0.1;
    if (v === null) return;
    const out = isMaster ? audio.setMasterVolume(v) : audio.setMusicVolume(v);
    console.log(`audio: ${isMaster ? 'master' : 'music'} volume ${(out * 100).toFixed(0)}%`);
    if (audio.onVolumeChange) audio.onVolumeChange(isMaster ? 'MASTER' : 'MUSIC', out);
  });
}
