import assert from 'node:assert/strict';
import test from 'node:test';
import { createSimulatorSession } from '../src/session.mjs';

function mockAdapter() {
  const listeners = Object.fromEntries(['input', 'register', 'frame', 'status', 'error', 'exit'].map(name => [name, new Set()]));
  const adapter = {
    sentInputs: [],
    boot(imageBytes, options = {}) {
      if (typeof options.schedule === 'string') {
        queueMicrotask(() => {
          adapter.emit('input', { tickMs: 10, seq: 1, keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0 });
          adapter.emit('register', { tickMs: 11, seq: 2, regName: 'GPIO1_DR', oldValue: 0, newValue: 0x70 });
          adapter.emit('frame', frameEvent(12, 3, 'bbbbbbbb'));
          adapter.emit('exit', { type: 'exited', code: 0, signal: null });
        });
      }
      return Promise.resolve();
    },
    reset() {},
    destroy() {},
    setInput(state) {
      adapter.sentInputs.push({ ...state });
    },
    emit(type, event) {
      for (const callback of [...listeners[type]]) callback(event);
    },
  };
  for (const type of Object.keys(listeners)) {
    adapter[`on${type[0].toUpperCase()}${type.slice(1)}`] = callback => listeners[type].add(callback);
  }
  return adapter;
}

function frameEvent(tickMs, seq, hash) {
  return {
    tickMs,
    seq,
    frameSeq: seq,
    pixelsWritten: 10,
    nonzeroPixels: 1,
    fbHash: hash,
    rgb565: new Uint8Array(8),
  };
}

function inputEvent(tickMs, seq, state) {
  return { tickMs, seq, keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0, ...state };
}

function registerEvent(tickMs, seq, newValue, oldValue = 0) {
  return { tickMs, seq, regName: 'GPIO1_DR', oldValue, newValue };
}

function interactiveSession() {
  const adapter = mockAdapter();
  return { adapter, session: createSimulatorSession(adapter, { interactiveRecording: true }) };
}

test('interactive capture-off events update latest state without retaining history', () => {
  const { adapter, session } = interactiveSession();
  adapter.emit('input', inputEvent(10, 1, { buttonMask: 1, volume: 7 }));
  adapter.emit('register', registerEvent(11, 2, 0x1234));
  adapter.emit('frame', frameEvent(12, 3, 'aaaaaaaa'));

  assert.equal(session.getControlState().buttonMask, 1);
  assert.equal(session.getControlState().volume, 7);
  assert.equal(session.getRegisters().registers.GPIO1_DR.value, 0x1234);
  assert.equal(session.getFrame().fbHash, 'aaaaaaaa');
  assert.equal(session.getTimeline().events.length, 0);
  assert.equal(session.getTimeline().frameSnapshots.length, 0);
  const diagnostics = session.getDiagnostics();
  assert.equal(diagnostics.retainedLiveInputs, 0);
  assert.equal(diagnostics.retainedFrameSnapshots, 0);
  assert.equal(diagnostics.pendingInputEchoes, 0);
});

test('recording interval uses snapshot baselines and retains only in-window events', () => {
  const { adapter, session } = interactiveSession();
  adapter.emit('input', inputEvent(10, 1, { buttonMask: 1, volume: 7 }));
  adapter.emit('register', registerEvent(11, 2, 0x1000));
  adapter.emit('frame', frameEvent(12, 3, 'aaaaaaaa'));

  const started = session.startRecording();
  assert.deepEqual(started, { active: true, startTickMs: 12, endTickMs: null });
  assert.deepEqual(session.getRecordingBaselineControls(), { keyMask: 0, buttonMask: 1, rotarySteps: 0, volume: 7 });

  adapter.emit('input', inputEvent(20, 4, { buttonMask: 0, volume: 7 }));
  adapter.emit('register', registerEvent(21, 5, 0x2000, 0x1000));
  adapter.emit('frame', frameEvent(22, 6, 'bbbbbbbb'));

  const timeline = session.getTimeline();
  assert.deepEqual(timeline.events.map(event => [event.type, event.tickMs]), [
    ['input', 20],
    ['register', 21],
    ['frame', 22],
  ]);
  assert.equal(session.getRegisters(12).registers.GPIO1_DR.value, 0x1000);
  assert.equal(session.getRegisters(21).registers.GPIO1_DR.value, 0x2000);
  assert.equal(session.getFrame(12).fbHash, 'aaaaaaaa');
  assert.equal(session.getFrame(22).fbHash, 'bbbbbbbb');
});

test('stop freezes interval history while latest live state continues advancing', () => {
  const { adapter, session } = interactiveSession();
  adapter.emit('register', registerEvent(10, 1, 0x1000));
  adapter.emit('frame', frameEvent(10, 2, 'aaaaaaaa'));
  session.startRecording();
  adapter.emit('register', registerEvent(20, 3, 0x2000, 0x1000));
  adapter.emit('frame', frameEvent(20, 4, 'bbbbbbbb'));

  const stopped = session.stopRecording();
  assert.deepEqual(stopped, { active: false, startTickMs: 10, endTickMs: 20 });
  const eventCount = session.getTimeline().events.length;
  const frameCount = session.getTimeline().frameSnapshots.length;

  adapter.emit('input', inputEvent(30, 5, { buttonMask: 2 }));
  adapter.emit('register', registerEvent(31, 6, 0x3000, 0x2000));
  adapter.emit('frame', frameEvent(32, 7, 'cccccccc'));

  assert.equal(session.getTimeline().events.length, eventCount);
  assert.equal(session.getTimeline().frameSnapshots.length, frameCount);
  assert.equal(session.getRegisters().registers.GPIO1_DR.value, 0x3000);
  assert.equal(session.getFrame().fbHash, 'cccccccc');
  assert.equal(session.getFrame(20).fbHash, 'bbbbbbbb');
});

test('next start replaces the prior interval and reset returns to empty capture', () => {
  const { adapter, session } = interactiveSession();
  adapter.emit('register', registerEvent(10, 1, 0x1000));
  session.startRecording();
  adapter.emit('register', registerEvent(20, 2, 0x2000, 0x1000));
  session.stopRecording();
  assert.equal(session.getTimeline().events.length, 1);

  adapter.emit('register', registerEvent(30, 3, 0x3000, 0x2000));
  session.startRecording();
  adapter.emit('register', registerEvent(40, 4, 0x4000, 0x3000));
  assert.deepEqual(session.getTimeline().events.map(event => event.tickMs), [40]);
  assert.equal(session.getRecording().startTickMs, 30);

  session.reset();
  assert.equal(session.getRecording(), null);
  assert.equal(session.getTimeline().events.length, 0);
  assert.equal(session.getFrame(), null);
  assert.equal(session.getRegisters().registers.GPIO1_DR.observed, false);
});

test('interactive sessions reject scenario export and duplicate or replay recording starts', async () => {
  const { adapter, session } = interactiveSession();
  assert.throws(() => session.exportScenario('inspection'), /inspection, not replay from reset/);
  session.startRecording();
  assert.throws(() => session.startRecording(), /already active/);
  session.stopRecording();

  await session.boot(new Uint8Array([1, 2, 3]));
  const replay = session.replayScenario({
    schemaVersion: 'uv008.scenario.v1',
    name: 'explicit-replay',
    initialState: { mode: 'reset' },
    seed: 0,
    stopTickMs: 20,
    firmwareRef: {},
    inputs: [],
  });
  assert.throws(() => session.startRecording(), /scenario replay is active/);
  const result = await replay;
  assert.equal(result.reason, 'exit');
  assert.ok(result.events.length > 0);
  assert.ok(session.getTimeline().events.length > 0);
  assert.equal(session.getRecording(), null);
  assert.equal(adapter.sentInputs.length, 0);
});

test('forced exit does not freeze a replacement interval and destroyed natural exit is ignored', () => {
  const { adapter, session } = interactiveSession();
  adapter.emit('register', registerEvent(10, 1, 0x1000));
  session.startRecording();
  adapter.emit('register', registerEvent(20, 2, 0x2000, 0x1000));
  adapter.emit('exit', { type: 'exited', code: 0, signal: null, forced: true });
  assert.equal(session.getRecording().active, true);
  assert.equal(session.getRecording().endTickMs, null);

  session.destroy();
  assert.doesNotThrow(() => adapter.emit('exit', { type: 'exited', code: 0, signal: null }));
  assert.equal(session.getRecording().active, true);
});
