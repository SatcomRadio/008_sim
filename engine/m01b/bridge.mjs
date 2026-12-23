import board from './board.json' with { type: 'json' };

const loader = new URL('../../build/m01b/wasm/qemu-system-cskyv2.js', import.meta.url);

export async function executeFixture(image, maxSteps) {
  let create;
  try {
    ({ default: create } = await import(loader.href));
  } catch (error) {
    throw new Error(`Wasm engine assets unavailable: ${error.message}`);
  }
  return new Promise((resolve, reject) => {
    const diagnostics = [];
    const fail = (message) => reject(new Error([message, ...diagnostics].join('\n')));
    create({
      arguments: ['-M', board.machine, '-accel', 'tcg,thread=single', '-S', '-nodefaults',
        '-display', 'none', '-monitor', 'none', '-serial', 'none', '-kernel', '/m01b.bin'],
      preRun: [module => {
        module.FS.writeFile('/m01b.bin', image);
        module.FS.writeFile('/m01b-budget', String(maxSteps));
      }],
      print(line) {
        if (!line.startsWith('M01B ')) return;
        try {
          const { reason, steps, pc, address, value } = JSON.parse(line.slice(5));
          const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
          if (reason !== 'budget' || steps !== maxSteps || !u32(pc) ||
              address !== board.observationAddress || !u32(value)) {
            throw new Error('Invalid Wasm observation');
          }
          resolve({ reason, steps, pc, address, value });
        } catch (error) {
          reject(error);
        }
      },
      printErr(line) {
        if (!line.startsWith('warning:') && diagnostics.length < 8) diagnostics.push(line);
        const exit = /^program exited \(with status: (\d+)\)/.exec(line);
        if (exit) fail(`Wasm engine exited without an observation (status ${exit[1]})`);
      },
      onAbort: error => fail(`Wasm engine aborted: ${error}`),
      onExit: code => fail(`Wasm engine exited without an observation (status ${code})`),
    }).catch(error => fail(`Wasm engine initialization failed: ${error.message}`));
  });
}
