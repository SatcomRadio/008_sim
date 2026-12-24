let module = null;
let booted = false;

const engineUrl = new URL('../../build/m02/wasm/qemu-system-cskyv2.js', import.meta.url);

async function boot(image) {
  if (booted) {
    postMessage({ type: 'error', message: 'UV008 engine already booted' });
    return;
  }
  booted = true;
  try {
    const { default: create } = await import(engineUrl.href);
    module = await create({
      arguments: ['-M', 'uv008-m02', '-accel', 'tcg,thread=single', '-nodefaults',
        '-display', 'none', '-monitor', 'none', '-serial', 'none', '-kernel', '/uv008.bin'],
      preRun: [instance => {
        instance.FS.writeFile('/uv008.bin', image);
        instance.FS.writeFile('/uv008-input', '0 0\n');
      }],
      print(line) {
        if (!line.startsWith('UV008_FRAME ') || !module) return;
        const parts = line.split(/\s+/);
        if (parts.length !== 4) return;
        let data;
        try {
          data = module.FS.readFile('/uv008-fb.bin');
        } catch {
          return;
        }
        const copy = new Uint8Array(data);
        postMessage({
          type: 'frame',
          seq: Number(parts[1]),
          pixels: Number(parts[2]),
          nonzero: Number(parts[3]),
          rgb565: copy,
        }, [copy.buffer]);
      },
      printErr(line) {
        if (line.includes('__syscall_ppoll') || line.startsWith('warning:')) return;
        if (line.includes('UV008 unexpected') || line.includes('program exited') ||
            line.toLowerCase().includes('abort')) {
          postMessage({ type: 'error', message: line });
        }
      },
      onAbort(error) {
        postMessage({ type: 'error', message: `Wasm engine aborted: ${error}` });
      },
    });
    postMessage({ type: 'status', message: 'booted' });
  } catch (error) {
    postMessage({ type: 'error', message: error.message });
  }
}

globalThis.addEventListener('message', event => {
  const message = event.data;
  if (message?.type === 'boot') {
    void boot(message.image);
  } else if (message?.type === 'input' && module) {
    module.FS.writeFile('/uv008-input', `${message.keyMask >>> 0} ${message.buttonMask >>> 0}\n`);
  }
});
