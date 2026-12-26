import assert from 'node:assert/strict';
import test from 'node:test';
import { createTxMicrophoneInput } from '../docs/mic-input.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test('cancelled microphone work cannot close a newer capture or overwrite its state', async () => {
  const requests = [];
  const contexts = [];
  const makeNode = () => ({ connect() {}, disconnect() {} });
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: { getUserMedia() {
      const result = deferred();
      requests.push(result);
      return result.promise;
    } } },
  });
  globalThis.isSecureContext = true;
  globalThis.AudioContext = class {
    state = 'running';
    sampleRate = 48000;
    adding = deferred();
    closing = deferred();
    audioWorklet = { addModule: () => this.adding.promise };
    constructor() { contexts.push(this); }
    close() { this.state = 'closed'; return this.closing.promise; }
    createGain() { return { ...makeNode(), gain: {} }; }
    createMediaStreamSource() { return makeNode(); }
  };
  globalThis.AudioWorkletNode = class {
    port = { postMessage() {} };
    connect() {}
    disconnect() {}
  };
  function fakeStream() {
    const track = { ended: null, stopped: false, stop() { this.stopped = true; },
      addEventListener(name, listener) { assert.equal(name, 'ended'); this.ended = listener; } };
    return { track, getTracks: () => [track] };
  }

  const mic = createTxMicrophoneInput({ onBlock: () => assert.fail('no PCM expected') });
  const a = fakeStream();
  const old = mic.enable();
  requests[0].resolve(a);
  await Promise.resolve();
  const cancel = mic.disable('reset');
  assert.ok(a.track.stopped);
  assert.equal(mic.getState().state, 'reset');

  const current = mic.enable();
  const b = fakeStream();
  requests[1].resolve(b);
  contexts[1].adding.resolve();
  await current;
  assert.equal(mic.getState().state, 'enabled');

  contexts[0].adding.reject(new Error('retired worklet'));
  await old;
  contexts[0].closing.resolve();
  await cancel;
  assert.equal(mic.getState().state, 'enabled');
  assert.equal(contexts[1].state, 'running');
  assert.equal(b.track.stopped, false);

  b.track.ended();
  assert.equal(mic.getState().state, 'ended');
  assert.ok(b.track.stopped);
  contexts[1].closing.resolve();

  const denied = mic.enable();
  requests[2].reject(Object.assign(new Error('permission refused'), { name: 'NotAllowedError' }));
  contexts[2].closing.resolve();
  await assert.rejects(denied, /permission refused/);
  assert.equal(mic.getState().state, 'denied');

  const late = mic.enable();
  const lateCancel = mic.disable('reset');
  const c = fakeStream();
  requests[3].resolve(c);
  await late;
  contexts[3].closing.resolve();
  await lateCancel;
  assert.ok(c.track.stopped);
  assert.equal(mic.getState().state, 'reset');
});
