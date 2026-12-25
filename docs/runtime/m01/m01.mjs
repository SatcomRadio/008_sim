import { createCsky } from './csky.mjs';

const ENTRY = 0x03001000;
const RAM = 0x00010000;
const RAM_LENGTH = 4096;
const hex = (value) => '0x' + value.toString(16).padStart(8, '0');

function offset(address, base, length, size) {
  if (address % size !== 0) {
    throw new Error(`Misaligned access at ${hex(address)}`);
  }
  const delta = address - base;
  if (delta < 0 || delta > length - size) {
    throw new Error(`Unmapped access at ${hex(address)}`);
  }
  return delta;
}

export function runM01(image, { maxSteps = 16 } = {}) {
  if (!(image instanceof Uint8Array) || !image.byteLength || image.byteLength % 2 || image.byteLength > 0x100000000 - ENTRY) {
    throw new RangeError('Expected a non-empty, even-length raw image that fits in the address space');
  }

  const code = new DataView(image.buffer, image.byteOffset, image.byteLength);
  const ram = new DataView(new ArrayBuffer(RAM_LENGTH));
  const bus = {
    fetch16(address) {
      return code.getUint16(offset(address, ENTRY, image.byteLength, 2), true);
    },
    read32(address) {
      return ram.getUint32(offset(address, RAM, RAM_LENGTH, 4), true);
    },
    write32(address, value) {
      ram.setUint32(offset(address, RAM, RAM_LENGTH, 4), value, true);
    },
  };

  const cpu = createCsky(bus);
  cpu.reset(ENTRY);
  const stop = cpu.run(maxSteps);
  return { ...stop, address: RAM, value: bus.read32(RAM) };
}
