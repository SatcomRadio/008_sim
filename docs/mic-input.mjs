import {
  TX_AUDIO_SAMPLE_RATE_HZ,
  createTxAudioBlockAssembler,
  peakAbsInt16,
} from './runtime/m04/tx-audio.mjs';

function floatToInt16(sample) {
  const clipped = Math.max(-1, Math.min(1, Number(sample) || 0));
  return Math.round(clipped * 32767);
}

class LinearResampler {
  constructor(inputRate, outputRate) {
    this.inputRate = inputRate;
    this.outputRate = outputRate;
    this.step = inputRate / outputRate;
    this.reset();
  }

  reset() {
    this.buffer = [];
    this.bufferStart = 0;
    this.nextInputPosition = 0;
  }

  push(samples) {
    for (const sample of samples) this.buffer.push(sample);
    const output = [];
    for (;;) {
      const base = Math.floor(this.nextInputPosition);
      const offset = base - this.bufferStart;
      if (offset < 0 || offset + 1 >= this.buffer.length) break;
      const fraction = this.nextInputPosition - base;
      const first = this.buffer[offset];
      const second = this.buffer[offset + 1];
      output.push(first + (second - first) * fraction);
      this.nextInputPosition += this.step;
    }
    const discardCount = Math.floor(this.nextInputPosition) - 1 - this.bufferStart;
    if (discardCount > 0) {
      this.buffer.splice(0, discardCount);
      this.bufferStart += discardCount;
    }
    return output;
  }
}

function stopStream(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Track cleanup is best-effort during shutdown paths.
    }
  }
}

/**
 * Permission-gated local microphone adapter for the browser TX demo.
 *
 * getUserMedia is called only from enable(). Captured audio is resampled
 * locally to mono 16 kHz signed PCM blocks and delivered to the supplied
 * callback. The adapter never plays the microphone audibly, never uses a
 * network/API route, and never retains completed raw blocks itself.
 */
export function createTxMicrophoneInput({
  onBlock,
  onStateChange,
  isCaptureAdmitted = () => false,
} = {}) {
  if (typeof onBlock !== 'function') throw new TypeError('microphone input requires an onBlock callback');
  let stream = null;
  let audioContext = null;
  let sourceNode = null;
  let workletNode = null;
  let silentGain = null;
  let state = 'disabled';
  let stateDetail = null;
  let generation = 0;
  let blockOrdinal = 0;
  let resampler = null;
  let assembler = null;
  let gateOpen = false;
  let gateToken = 0;

  function notifyState() {
    onStateChange?.({
      state,
      detail: stateDetail,
      generation,
      enabled: state === 'enabled',
    });
  }

  function resetCapturePipeline() {
    resampler?.reset();
    assembler?.discardPartial();
    blockOrdinal = 0;
  }

  function makePipeline(sampleRate) {
    resampler = new LinearResampler(sampleRate, TX_AUDIO_SAMPLE_RATE_HZ);
    assembler = createTxAudioBlockAssembler((samples) => {
      onBlock(samples, {
        ordinal: blockOrdinal++,
        captureGeneration: generation,
        peakAbs: peakAbsInt16(samples),
      });
    });
  }

  function postGate() {
    if (!workletNode) return;
    workletNode.port.postMessage({ type: 'gate', open: gateOpen, token: gateToken });
  }

  function setCaptureGate(open, token = 0) {
    gateOpen = open === true;
    gateToken = gateOpen ? (Number(token) >>> 0) : gateToken;
    postGate();
    if (!gateOpen) resetCapturePipeline();
  }

  function handleChunk(samples, sampleRate, node, token, chunkGateToken) {
    if (node !== workletNode || token !== generation) return;
    if (!gateOpen || chunkGateToken !== gateToken) return;
    if (!isCaptureAdmitted()) {
      resetCapturePipeline();
      return;
    }
    if (!resampler || Math.abs(resampler.inputRate - sampleRate) > 0.5) {
      makePipeline(sampleRate);
    }
    const resampled = resampler.push(samples).map(floatToInt16);
    if (resampled.length) assembler.pushSamples(resampled);
  }

  async function closeAudioGraph() {
    const nodes = [workletNode, sourceNode, silentGain];
    workletNode = null;
    sourceNode = null;
    silentGain = null;
    for (const node of nodes) {
      try {
        node?.disconnect();
      } catch {
        // Nodes may already be disconnected during browser shutdown.
      }
    }
    const context = audioContext;
    audioContext = null;
    if (context && context.state !== 'closed') {
      try {
        await context.close();
      } catch {
        // Closing is best effort on pagehide/reset paths.
      }
    }
  }

  async function disable(reason = 'disabled') {
    setCaptureGate(false);
    const token = ++generation;
    const oldStream = stream;
    stream = null;
    stopStream(oldStream);
    const closing = closeAudioGraph();
    resetCapturePipeline();
    state = reason;
    stateDetail = null;
    notifyState();
    await closing;
    return token === generation;
  }

  async function enable() {
    if (state === 'enabled' || state === 'requesting') return;
    if (!globalThis.isSecureContext || !navigator.mediaDevices?.getUserMedia ||
        typeof AudioWorkletNode === 'undefined' || !globalThis.AudioContext) {
      state = 'unsupported';
      stateDetail = 'secure context, getUserMedia, AudioContext, and AudioWorklet are required';
      notifyState();
      throw new Error(stateDetail);
    }

    const token = ++generation;
    state = 'requesting';
    stateDetail = null;
    notifyState();
    let requestedStream = null;
    try {
      const context = new AudioContext();
      audioContext = context;
      let resumeOutcomePromise = null;
      if (context.state === 'suspended') {
        resumeOutcomePromise = context.resume().then(
          () => ({ ok: true }),
          error => ({ ok: false, error }),
        );
      }
      requestedStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (token !== generation) {
        stopStream(requestedStream);
        return;
      }
      stream = requestedStream;
      if (context.state === 'suspended' && resumeOutcomePromise) {
        let timeoutId = null;
        const timeoutPromise = new Promise(resolve => {
          timeoutId = setTimeout(() => resolve({ ok: false, timeout: true }), 2000);
        });
        const outcome = await Promise.race([resumeOutcomePromise, timeoutPromise]);
        clearTimeout(timeoutId);
        if (token !== generation) return;
        if (outcome.timeout) {
          throw new Error('microphone AudioContext resume timed out; enable the microphone from a user gesture');
        }
        if (!outcome.ok) throw outcome.error;
      }
      if (context.state !== 'running') throw new Error(`microphone AudioContext did not start (${context.state})`);
      await context.audioWorklet.addModule(new URL('./mic-worklet.js', import.meta.url));
      if (token !== generation || stream !== requestedStream) {
        stopStream(requestedStream);
        return;
      }
      sourceNode = context.createMediaStreamSource(stream);
      workletNode = new AudioWorkletNode(context, 'uv008-mic-capture');
      silentGain = context.createGain();
      silentGain.gain.value = 0;
      const node = workletNode;
      node.port.onmessage = event => {
        const data = event.data;
        if (data?.type === 'samples') handleChunk(data.samples, data.sampleRate || context.sampleRate, node, token, data.gateToken);
      };
      sourceNode.connect(workletNode);
      workletNode.connect(silentGain);
      silentGain.connect(context.destination);
      makePipeline(context.sampleRate);
      postGate();
      for (const track of stream.getTracks()) {
        track.addEventListener('ended', () => {
          if (stream && stream.getTracks().includes(track)) void disable('ended');
        });
      }
      state = 'enabled';
      notifyState();
    } catch (error) {
      stopStream(requestedStream);
      if (token !== generation) return;
      const failureGeneration = ++generation;
      setCaptureGate(false);
      stream = null;
      const closing = closeAudioGraph();
      state = error?.name === 'NotAllowedError' || error?.name === 'SecurityError' ? 'denied' : 'error';
      stateDetail = error instanceof Error ? error.message : String(error);
      notifyState();
      await closing;
      if (failureGeneration === generation) throw error;
    }
  }

  return {
    enable,
    disable,
    resetCapturePipeline,
    setCaptureGate,
    getState() {
      return { state, detail: stateDetail, generation, enabled: state === 'enabled' };
    },
  };
}
