/* global AudioWorkletProcessor, registerProcessor, sampleRate */

class Uv008MicCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.pending = [];
    this.pendingSamples = 0;
    this.flushAtSamples = 512;
    this.gateOpen = false;
    this.gateToken = 0;
    this.port.onmessage = event => {
      const data = event.data;
      if (data?.type !== 'gate') return;
      this.gateOpen = data.open === true;
      this.gateToken = data.token >>> 0;
      if (!this.gateOpen) {
        this.pending = [];
        this.pendingSamples = 0;
      }
    };
  }

  flush() {
    if (!this.pendingSamples) return;
    const mixed = new Float32Array(this.pendingSamples);
    let offset = 0;
    for (const chunk of this.pending) {
      mixed.set(chunk, offset);
      offset += chunk.length;
    }
    this.pending = [];
    this.pendingSamples = 0;
    this.port.postMessage({
      type: 'samples',
      sampleRate,
      samples: mixed,
      gateToken: this.gateToken,
    }, [mixed.buffer]);
  }

  process(inputs) {
    if (!this.gateOpen) {
      this.pending = [];
      this.pendingSamples = 0;
      return true;
    }
    const input = inputs?.[0];
    if (input && input.length && input[0]?.length) {
      const frames = input[0].length;
      const mixed = new Float32Array(frames);
      for (let channel = 0; channel < input.length; channel++) {
        const data = input[channel];
        for (let index = 0; index < frames; index++) {
          mixed[index] += data[index] / input.length;
        }
      }
      this.pending.push(mixed);
      this.pendingSamples += frames;
      if (this.pendingSamples >= this.flushAtSamples) this.flush();
    }
    return true;
  }
}

registerProcessor('uv008-mic-capture', Uv008MicCaptureProcessor);
