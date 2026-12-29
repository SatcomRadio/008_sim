import { makeBoardBootFixture, makeFmTxBootFixture, P02_FM_TX_PROFILE, P03_FM_PROFILE, parseFmTxBoardLine } from '../../src/fm-tx-validation.mjs';

let module = null;
let booted = false;
let exited = false;

const engineUrl = new URL('../../build/m02/wasm/qemu-system-cskyv2.js', import.meta.url);
const inputState = {
  keyMask: 0,
  buttonMask: 0,
  rotarySteps: 0,
  volume: 0,
};

function hexNumber(text) {
  return Number.parseInt(text, 16);
}

function inputFileText() {
  return `${inputState.keyMask >>> 0} ${inputState.buttonMask >>> 0} ${Math.trunc(inputState.rotarySteps)} ${Math.trunc(inputState.volume)}\n`;
}

function notifyExit(code) {
  if (exited) return;
  exited = true;
  postMessage({ type: 'exited', code: Number(code) });
}

function handleInputLine(parts) {
  if (parts.length !== 7) return;
  postMessage({
    type: 'input',
    tickMs: Number(parts[1]),
    seq: Number(parts[2]),
    keyMask: hexNumber(parts[3]),
    buttonMask: hexNumber(parts[4]),
    rotarySteps: Number(parts[5]),
    volume: Number(parts[6]),
  });
}

function handleRegisterLine(parts) {
  if (parts.length !== 7) return;
  postMessage({
    type: 'register',
    tickMs: Number(parts[1]),
    seq: Number(parts[2]),
    reg: parts[3],
    addr: hexNumber(parts[4]),
    oldValue: hexNumber(parts[5]),
    newValue: hexNumber(parts[6]),
  });
}

function handleFrameLine(parts) {
  if (parts.length !== 7 || !module) return;
  let data;
  try {
    data = module.FS.readFile('/uv008-fb.bin');
  } catch {
    return;
  }
  const copy = new Uint8Array(data);
  postMessage({
    type: 'frame',
    tickMs: Number(parts[1]),
    seq: Number(parts[2]),
    frameSeq: Number(parts[3]),
    pixels: Number(parts[4]),
    nonzero: Number(parts[5]),
    fbHash: hexNumber(parts[6]),
    rgb565: copy,
  }, [copy.buffer]);
}

async function boot(options) {
  if (booted) {
    postMessage({ type: 'error', message: 'UV008 engine already booted' });
    return;
  }
  booted = true;
  const image = options?.image ?? options;
  try {
    if (options.fmTxProfile === P02_FM_TX_PROFILE) throw new Error('P02 FM TX is only supported by the native Node replay runner');
    if (options.fmTxProfile === P03_FM_PROFILE) throw new Error('P03 FM is only supported by the native Node replay runner');
    const fixture = options.fmTxCase === undefined ? null : makeBoardBootFixture(options.fmTxCase, options.fmTxProfile);
    const liveMic = options.liveFmMic === true && options.fmTxCase === undefined && options.schedule === undefined;
    const memory = liveMic ? new WebAssembly.Memory({ initial: 32768, maximum: 32768, shared: true }) : null;
    const liveFlash = liveMic ? makeFmTxBootFixture('tone').flash : null;
    const args = ['-M', 'uv008-m02', '-accel', 'tcg,thread=single', '-nodefaults',
      '-display', 'none', '-monitor', 'none', '-serial', 'none'];
    if (typeof options?.icountShift === 'number' && Number.isFinite(options.icountShift)) {
      const sleep = options.paced === true ? 'on' : 'off';
      args.push('-icount', `shift=${Math.trunc(options.icountShift)},align=off,sleep=${sleep}`);
    }
    args.push('-kernel', '/uv008.bin');

    const { default: create } = await import(engineUrl.href);
    module = await create({
      arguments: args,
      ...(memory ? { wasmMemory: memory } : {}),
      preRun: [instance => {
        instance.FS.writeFile('/uv008.bin', image);
        instance.FS.writeFile('/uv008-input', inputFileText());
        if (typeof options?.schedule === 'string') {
          instance.FS.writeFile('/uv008-schedule', options.schedule);
        }
        if (typeof options?.stopTickMs === 'number' && Number.isFinite(options.stopTickMs)) {
          instance.FS.writeFile('/uv008-stop-tick', `${Math.trunc(options.stopTickMs)}\n`);
        }
        if (liveMic) {
          instance.FS.writeFile('/uv008-fm-profile-v1', '1');
          instance.FS.writeFile('/uv008-live-mic-v1', '1');
          instance.FS.writeFile('/uv008-flash-seed', liveFlash);
        }
        if (fixture) {
          instance.FS.writeFile('/uv008-fm-profile-v1', '1');
          if (fixture.mic) instance.FS.writeFile('/uv008-mic-fixture', fixture.mic);
          if (fixture.analog) instance.FS.writeFile('/uv008-analog-fixture', fixture.analog);
          if (fixture.m17Rx) instance.FS.writeFile('/uv008-m17-rx', fixture.m17Rx);
          if (fixture.m17Tx) instance.FS.writeFile('/uv008-m17-tx', '1');
          if (fixture.flash) instance.FS.writeFile('/uv008-flash-seed', fixture.flash);
        }
      }],
      print(line) {
        const liveMicReady = /^UV008_LIVE_MIC (\d+)$/.exec(line);
        if (liveMicReady) {
          const offset = Number(liveMicReady[1]);
          if (memory && Number.isSafeInteger(offset) && offset >= 0 && offset % 4 === 0 &&
              offset + 192 <= memory.buffer.byteLength) {
            postMessage({ type: 'live-mic-ready', buffer: memory.buffer, offset });
          }
          return;
        }
        if (line.startsWith('UV008_BOARD ')) {
          const board = parseFmTxBoardLine(line);
          if (board) postMessage({ type: 'board', board });
          return;
        }
        const parts = line.split(/\s+/);
        if (parts[0] === 'UV008_INPUT') {
          handleInputLine(parts);
        } else if (parts[0] === 'UV008_REG') {
          handleRegisterLine(parts);
        } else if (parts[0] === 'UV008_FRAME') {
          handleFrameLine(parts);
        }
      },
      printErr(line) {
        const programExit = /^program exited \(with status: (\d+)\)/.exec(line);
        if (programExit) {
          notifyExit(Number(programExit[1]));
          return;
        }
        if (line.includes('__syscall_ppoll') || line.startsWith('warning:')) return;
        if (line.includes('UV008 unexpected') || line.toLowerCase().includes('abort')) {
          postMessage({ type: 'error', message: line });
        }
      },
      onExit(code) {
        notifyExit(code);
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
    void boot(message);
  } else if (message?.type === 'input' && module) {
    inputState.keyMask = message.keyMask >>> 0;
    inputState.buttonMask = message.buttonMask >>> 0;
    if (typeof message.rotarySteps === 'number') {
      inputState.rotarySteps = Math.trunc(message.rotarySteps);
    }
    if (typeof message.volume === 'number') {
      inputState.volume = Math.trunc(message.volume);
    }
    module.FS.writeFile('/uv008-input', inputFileText());
  }
});
