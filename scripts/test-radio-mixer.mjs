// Self-check for RadioBroadcastMixer: node scripts/test-radio-mixer.mjs
import assert from 'node:assert/strict';
import {
  DUCK_DOWN_TC,
  DUCK_UP_TC,
  MIC_IN_TC,
  MIC_OUT_TC,
  RadioBroadcastMixer,
} from '../src/lib/radioMixer.ts';

function makeAudioParam(initial = 0) {
  const calls = [];
  return {
    value: initial,
    calls,
    cancelAndHoldAtTime(t) {
      calls.push({ op: 'hold', t });
    },
    cancelScheduledValues(t) {
      calls.push({ op: 'cancel', t });
    },
    setValueAtTime(v, t) {
      this.value = v;
      calls.push({ op: 'set', v, t });
    },
    setTargetAtTime(v, t, tc) {
      this.value = v;
      calls.push({ op: 'target', v, t, tc });
    },
    lastTarget() {
      for (let i = calls.length - 1; i >= 0; i--) {
        if (calls[i].op === 'target') return calls[i];
      }
      return null;
    },
  };
}

function makeNode(kind, extra = {}) {
  const connected = [];
  return {
    kind,
    connected,
    disconnected: false,
    connect(dest) {
      connected.push(dest);
      return dest;
    },
    disconnect() {
      this.disconnected = true;
    },
    ...extra,
  };
}

function makeFakeAudioContext() {
  const gains = [];
  const created = { mediaSources: [], analysers: [] };
  const destination = makeNode('destination');
  const stream = { id: 'broadcast-stream' };
  const ctx = {
    state: 'running',
    currentTime: 10,
    destination,
    resumeCalled: 0,
    closed: false,
    resume() {
      this.resumeCalled++;
      this.state = 'running';
      return Promise.resolve();
    },
    close() {
      this.closed = true;
      this.state = 'closed';
      return Promise.resolve();
    },
    createMediaElementSource() {
      return makeNode('mediaElementSource');
    },
    createMediaStreamSource(s) {
      const node = makeNode('mediaStreamSource', { stream: s });
      created.mediaSources.push(node);
      return node;
    },
    createGain() {
      const node = makeNode('gain', { gain: makeAudioParam(1) });
      gains.push(node);
      return node;
    },
    createDynamicsCompressor() {
      return makeNode('compressor', {
        threshold: makeAudioParam(-24),
        knee: makeAudioParam(30),
        ratio: makeAudioParam(12),
        attack: makeAudioParam(0.003),
        release: makeAudioParam(0.25),
      });
    },
    createAnalyser() {
      const node = makeNode('analyser', {
        fftSize: 2048,
        smoothingTimeConstant: 0.8,
        getFloatTimeDomainData(buf) {
          buf.fill(0);
          buf[0] = 0.5;
        },
      });
      created.analysers.push(node);
      return node;
    },
    createMediaStreamDestination() {
      return makeNode('streamDestination', { stream });
    },
  };
  return { ctx, gains, created, stream };
}

function makeFakeMicStream() {
  const listeners = new Map();
  let stopped = false;
  const track = {
    kind: 'audio',
    label: 'Fake Mic',
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    stop() {
      stopped = true;
    },
    emit(type) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
    isStopped: () => stopped,
    listenerCount: (type) => listeners.get(type)?.size ?? 0,
  };
  return {
    stream: {
      getAudioTracks: () => [track],
      getTracks: () => [track],
    },
    track,
  };
}

// 1. Initial gains and flags
{
  const { ctx, gains, stream } = makeFakeAudioContext();
  const mixer = new RadioBroadcastMixer({}, { createAudioContext: () => ctx });
  const [musicGain, micGain] = gains;

  assert.equal(mixer.stream, stream);
  assert.equal(musicGain.gain.value, 1);
  assert.equal(micGain.gain.value, 0);
  assert.equal(mixer.armed, false);
  assert.equal(mixer.talking, false);
  assert.equal(mixer.duckLevel, 0.2);
  assert.equal(mixer.micVolume, 1.0);
  assert.equal(mixer.getMicLevel(), 0);

  // 2. setTalking(true) while disarmed returns false and does not duck music
  assert.equal(mixer.setTalking(true), false);
  assert.equal(mixer.talking, false);
  assert.equal(musicGain.gain.calls.length, 0);
  assert.equal(micGain.gain.calls.length, 0);

  // 3. armMic(stream) attaches mic with micGain = 0 and sets armed = true
  const { stream: micStream, track } = makeFakeMicStream();
  mixer.armMic(micStream);
  const keepAlive = gains[2];
  assert.equal(mixer.armed, true);
  assert.equal(micGain.gain.value, 0);
  assert.equal(keepAlive.gain.value, 0);
  assert.deepEqual(keepAlive.connected, [ctx.destination]);
  assert.equal(mixer.getMicLevel(), 0.5);

  // 4. setTalking(true) ramps music down to duckLevel and mic up to micVolume
  ctx.currentTime = 12;
  assert.equal(mixer.setTalking(true), true);
  assert.equal(mixer.talking, true);
  assert.deepEqual(musicGain.gain.lastTarget(), { op: 'target', v: 0.2, t: 12, tc: DUCK_DOWN_TC });
  assert.deepEqual(micGain.gain.lastTarget(), { op: 'target', v: 1.0, t: 12, tc: MIC_IN_TC });

  // 5. setDuckLevel / setMicVolume live while talking
  ctx.currentTime = 13;
  mixer.setDuckLevel(0.1);
  mixer.setMicVolume(1.5);
  assert.deepEqual(musicGain.gain.lastTarget(), { op: 'target', v: 0.1, t: 13, tc: 0.03 });
  assert.deepEqual(micGain.gain.lastTarget(), { op: 'target', v: 1.5, t: 13, tc: 0.02 });

  // 6. setTalking(false) ramps mic to 0 and music back to 1
  ctx.currentTime = 14;
  assert.equal(mixer.setTalking(false), false);
  assert.equal(mixer.talking, false);
  assert.deepEqual(micGain.gain.lastTarget(), { op: 'target', v: 0, t: 14, tc: MIC_OUT_TC });
  assert.deepEqual(musicGain.gain.lastTarget(), { op: 'target', v: 1, t: 14, tc: DUCK_UP_TC });

  // While NOT talking, changing duck/mic sliders does not alter current 1 / 0 targets
  const musicCallsBefore = musicGain.gain.calls.length;
  const micCallsBefore = micGain.gain.calls.length;
  mixer.setDuckLevel(0.35);
  mixer.setMicVolume(0.8);
  assert.equal(mixer.duckLevel, 0.35);
  assert.equal(mixer.micVolume, 0.8);
  assert.equal(musicGain.gain.calls.length, musicCallsBefore);
  assert.equal(micGain.gain.calls.length, micCallsBefore);

  // 7. disarmMic() while talking restores musicGain to 1, mutes mic, stops tracks, disconnects nodes
  ctx.currentTime = 15;
  assert.equal(mixer.setTalking(true), true);
  ctx.currentTime = 16;
  mixer.disarmMic();
  assert.equal(mixer.armed, false);
  assert.equal(mixer.talking, false);
  assert.deepEqual(musicGain.gain.lastTarget(), { op: 'target', v: 1, t: 16, tc: DUCK_UP_TC });
  assert.deepEqual(micGain.gain.lastTarget(), { op: 'target', v: 0, t: 16, tc: MIC_OUT_TC });
  assert.equal(track.isStopped(), true);
  assert.equal(track.listenerCount('ended'), 0);
  assert.equal(ctx.closed, false);
  assert.equal(keepAlive.disconnected, true);

  mixer.close();
  assert.equal(ctx.closed, true);
}

// 8. Track 'ended' event while talking auto-disarms, restores musicGain to 1, invokes onEnded
{
  const { ctx, gains } = makeFakeAudioContext();
  const mixer = new RadioBroadcastMixer({}, { createAudioContext: () => ctx });
  const [musicGain, micGain] = gains;
  const { stream: micStream, track } = makeFakeMicStream();
  let endedCalls = 0;

  mixer.armMic(micStream, () => {
    endedCalls++;
  });
  ctx.currentTime = 20;
  mixer.setTalking(true);
  ctx.currentTime = 21;
  track.emit('ended');

  assert.equal(endedCalls, 1);
  assert.equal(mixer.armed, false);
  assert.equal(mixer.talking, false);
  assert.deepEqual(musicGain.gain.lastTarget(), { op: 'target', v: 1, t: 21, tc: DUCK_UP_TC });
  assert.deepEqual(micGain.gain.lastTarget(), { op: 'target', v: 0, t: 21, tc: MIC_OUT_TC });
  assert.equal(track.isStopped(), true);
}

console.log('radio mixer: ok');
