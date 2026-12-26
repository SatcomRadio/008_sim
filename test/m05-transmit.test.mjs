import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeScenario, scenarioToScheduleLines } from '../src/scenario.mjs';
import { createSimulatorSession } from '../src/session.mjs';
import {
  TX_AUDIO_BLOCK_SAMPLES,
  createTxAudioBlockAssembler,
  createTxAudioFifo,
  createTxAudioFixtureBlock,
  peakAbsInt16,
} from '../src/tx-audio.mjs';
import { projectTxBins, validateTxConfig } from '../src/tx-model.mjs';

const simulatorRoot = fileURLToPath(new URL('../', import.meta.url));
const cliPath = join(simulatorRoot, 'cli.mjs');
const mcpPath = join(simulatorRoot, 'src/mcp.mjs');
const txScenarioPath = join(simulatorRoot, 'fixtures/m05/tx-ptt-scenario.json');
const menuScenarioPath = join(simulatorRoot, 'fixtures/m04/menu-ok-scenario.json');
const firmwareImage = process.env.UV008_FIRMWARE_IMAGE ??
  resolve(simulatorRoot, '../../references/closed_opendmr/OpenDMR_UV008_v9.6.bin');
const hasFirmware = existsSync(firmwareImage);
const firmwareSkip = 'UV008 firmware image not found; set UV008_FIRMWARE_IMAGE';
const txFixture = JSON.parse(readFileSync(txScenarioPath, 'utf8'));

function hardwareTest(name, options, fn) {
  return test(name, { ...options, skip: hasFirmware ? false : firmwareSkip }, fn);
}

function txConfig(overrides = {}) {
  return {
    mode: 'modeled',
    centerHz: 144100000,
    bandwidthHz: 12000,
    relativePower: 75,
    audioFixtureId: 'm05-square-v1',
    ...overrides,
  };
}

function occupiedRange(projection) {
  const occupied = projection.levels.flatMap((level, index) => level ? [index] : []);
  return [occupied[0], occupied.at(-1), occupied.length];
}

function fakeAdapter() {
  const listeners = Object.fromEntries(['input', 'register', 'frame', 'status', 'error', 'exit'].map(name => [name, new Set()]));
  const adapter = {
    boot(imageBytes, options = {}) {
      if (typeof options.schedule === 'string') {
        queueMicrotask(() => {
          const lines = options.schedule.trim() ? options.schedule.trim().split('\n') : [];
          lines.forEach((line, index) => {
            const [tickMs, seq, keyMask, buttonMask, rotarySteps, volume] = line.split(/\s+/).map(Number);
            adapter.emit('input', {
              tickMs,
              seq: 1000 + index * 2 + seq,
              keyMask,
              buttonMask,
              rotarySteps,
              volume,
            });
          });
          adapter.emit('exit', { type: 'exited', code: 0, signal: null });
        });
      }
      return Promise.resolve();
    },
    reset() {},
    destroy() {},
    setInput() {},
    emit(type, event) {
      for (const callback of [...listeners[type]]) callback(event);
    },
  };
  for (const type of Object.keys(listeners)) {
    const name = `on${type[0].toUpperCase()}${type.slice(1)}`;
    adapter[name] = callback => listeners[type].add(callback);
  }
  return adapter;
}

function inputEcho(tickMs, seq, buttonMask, keyMask = 0) {
  return { tickMs, seq, keyMask, buttonMask, rotarySteps: 0, volume: 0 };
}

function scenario(overrides = {}) {
  return {
    ...txFixture,
    inputs: [],
    ...overrides,
    tx: txConfig(overrides.tx ?? {}),
  };
}

function runCli(args, timeoutMs = 30000) {
  const child = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: simulatorRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, `CLI failed: ${child.stderr}`);
  const lines = child.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 1);
  return JSON.parse(lines[0]);
}

function cliArgs(subcommand, extra) {
  return [
    'uv008', subcommand,
    '--image', firmwareImage,
    '--scenario', txScenarioPath,
    ...extra,
  ];
}

test('M05 spectrum projection matches documented bins and variations', () => {
  assert.deepEqual(occupiedRange(projectTxBins(txConfig())), [94, 105, 12]);
  assert.equal(projectTxBins(txConfig()).levels[94], 75);
  assert.deepEqual(occupiedRange(projectTxBins(txConfig({ centerHz: 144125000 }))), [119, 130, 12]);
  assert.deepEqual(occupiedRange(projectTxBins(txConfig({ bandwidthHz: 24000 }))), [88, 111, 24]);
  const lowPower = projectTxBins(txConfig({ relativePower: 25 }));
  assert.deepEqual(occupiedRange(lowPower), [94, 105, 12]);
  assert.equal(lowPower.levels[100], 25);
  assert.equal(lowPower.scale, 'relative');
  assert.equal(lowPower.calibrated, false);
});

test('M05 TX config and v2 scenario validation reject malformed or unsafe input', () => {
  for (const bad of [
    { mode: 'firmware' },
    { centerHz: 144100000.5 },
    { bandwidthHz: 999 },
    { relativePower: 0 },
    { relativePower: 101 },
    { audioFixtureId: 'unknown' },
    { audioFixtureId: '/tmp/mic.raw' },
    { centerHz: 144250000, bandwidthHz: 24000 },
    { extraKey: true },
  ]) {
    assert.throws(() => validateTxConfig(txConfig(bad)), /Invalid modeled transmit configuration/);
  }
  assert.equal(validateTxConfig(txConfig({ audioFixtureId: null })).audioFixtureId, null);

  const normalized = normalizeScenario(txFixture);
  assert.equal(normalized.schemaVersion, 'uv008.scenario.v2');
  assert.deepEqual(normalized.inputs.map(event => [event.tickMs, event.seq, event.control]), [
    [3000, 0, 'MENU_OK'],
    [3120, 1, 'MENU_OK'],
    [4000, 2, 'PTT'],
    [4300, 3, 'PTT'],
  ]);
  assert.deepEqual(scenarioToScheduleLines(normalized), [
    '3000 0 8192 0 0 0',
    '3120 1 0 0 0 0',
    '4000 2 0 4 0 0',
    '4300 3 0 0 0 0',
  ]);
  assert.throws(
    () => normalizeScenario({ ...txFixture, tx: { ...txFixture.tx, audioFixtureId: 'unknown' } }),
    /Invalid uv008\.scenario\.v2 scenario/,
  );
  assert.throws(
    () => normalizeScenario({
      ...txFixture,
      inputs: [...txFixture.inputs, { tickMs: 4501, seq: 4, control: 'PTT', pressed: true }],
    }),
    /PTT edge.*\[0, stopTickMs\]/,
  );
  const noPtt = normalizeScenario({ ...txFixture, inputs: [] });
  assert.equal(noPtt.inputs.length, 0, 'v2 no-PTT scenarios are valid');
});

test('M05 TX audio fixture, FIFO, underrun, overflow, and partial discard are bounded', () => {
  const fixture = createTxAudioFixtureBlock();
  assert.equal(fixture.length, TX_AUDIO_BLOCK_SAMPLES);
  assert.equal(fixture[0], 8192);
  assert.equal(fixture[1], -8192);
  assert.equal(peakAbsInt16(fixture), 8192);

  const fifo = createTxAudioFifo({ capacityBlocks: 2 });
  fifo.pushBlock(new Int16Array(160).fill(1));
  fifo.pushBlock(new Int16Array(160).fill(2));
  fifo.pushBlock(new Int16Array(160).fill(3));
  assert.equal(fifo.stats().overflowDrops, 1);
  assert.equal(fifo.consumeBlock().samples[0], 2);
  assert.equal(fifo.consumeBlock().samples[0], 3);
  const underrun = fifo.consumeBlock();
  assert.equal(underrun.zeroFilled, true);
  assert.equal(underrun.samples.every(sample => sample === 0), true);
  assert.equal(fifo.stats().underruns, 1);

  const blocks = [];
  const assembler = createTxAudioBlockAssembler(block => blocks.push(block));
  assembler.pushSamples(new Array(170).fill(100));
  assert.equal(blocks.length, 1);
  assert.equal(assembler.partialSampleCount(), 10);
  assert.equal(assembler.discardPartial(), 10);
  assert.equal(assembler.partialSampleCount(), 0);
});

test('session TX projection matches the reference burst and preserves post-release history', async () => {
  const adapter = fakeAdapter();
  const session = createSimulatorSession(adapter);
  await session.boot(new Uint8Array([1]));
  const replay = await session.replayScenario(txFixture, { speed: 'accelerated', icountShift: 4, timeoutMs: 1000 });
  const transmit = replay.transmit;
  assert.equal(replay.schemaVersion, 'uv008.scenario.v2');
  assert.deepEqual(transmit.transitions.map(edge => [edge.tickMs, edge.active]), [[4000, true], [4300, false]]);
  assert.deepEqual(transmit.transitions.map(edge => typeof edge.inputSeq), ['number', 'number']);
  assert.equal(transmit.active, false);
  assert.equal(transmit.rows.length, 30);
  assert.equal(transmit.rows[0].tickMs, 4000);
  assert.equal(transmit.rows.at(-1).tickMs, 4290);
  assert.equal(transmit.rows.every(row => row.tickMs < 4300), true);
  assert.equal(occupiedRange({ levels: transmit.rows[0].bins })[0], 94);
  assert.equal(transmit.audio.blockCount, 30);
  assert.equal(transmit.audio.sampleCount, 4800);
  assert.equal(transmit.audio.peakAbs, 8192);
  assert.equal(transmit.audio.blocks.at(-1).tickMs, 4290);

  const during = session.getTransmit({ throughTickMs: 4050 });
  assert.equal(during.active, true);
  assert.equal(during.rows.length, 6);
  assert.equal(during.audio.blockCount, 5);
  const release = session.getTransmit({ throughTickMs: 4300 });
  assert.equal(release.active, false);
  assert.equal(release.rows.length, 30, 'release deactivates new rows but keeps historical rows');
});

test('session TX projection handles no PTT, same-tick tap, held stop, unrelated inputs, and row bounds', async () => {
  async function replayWith(inputs, stopTickMs = 4500) {
    const adapter = fakeAdapter();
    const session = createSimulatorSession(adapter);
    await session.boot(new Uint8Array([1]));
    return session.replayScenario({ ...txFixture, stopTickMs, inputs }, {
      speed: 'accelerated',
      icountShift: 4,
      timeoutMs: 1000,
    });
  }

  assert.equal((await replayWith([])).transmit.rows.length, 0);

  const tap = await replayWith([
    { tickMs: 4000, seq: 0, control: 'PTT', pressed: true },
    { tickMs: 4000, seq: 1, control: 'PTT', pressed: false },
  ]);
  assert.equal(tap.transmit.transitions.length, 2);
  assert.equal(tap.transmit.rows.length, 0);
  assert.equal(tap.transmit.audio.blockCount, 0);

  const held = await replayWith([
    { tickMs: 4000, seq: 0, control: 'PTT', pressed: true },
  ], 4050);
  assert.deepEqual(held.transmit.transitions, [
    { tickMs: 4000, inputSeq: 1000, active: true },
    { tickMs: 4050, inputSeq: null, active: false },
  ]);
  assert.equal(held.transmit.rows.length, 5);
  assert.equal(held.transmit.audio.blockCount, 5);
  assert.equal(held.transmit.active, false);

  const unrelated = await replayWith([
    { tickMs: 4000, seq: 0, control: 'PTT', pressed: true },
    { tickMs: 4100, seq: 1, control: 'MENU_OK', pressed: true },
    { tickMs: 4110, seq: 2, control: 'MENU_OK', pressed: false },
    { tickMs: 4200, seq: 3, control: 'PTT', pressed: false },
  ]);
  assert.equal(unrelated.transmit.transitions.length, 2, 'unrelated input echoes must not duplicate PTT edges');

  const longInputs = [
    { tickMs: 100, seq: 0, control: 'PTT', pressed: true },
    { tickMs: 3200, seq: 1, control: 'PTT', pressed: false },
  ];
  const long = await replayWith(longInputs, 3300);
  assert.equal(long.transmit.rows.length, 200);
  assert.equal(long.transmit.rows[0].tickMs, 1200);
  assert.equal(long.transmit.rows.at(-1).tickMs, 3190);
  assert.equal(long.transmit.audio.blockCount, 200);
});

test('live modeled sessions snapshot settings per burst, reject edits while active, and reset history', async () => {
  const adapter = fakeAdapter();
  const session = createSimulatorSession(adapter);
  session.setTransmitConfig(txConfig());
  await session.boot(new Uint8Array([1]));
  adapter.emit('input', inputEcho(100, 10, 4));
  assert.throws(() => session.setTransmitConfig(txConfig({ relativePower: 25 })), /while PTT is active/);
  adapter.emit('input', inputEcho(200, 20, 0));
  session.setTransmitConfig(txConfig({ centerHz: 144125000, relativePower: 25 }));
  adapter.emit('input', inputEcho(300, 30, 4));
  adapter.emit('input', inputEcho(400, 40, 0));

  const transmit = session.getTransmit({ throughTickMs: 400 });
  assert.equal(transmit.config.centerHz, 144125000);
  const firstRow = transmit.rows.find(row => row.tickMs === 100);
  const secondRow = transmit.rows.find(row => row.tickMs === 300);
  assert.equal(firstRow.relativePower, 75);
  assert.equal(secondRow.relativePower, 25);
  assert.equal(secondRow.centerHz, 144125000);
  assert.equal(firstRow.centerHz, 144100000, 'old burst history must remain snapshoted');

  session.reset();
  const cleared = session.getTransmit({ throughTickMs: 400 });
  assert.equal(cleared.rows.length, 0);
  assert.equal(cleared.transitions.length, 0);

  adapter.emit('input', inputEcho(100, 50, 4));
  assert.equal(session.getTransmit({ throughTickMs: 100 }).active, true);
  adapter.emit('exit', { type: 'exited', code: 0, signal: null });
  const ended = session.getTransmit({ throughTickMs: 100 });
  assert.equal(ended.active, false);
  assert.equal(ended.rows.length, 0, 'live engine exit clears TX activity without inventing an end tick');
});

test('v1 sessions and exports remain control-only while fixture-based v2 export carries no mic data', async () => {
  const adapter = fakeAdapter();
  const session = createSimulatorSession(adapter);
  await session.boot(new Uint8Array([1]));
  const menuFixture = JSON.parse(readFileSync(menuScenarioPath, 'utf8'));
  const replay = await session.replayScenario(menuFixture, { speed: 'accelerated', icountShift: 4, timeoutMs: 1000 });
  assert.equal(replay.transmit, null);

  const liveAdapter = fakeAdapter();
  const live = createSimulatorSession(liveAdapter);
  live.setTransmitConfig(txConfig());
  await live.boot(new Uint8Array([1]));
  liveAdapter.emit('input', inputEcho(10, 1, 4));
  liveAdapter.emit('input', inputEcho(20, 2, 0));
  const exported = live.exportScenario('m05-export-check');
  assert.equal(exported.schemaVersion, 'uv008.scenario.v2');
  assert.equal(exported.tx.audioFixtureId, 'm05-square-v1');
  assert.equal(Object.hasOwn(exported, 'microphone'), false);
  assert.equal(Object.hasOwn(exported, 'audioSamples'), false);
});

hardwareTest('CLI replay and inspect expose additive deterministic transmit projections', { timeout: 90000 }, () => {
  const normal = runCli(cliArgs('replay', ['--engine', 'native', '--icount-shift', '4']), 30000);
  const accelerated = runCli(cliArgs('replay', ['--engine', 'native', '--speed', 'accelerated', '--icount-shift', '4']), 30000);
  assert.equal(normal.transmit.config.centerHz, 144100000);
  assert.equal(normal.transmit.rows.length, 30);
  assert.equal(normal.transmit.audio.sampleCount, 4800);
  assert.deepEqual(normal.events, accelerated.events);
  assert.deepEqual(normal.transmit, accelerated.transmit);

  const inspect = runCli(cliArgs('inspect', ['--engine', 'native', '--at-tick', '4300', '--icount-shift', '4']), 30000);
  assert.equal(inspect.controls.PTT, false);
  assert.equal(inspect.transmit.active, false);
  assert.equal(inspect.transmit.rows.length, 30);
  assert.equal(inspect.transmit.rows.at(-1).tickMs, 4290);

  const legacy = runCli([
    'uv008', 'inspect', '--image', firmwareImage, '--scenario', menuScenarioPath,
    '--engine', 'native', '--at-tick', '3050', '--icount-shift', '4',
  ], 30000);
  assert.equal(Object.hasOwn(legacy, 'transmit'), false, 'legacy v1 inspect shape remains unchanged');
});

hardwareTest('Node Wasm replay matches native TX projection', { timeout: 240000 }, () => {
  const native = runCli(cliArgs('replay', ['--engine', 'native', '--speed', 'accelerated', '--icount-shift', '4']), 30000);
  const wasm = runCli(cliArgs('replay', ['--engine', 'wasm', '--speed', 'accelerated', '--icount-shift', '4']), 220000);
  assert.deepEqual(wasm.events, native.events);
  assert.deepEqual(wasm.transmit, native.transmit);
});

class McpClient {
  constructor() {
    this.child = spawn(process.execPath, [mcpPath], { cwd: simulatorRoot, stdio: ['pipe', 'pipe', 'pipe'] });
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => {
      this.buffer += chunk;
      for (;;) {
        const newline = this.buffer.indexOf('\n');
        if (newline === -1) break;
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        const message = JSON.parse(line);
        const pending = this.pending.get(message.id);
        if (pending) {
          this.pending.delete(message.id);
          pending(message);
        }
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => rejectRequest(new Error(`MCP timeout ${method}`)), 30000);
      this.pending.set(id, message => {
        clearTimeout(timer);
        resolveRequest(message);
      });
    });
  }

  async tool(name, args) {
    const message = await this.request('tools/call', { name, arguments: args });
    const payload = JSON.parse(message.result.content[0].text);
    assert.notEqual(message.result.isError, true, message.result.content[0].text);
    return payload;
  }

  async close() {
    this.child.stdin.end();
    await new Promise(resolveClose => this.child.once('exit', resolveClose));
  }
}

hardwareTest('stateful MCP replay timeline honors requested transmit ticks without later rows', { timeout: 90000 }, async () => {
  const client = new McpClient();
  try {
    await client.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'm05-test' } });
    const started = await client.tool('uv008_session_start', { imagePath: firmwareImage, engine: 'native', icountShift: 4 });
    const replay = await client.tool('uv008_replay_scenario', {
      sessionId: started.sessionId,
      scenarioPath: txScenarioPath,
      speed: 'accelerated',
    });
    assert.equal(replay.transmit.rows.length, 30);
    assert.equal(replay.transmit.audio.sampleCount, 4800);

    const during = await client.tool('uv008_get_timeline', {
      sessionId: started.sessionId,
      throughTickMs: 4050,
    });
    assert.equal(during.transmit.active, true);
    assert.equal(during.transmit.rows.length, 6);
    assert.equal(during.transmit.rows.every(row => row.tickMs <= 4050), true);
    const complete = await client.tool('uv008_get_timeline', {
      sessionId: started.sessionId,
      throughTickMs: 4500,
    });
    assert.equal(complete.transmit.active, false);
    assert.equal(complete.transmit.rows.length, 30);
    const stopped = await client.tool('uv008_session_stop', { sessionId: started.sessionId });
    assert.equal(stopped.stopped, true);
  } finally {
    await client.close().catch(() => {});
  }
});
