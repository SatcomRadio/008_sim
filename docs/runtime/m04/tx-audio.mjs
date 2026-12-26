/**
 * Shared M05 transmit-audio boundary helpers.
 *
 * The contract is mono signed 16-bit PCM at 16 kHz in 160-sample / 10 ms
 * blocks. The deterministic fixture is synthetic and device-independent. Live
 * host audio belongs in adapters outside the emulator core; this module only
 * provides the bounded block plumbing shared by those adapters and tests.
 */

export const TX_AUDIO_SAMPLE_RATE_HZ = 16000;
export const TX_AUDIO_BLOCK_MS = 10;
export const TX_AUDIO_BLOCK_SAMPLES = 160;
export const TX_AUDIO_LIVE_FIFO_BLOCKS = 8;
export const TX_AUDIO_FIXTURE_PEAK = 8192;

function isArrayLikeSamples(value) {
  return Array.isArray(value) || ArrayBuffer.isView(value);
}

function toInt16Sample(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  const rounded = Math.round(number);
  return Math.max(-32768, Math.min(32767, rounded));
}

function copyBlock(samples, label = 'TX audio block') {
  if (!isArrayLikeSamples(samples)) throw new TypeError(`${label} must be an array or typed array`);
  if (samples.length !== TX_AUDIO_BLOCK_SAMPLES) {
    throw new RangeError(`${label} must contain exactly ${TX_AUDIO_BLOCK_SAMPLES} samples`);
  }
  const copy = new Int16Array(TX_AUDIO_BLOCK_SAMPLES);
  for (let index = 0; index < TX_AUDIO_BLOCK_SAMPLES; index++) {
    copy[index] = toInt16Sample(samples[index]);
  }
  return copy;
}

/** Maximum absolute magnitude of signed 16-bit samples, including -32768. */
export function peakAbsInt16(samples) {
  let peak = 0;
  for (const sample of samples) {
    peak = Math.max(peak, Math.abs(sample));
  }
  return peak;
}

/**
 * Return one deterministic square fixture block. Every burst restarts at the
 * same phase: alternating +8192, -8192, beginning with +8192.
 */
export function createTxAudioFixtureBlock() {
  const block = new Int16Array(TX_AUDIO_BLOCK_SAMPLES);
  for (let index = 0; index < TX_AUDIO_BLOCK_SAMPLES; index++) {
    block[index] = index % 2 === 0 ? TX_AUDIO_FIXTURE_PEAK : -TX_AUDIO_FIXTURE_PEAK;
  }
  return block;
}

/** Metadata contract for one fully admitted deterministic fixture block. */
export function summarizeTxAudioFixtureBlock() {
  return Object.freeze({
    sampleCount: TX_AUDIO_BLOCK_SAMPLES,
    peakAbs: TX_AUDIO_FIXTURE_PEAK,
  });
}

/**
 * Bounded live TX-input FIFO. Producers push complete 10 ms blocks. Consumers
 * synchronously request complete blocks: overflow drops the oldest queued
 * block, underrun returns a fresh zero-filled block. Consumed or cleared raw
 * samples are discarded rather than retained as history.
 */
export function createTxAudioFifo({ capacityBlocks = TX_AUDIO_LIVE_FIFO_BLOCKS } = {}) {
  if (!Number.isSafeInteger(capacityBlocks) || capacityBlocks < 1) {
    throw new RangeError('TX audio FIFO capacity must be a positive integer block count');
  }
  const queue = [];
  let pushedBlocks = 0;
  let consumedBlocks = 0;
  let overflowDrops = 0;
  let underruns = 0;
  let clearedBlocks = 0;

  return {
    pushBlock(samples, metadata = undefined) {
      const block = copyBlock(samples);
      let droppedOldest = false;
      if (queue.length >= capacityBlocks) {
        queue.shift();
        overflowDrops++;
        droppedOldest = true;
      }
      queue.push({ samples: block, metadata });
      pushedBlocks++;
      return { queuedBlocks: queue.length, droppedOldest };
    },
    consumeBlock() {
      consumedBlocks++;
      const item = queue.shift();
      if (item) {
        return {
          samples: item.samples,
          metadata: item.metadata,
          zeroFilled: false,
          queuedBlocks: queue.length,
        };
      }
      underruns++;
      return {
        samples: new Int16Array(TX_AUDIO_BLOCK_SAMPLES),
        metadata: undefined,
        zeroFilled: true,
        queuedBlocks: 0,
      };
    },
    clear() {
      clearedBlocks += queue.length;
      queue.length = 0;
    },
    stats() {
      return {
        capacityBlocks,
        queuedBlocks: queue.length,
        pushedBlocks,
        consumedBlocks,
        overflowDrops,
        underruns,
        clearedBlocks,
      };
    },
  };
}

/**
 * Convert a stream of arbitrary-length signed PCM chunks into complete
 * 160-sample blocks. The partial tail is retained only until enough samples
 * arrive or reset/discardPartial is called; no completed raw block is kept.
 */
export function createTxAudioBlockAssembler(onBlock) {
  if (typeof onBlock !== 'function') throw new TypeError('TX audio assembler requires an onBlock callback');
  let partial = [];
  let ordinal = 0;

  function emitCompleteBlocks() {
    while (partial.length >= TX_AUDIO_BLOCK_SAMPLES) {
      const block = copyBlock(partial.slice(0, TX_AUDIO_BLOCK_SAMPLES), 'assembled TX audio block');
      partial = partial.slice(TX_AUDIO_BLOCK_SAMPLES);
      onBlock(block, { ordinal: ordinal++ });
    }
  }

  return {
    pushSamples(samples) {
      if (!isArrayLikeSamples(samples)) throw new TypeError('TX audio samples must be an array or typed array');
      for (const sample of samples) partial.push(toInt16Sample(sample));
      emitCompleteBlocks();
    },
    discardPartial() {
      const discarded = partial.length;
      partial = [];
      return discarded;
    },
    reset() {
      partial = [];
      ordinal = 0;
    },
    partialSampleCount() {
      return partial.length;
    },
    nextOrdinal() {
      return ordinal;
    },
  };
}
