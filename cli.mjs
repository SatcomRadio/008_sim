import { readFileSync } from 'node:fs';
import { runM01 } from './src/m01.mjs';

try {
  const args = process.argv.slice(2);
  if (args[0] === 'uv008') {
    const { executeUv008Command } = await import('./src/cli-uv008.mjs');
    const result = await executeUv008Command(args.slice(1));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    const wasm = args.length === 3 && args[0] === '--engine' && args[1] === 'wasm';
    if (!wasm && args.length !== 1) {
      throw new Error('Usage: node cli.mjs <raw-image>\n       node cli.mjs --engine wasm <raw-image>\n       node cli.mjs uv008 <replay|inspect> ...');
    }
    const image = readFileSync(args.at(-1));
    const result = wasm ? await (await import('./src/m01b.mjs')).runM01b(image) : runM01(image);
    console.log(JSON.stringify(result));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
