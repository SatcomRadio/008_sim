import { readFileSync } from 'node:fs';
import { runM01 } from './src/m01.mjs';

try {
  if (process.argv.length !== 3) {
    throw new Error('Usage: node cli.mjs <raw-image>');
  }
  console.log(JSON.stringify(runM01(readFileSync(process.argv[2]))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
