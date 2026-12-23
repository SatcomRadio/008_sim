import { runM01 } from '../src/m01.mjs';

const hex = (value) => '0x' + value.toString(16).padStart(8, '0');
const input = document.getElementById('image');
const button = document.getElementById('run');
const output = document.getElementById('result');

button.addEventListener('click', async () => {
  const file = input.files[0];
  button.disabled = true;
  try {
    if (!file) {
      throw new Error('Select a raw BIN file.');
    }
    const { address, value, reason, steps } = runM01(new Uint8Array(await file.arrayBuffer()));
    output.textContent = `${hex(address)} = ${hex(value)}\nStop: ${reason} after ${steps} steps`;
  } catch (error) {
    output.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
