const hex = (value) => '0x' + value.toString(16).padStart(8, '0');

export function createCsky(bus) {
  const registers = new Uint32Array(32);
  let pc = 0;

  function reset(entry) {
    registers.fill(0);
    pc = entry >>> 0;
  }

  function run(maxSteps) {
    if (!Number.isSafeInteger(maxSteps) || maxSteps < 0) {
      throw new RangeError('Instruction budget must be a non-negative safe integer');
    }

    for (let steps = 0; steps < maxSteps; steps++) {
      try {
        const opcode = bus.fetch16(pc);
        const upper = (opcode >>> 8) & 7;
        const lower = (opcode >>> 5) & 7;
        const imm5 = opcode & 31;

        if ((opcode & 0xfc00) === 0x0400) {
          // BR16 uses a signed halfword displacement from the current PC.
          const offset = (opcode << 22) >> 22;
          pc = (pc + offset * 2) >>> 0;
          continue;
        }

        switch (opcode & 0xf800) {
          case 0x3000:
            registers[upper] = opcode & 0xff;
            break;
          case 0x4000:
            registers[lower] = registers[upper] << imm5;
            break;
          case 0xb000:
            bus.write32((registers[upper] + imm5 * 4) >>> 0, registers[lower]);
            break;
          case 0x9000:
            registers[lower] = bus.read32((registers[upper] + imm5 * 4) >>> 0);
            break;
          case 0x2000:
            registers[upper] += (opcode & 0xff) + 1;
            break;
          default:
            throw new Error(`Unsupported instruction ${hex(opcode)}`);
        }
        pc = (pc + 2) >>> 0;
      } catch (error) {
        throw new Error(`PC ${hex(pc)}: ${error.message}`, { cause: error });
      }
    }

    return { reason: 'budget', steps: maxSteps, pc };
  }

  return { reset, run };
}
