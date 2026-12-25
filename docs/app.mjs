import { runM01 } from './runtime/m01/m01.mjs';

const hex = (value) => '0x' + value.toString(16).padStart(8, '0');
const input = document.getElementById('image');
const engine = document.getElementById('engine');
const status = document.getElementById('engine-status');
const button = document.getElementById('run');
const output = document.getElementById('result');

engine.addEventListener('change', () => {
  status.textContent = `Engine: ${engine.selectedOptions[0].textContent}`;
  output.textContent = '';
});

button.addEventListener('click', async () => {
  const file = input.files[0];
  const wasm = engine.value === 'wasm';
  const name = engine.selectedOptions[0].textContent;
  button.disabled = true;
  engine.disabled = true;
  status.textContent = `Engine: ${name} (running)`;
  output.textContent = '';
  try {
    if (!file) {
      throw new Error('Select a raw BIN file.');
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { address, value, reason, steps, pc } = wasm
      ? await (await import('./runtime/m01b/m01b.mjs')).runM01b(bytes)
      : runM01(bytes);
    output.textContent = `${hex(address)} = ${hex(value)}\nStop: ${reason} after ${steps} steps` +
      (wasm ? `\nPC: ${hex(pc)}` : '');
    status.textContent = `Engine: ${name}`;
  } catch (error) {
    output.textContent = error.message;
    status.textContent = `Engine: ${name} (failed)`;
  } finally {
    button.disabled = false;
    engine.disabled = false;
  }
});
