import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  orderedFrameUpdateHashes,
} from '../src/cli-uv008.mjs';
import {
  compileScenario,
  normalizeScenario,
} from '../src/scenario.mjs';

const simulatorRoot = fileURLToPath(new URL('../', import.meta.url));
const cliPath = join(simulatorRoot, 'cli.mjs');
const mcpPath = join(simulatorRoot, 'src/mcp.mjs');
const menuScenarioPath = join(simulatorRoot, 'fixtures/m04/menu-ok-scenario.json');
const rotaryScenarioPath = join(simulatorRoot, 'fixtures/m04/rotary-scenario.json');
const expectedFirmwareSha256 = 'dc8ecb2d8e7ab025214c73a5e9eaffcc9d12e29c3ea1f3066d59584b8baf864e';
const firmwareCandidates = process.env.UV008_FIRMWARE_IMAGE
  ? [process.env.UV008_FIRMWARE_IMAGE]
  : [
    resolve(simulatorRoot, '../../references/closed_opendmr/OpenDMR_UV008_v9.6.bin'),
  ];
const firmwareImage = firmwareCandidates.find(path => existsSync(path));
const firmwareSkipReason = `UV008 firmware image not found; set UV008_FIRMWARE_IMAGE (tried ${firmwareCandidates.join(', ')})`;

function hardwareTest(name, options, fn) {
  return test(name, {
    ...options,
    skip: firmwareImage ? false : firmwareSkipReason,
  }, fn);
}

function baseScenario() {
  return {
    schemaVersion: 'uv008.scenario.v1',
    name: 'validation-base',
    initialState: { mode: 'reset' },
    seed: 0,
    stopTickMs: 100,
    firmwareRef: {},
    inputs: [],
  };
}

function runCli(args, { timeoutMs = 30000 } = {}) {
  const child = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: simulatorRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  });
  if (child.error) throw child.error;
  return child;
}

function parseSingleJsonStdout(child) {
  assert.equal(child.status, 0, `CLI failed with status ${child.status}; stderr:\n${child.stderr}`);
  assert.notEqual(child.stdout.trim(), '', 'CLI produced no stdout JSON');
  assert.ok(child.stdout.endsWith('\n'), 'CLI stdout must end with a newline');
  const lines = child.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 1, 'CLI stdout must contain exactly one newline-delimited JSON object');
  return JSON.parse(lines[0]);
}

function uv008CliArgs(subcommand, scenarioPath, extra = []) {
  return [
    'uv008', subcommand,
    '--image', firmwareImage,
    '--scenario', scenarioPath,
    ...extra,
  ];
}

function assertMonotonicEvents(events) {
  assert.ok(events.length > 0, 'event stream must be non-empty');
  for (let index = 1; index < events.length; index++) {
    const previous = events[index - 1];
    const current = events[index];
    const ordered = current.tickMs > previous.tickMs ||
      (current.tickMs === previous.tickMs && current.seq > previous.seq);
    assert.ok(
      ordered,
      `events are not monotonic at index ${index}: ${JSON.stringify(previous)} then ${JSON.stringify(current)}`,
    );
  }
}

function gpioTransitions(events, name) {
  return events.filter(event => (event.type === undefined || event.type === 'register') && event.name === name);
}

function assertMenuOkPressReleaseSequence(registerTransitions) {
  const gpio2 = gpioTransitions(registerTransitions, 'GPIO2_EXT_PORTA');
  const index = gpio2.findIndex((event, position) =>
    event.oldHex === '0xffffffff' &&
    event.newHex === '0xfffbffff' &&
    gpio2[position + 1]?.oldHex === '0xfffbffff' &&
    gpio2[position + 1]?.newHex === '0xffffffff');
  assert.notEqual(index, -1, 'missing GPIO2_EXT_PORTA ffffffff -> fffbffff -> ffffffff press/release sequence');
  assert.ok(
    gpio2[index].tickMs >= 2990 && gpio2[index].tickMs <= 3120,
    `MENU/OK press transition occurred at unexpected tick ${gpio2[index].tickMs}`,
  );
  return gpio2[index];
}

function assertHexSequence(events, expected) {
  const values = events.length ? [events[0].oldHex, ...events.map(event => event.newHex)] : [];
  for (let start = 0; start + expected.length <= values.length; start++) {
    if (expected.every((value, offset) => values[start + offset] === value)) return true;
  }
  return false;
}

function walkFiles(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap(name => {
    const path = join(root, name);
    return statSync(path).isDirectory() ? walkFiles(path) : [path];
  });
}

function qemuChildPids(parentPid) {
  const children = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(join('/proc', entry, 'stat'), 'utf8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen === -1) continue;
      const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
      const ppid = Number(fields[1]);
      if (ppid !== parentPid) continue;
      const cmdline = readFileSync(join('/proc', entry, 'cmdline'), 'utf8').replace(/\0/g, ' ');
      if (cmdline.includes('qemu-system-cskyv2')) children.push(Number(entry));
    } catch {
      // The process may exit while /proc is being scanned.
    }
  }
  return children.sort((a, b) => a - b);
}

function delay(ms) {
  return new Promise(resolveDelay => setTimeout(resolveDelay, ms));
}

class McpStdioClient {
  constructor() {
    this.child = spawn(process.execPath, [mcpPath], {
      cwd: simulatorRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.messages = [];
    this.violations = [];
    this.blankLines = 0;
    this.stderr = '';
    this.exitResult = null;
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', chunk => this.consumeStdout(chunk));
    this.child.stderr.on('data', chunk => {
      this.stderr += chunk;
    });
    this.child.once('exit', (code, signal) => {
      this.exitResult = { code, signal };
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`MCP server exited before response id ${id}: code ${code} signal ${signal}`));
      }
      this.pending.clear();
    });
  }

  consumeStdout(chunk) {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline === -1) return;
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) {
        this.blankLines++;
        continue;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        this.violations.push(`stdout line is not JSON: ${error.message}: ${line.slice(0, 120)}`);
        continue;
      }
      this.messages.push(message);
      if (message.jsonrpc !== '2.0') this.violations.push(`response missing jsonrpc=2.0: ${line.slice(0, 120)}`);
      if (!Object.hasOwn(message, 'id')) this.violations.push(`response has no id: ${line.slice(0, 120)}`);
      if (Object.hasOwn(message, 'result') && Object.hasOwn(message, 'error')) {
        this.violations.push(`response has both result and error: ${line.slice(0, 120)}`);
      }
      const pending = this.pending.get(message.id);
      if (!pending) {
        this.violations.push(`response id ${message.id} did not match a pending request`);
        continue;
      }
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      pending.resolve(message);
    }
  }

  request(method, params = {}, { timeoutMs = 30000 } = {}) {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectRequest(new Error(`timed out waiting for MCP response id ${id} (${method})`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async tool(name, args, options = {}) {
    const message = await this.request('tools/call', { name, arguments: args }, options);
    assert.equal(message.error, undefined, `MCP protocol error in ${name}: ${JSON.stringify(message.error)}`);
    assert.ok(message.result, `missing tool result for ${name}`);
    assert.ok(Array.isArray(message.result.content), `tool ${name} result lacks MCP content array`);
    assert.equal(message.result.content[0]?.type, 'text');
    assert.equal(typeof message.result.content[0]?.text, 'string');
    const payload = JSON.parse(message.result.content[0].text);
    assert.notEqual(
      message.result.isError,
      true,
      `tool ${name} returned execution error: ${message.result.content[0].text}`,
    );
    return payload;
  }

  async close() {
    if (this.child.exitCode !== null || this.exitResult) return this.exitResult;
    this.child.stdin.end();
    const deadline = Date.now() + 5000;
    while (!this.exitResult && Date.now() < deadline) await delay(25);
    if (!this.exitResult) {
      this.child.kill('SIGKILL');
      await delay(50);
    }
    return this.exitResult;
  }

  assertProtocolClean() {
    assert.deepEqual(this.violations, []);
    assert.equal(this.blankLines, 0, 'MCP stdout contained blank protocol noise lines');
    const ids = this.messages.map(message => message.id);
    assert.deepEqual(ids, Array.from({ length: ids.length }, (_, index) => index + 1));
  }
}

test('scenario validation rejects malformed input and canonicalizes ordering', () => {
  assert.throws(
    () => normalizeScenario({ ...baseScenario(), schemaVersion: 'wrong' }),
    /schemaVersion must be exactly "uv008\.scenario\.v1"/,
  );
  assert.throws(
    () => normalizeScenario({
      ...baseScenario(),
      inputs: [{ tickMs: 0, seq: 0, control: 'NO_SUCH_KEY', pressed: true }],
    }),
    /not a known UV008 control name/,
  );
  assert.throws(
    () => normalizeScenario({
      ...baseScenario(),
      notes: ['a'.repeat(4105)],
    }),
    /suspiciously long hex\/base64 string/,
  );
  assert.throws(
    () => normalizeScenario({
      ...baseScenario(),
      inputs: [{ tickMs: 0, seq: 0, control: 'VOLUME', value: 33 }],
    }),
    /range 0\.\.32/,
  );
  assert.throws(
    () => normalizeScenario({
      ...baseScenario(),
      inputs: [{ tickMs: -1, seq: 0, control: 'MENU_OK', pressed: true }],
    }),
    /tickMs must be an integer >= 0/,
  );

  const unordered = {
    ...baseScenario(),
    inputs: [
      { tickMs: 20, seq: 0, control: 'KEY_1', pressed: true },
      { tickMs: 10, seq: 2, control: 'MENU_OK', pressed: false },
      { tickMs: 10, seq: 1, control: 'MENU_OK', pressed: true },
    ],
  };
  const normalized = normalizeScenario(unordered);
  assert.deepEqual(
    normalized.inputs.map(event => [event.tickMs, event.seq, event.control]),
    [
      [10, 1, 'MENU_OK'],
      [10, 2, 'MENU_OK'],
      [20, 0, 'KEY_1'],
    ],
  );
  assert.deepEqual(
    compileScenario(unordered).map(line => line.split(' ').slice(0, 2).join(' ')),
    ['10 1', '10 2', '20 0'],
  );

  for (const fixture of [menuScenarioPath, rotaryScenarioPath]) {
    const scenario = JSON.parse(readFileSync(fixture, 'utf8'));
    const accepted = normalizeScenario(scenario);
    assert.equal(accepted.schemaVersion, 'uv008.scenario.v1');
    const ordering = accepted.inputs.map(event => [event.tickMs, event.seq]);
    assert.deepEqual(ordering, [...ordering].sort((a, b) => (a[0] - b[0]) || (a[1] - b[1])));
  }

  for (const args of [
    ['uv008', 'replay'],
    ['uv008', 'replay', '--image', '/missing', '--scenario', '/missing', '--speed', 'fast'],
    ['uv008', 'inspect', '--image', '/missing', '--scenario', '/missing'],
  ]) {
    const child = runCli(args, { timeoutMs: 5000 });
    assert.notEqual(child.status, 0, `expected CLI usage/validation failure for ${args.join(' ')}`);
    assert.equal(child.stdout, '');
    assert.notEqual(child.stderr, '');
  }
});

hardwareTest('CLI replay emits the deterministic menu observation stream', { timeout: 30000 }, () => {
  const child = runCli(uv008CliArgs('replay', menuScenarioPath, [
    '--speed', 'accelerated',
    '--engine', 'native',
    '--icount-shift', '4',
  ]), { timeoutMs: 20000 });
  const result = parseSingleJsonStdout(child);
  assert.equal(result.schemaVersion, 'uv008.replay-result.v1');
  assert.equal(result.engine, 'native');
  assert.equal(result.speed, 'accelerated');
  assert.equal(result.icountShift, 4);
  assert.equal(result.stopTickMs, 5440);
  assert.equal(result.exitedCleanly, true);
  assert.equal(result.finalFrameHash, '861e13a1');
  assert.deepEqual(result.frameHashes, ['3b740900', 'e6614239', '861e13a1']);
  assertMenuOkPressReleaseSequence(result.registerTransitions);
  assertMonotonicEvents(result.events);
  assert.equal(result.events.filter(event => event.type === 'frame').length, 34);
});

hardwareTest('CLI normal and accelerated replay event streams are byte-identical', { timeout: 45000 }, () => {
  const normal = parseSingleJsonStdout(runCli(uv008CliArgs('replay', menuScenarioPath, [
    '--engine', 'native',
    '--icount-shift', '4',
  ]), { timeoutMs: 20000 }));
  assert.equal(normal.speed, 'normal', 'default replay speed must be normal');
  const accelerated = parseSingleJsonStdout(runCli(uv008CliArgs('replay', menuScenarioPath, [
    '--speed', 'accelerated',
    '--engine', 'native',
    '--icount-shift', '4',
  ]), { timeoutMs: 20000 }));
  assert.equal(accelerated.speed, 'accelerated');
  assert.equal(
    JSON.stringify(normal.events),
    JSON.stringify(accelerated.events),
    'normal paced and accelerated event arrays differ at icount shift 4',
  );
});

hardwareTest('CLI inspect folds controls, registers, and logical frame hash at a tick', { timeout: 45000 }, () => {
  const midPress = parseSingleJsonStdout(runCli(uv008CliArgs('inspect', menuScenarioPath, [
    '--at-tick', '3050',
    '--engine', 'native',
    '--icount-shift', '4',
  ]), { timeoutMs: 20000 }));
  assert.equal(midPress.schemaVersion, 'uv008.inspect-result.v1');
  assert.equal(midPress.tickMs, 3050);
  assert.equal(midPress.frameHash, 'e6614239');
  assert.equal(midPress.controls.MENU_OK, true);
  assert.equal(midPress.controls.keyMask, '0x00002000');
  // Empirical M04 pin at icount shift 4: the matrix input is low only during
  // the firmware's row-scan instant, and both the low and high GPIO2_EXT_PORTA
  // transitions occur inside the same integer millisecond. Folding the newest
  // completed transition at tick 3050 therefore correctly yields the idle-high
  // value even though controls.MENU_OK remains pressed.
  assert.equal(midPress.registers.GPIO2_EXT_PORTA, '0xffffffff');

  const beforePress = parseSingleJsonStdout(runCli(uv008CliArgs('inspect', menuScenarioPath, [
    '--at-tick', '500',
    '--engine', 'native',
    '--icount-shift', '4',
  ]), { timeoutMs: 20000 }));
  assert.equal(beforePress.controls.MENU_OK, false);
  assert.equal(beforePress.registers.GPIO2_EXT_PORTA, '0xffffffff');
});

hardwareTest('CLI rotary fixture exposes quadrature transitions and volume input echoes', { timeout: 30000 }, () => {
  const result = parseSingleJsonStdout(runCli(uv008CliArgs('replay', rotaryScenarioPath, [
    '--speed', 'accelerated',
    '--engine', 'native',
    '--icount-shift', '4',
  ]), { timeoutMs: 20000 }));
  assert.equal(result.exitedCleanly, true);
  const gpio0 = gpioTransitions(result.events, 'GPIO0_EXT_PORTA');
  assert.ok(
    assertHexSequence(gpio0, ['0xffffffff', '0xffffdfff', '0xffff9fff', '0xffffbfff', '0xffffffff']),
    'missing clockwise quadrature detent sequence in GPIO0_EXT_PORTA',
  );
  assert.ok(
    assertHexSequence(gpio0, ['0xffffffff', '0xffffbfff', '0xffff9fff', '0xffffdfff', '0xffffffff']),
    'missing counter-clockwise quadrature detent sequence in GPIO0_EXT_PORTA',
  );
  const inputs = result.events.filter(event => event.type === 'input');
  assert.ok(inputs.some(event => event.tickMs === 4660 && event.volume === 16), 'missing volume=16 input echo');
  assert.ok(inputs.some(event => event.tickMs === 4740 && event.volume === 24), 'missing volume=24 input echo');
  assert.ok(inputs.some(event => event.tickMs === 4500 && event.rotarySteps === 1), 'missing first CW input echo');
  assert.ok(inputs.some(event => event.tickMs === 4580 && event.rotarySteps === 1), 'missing net CCW input echo');

  // Known firmware behavior pinned by Gate 1a/1b: OpenDMR_UV008_v9.6 never
  // performs another ADC channel-0 conversion, so ADC_DATA_AB does not follow
  // the synthetic volume input after its initial boot conversion. The rotary
  // GPIO evidence above is therefore the required hardware observation.
  const adc = gpioTransitions(result.events, 'ADC_DATA_AB');
  assert.ok(adc.length <= 1, 'unexpected post-boot ADC_DATA_AB volume conversions');
});

hardwareTest('stateful MCP stdio session performs multiple operations on one machine', { timeout: 60000 }, async () => {
  const client = new McpStdioClient();
  let maxQemuChildren = 0;
  const qemuSamples = [];
  const sampleQemu = () => {
    const count = qemuChildPids(client.child.pid).length;
    qemuSamples.push(count);
    maxQemuChildren = Math.max(maxQemuChildren, count);
  };
  const sampler = setInterval(sampleQemu, 10);
  sampler.unref();
  try {
    const initialize = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'm04-test', version: '1.0.0' },
    });
    assert.equal(initialize.result.protocolVersion, '2024-11-05');
    assert.equal(initialize.result.serverInfo.name, 'uv008-mcp');
    client.notify('notifications/initialized');
    const ping = await client.request('ping');
    assert.deepEqual(ping.result, {});

    const list = await client.request('tools/list');
    assert.deepEqual(list.result.tools.map(tool => tool.name), [
      'uv008_session_start',
      'uv008_set_control',
      'uv008_replay_scenario',
      'uv008_get_registers',
      'uv008_get_timeline',
      'uv008_session_stop',
    ]);

    const started = await client.tool('uv008_session_start', {
      imagePath: firmwareImage,
      engine: 'native',
      icountShift: 4,
    });
    assert.equal(typeof started.sessionId, 'string');
    assert.equal(started.engine, 'native');
    assert.equal(started.icountShift, 4);
    await delay(25);
    sampleQemu();
    assert.equal(qemuChildPids(client.child.pid).length, 1, 'live session must own exactly one native qemu child');

    const control = await client.tool('uv008_set_control', {
      sessionId: started.sessionId,
      control: 'MENU_OK',
      value: true,
    });
    assert.equal(control.acknowledged, true);
    assert.equal(control.pressed, true);
    assert.equal(control.state.keyMask, 0x2000);
    await delay(50);

    const liveRegisters = await client.tool('uv008_get_registers', { sessionId: started.sessionId });
    assert.equal(liveRegisters.sessionId, started.sessionId);
    for (const name of [
      'GPIO1_DR', 'GPIO1_EXT_PORTA', 'GPIO2_EXT_PORTA',
      'GPIO0_EXT_PORTA', 'TIMER0_CTRL', 'ADC_DATA_AB',
    ]) {
      assert.match(liveRegisters.values[name], /^0x[0-9a-f]{8}$/);
    }

    const replay = await client.tool('uv008_replay_scenario', {
      sessionId: started.sessionId,
      scenarioPath: menuScenarioPath,
      speed: 'accelerated',
    }, { timeoutMs: 30000 });
    assert.equal(replay.schemaVersion, 'uv008.replay-result.v1');
    assert.equal(replay.exitedCleanly, true);
    assert.equal(replay.eventCount, 3093);
    assert.equal(Object.hasOwn(replay, 'events'), false, 'MCP replay summary must omit the full events array');
    assert.deepEqual(replay.frameHashes, ['3b740900', 'e6614239', '861e13a1']);
    assertMenuOkPressReleaseSequence(replay.registerTransitions);

    const timeline = await client.tool('uv008_get_timeline', { sessionId: started.sessionId });
    assert.equal(timeline.eventCount, 3093);
    assert.equal(timeline.replayed, true);
    assertMonotonicEvents(timeline.events);
    assert.deepEqual(orderedFrameUpdateHashes(timeline.events), ['3b740900', 'e6614239', '861e13a1']);
    assertMenuOkPressReleaseSequence(timeline.events.filter(event => event.type === 'register'));

    const filtered = await client.tool('uv008_get_timeline', {
      sessionId: started.sessionId,
      sinceTickMs: 3000,
    });
    assert.ok(filtered.eventCount < timeline.eventCount);
    assert.ok(filtered.events.every(event => !Number.isInteger(event.tickMs) || event.tickMs >= 3000));

    const stopped = await client.tool('uv008_session_stop', { sessionId: started.sessionId });
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.eventCount, 3093);
    assert.equal(stopped.finalFrameHash, '861e13a1');
  } finally {
    clearInterval(sampler);
    const exit = await client.close();
    assert.equal(exit?.signal, null, `MCP server did not shut down cleanly; stderr:\n${client.stderr}`);
  }
  assert.equal(maxQemuChildren <= 1, true, `saw simultaneous qemu child counts ${qemuSamples.join(',')}`);
  assert.equal(qemuChildPids(client.child.pid).length, 0, 'qemu child remained after MCP session stop');
  client.assertProtocolClean();
  assert.match(client.stderr, /stdio server ready/);
});

hardwareTest('native and wasm CLI replay produce identical events for an inline scenario', { timeout: 300000 }, async t => {
  const temporary = mkdtempSync(join(tmpdir(), 'uv008-m04-cross-'));
  try {
    const scenario = {
      schemaVersion: 'uv008.scenario.v1',
      name: 'm04-inline-cross-engine-short',
      initialState: { mode: 'reset' },
      seed: 0,
      stopTickMs: 3400,
      firmwareRef: { expectedSha256: expectedFirmwareSha256 },
      inputs: [
        { tickMs: 3000, seq: 0, control: 'MENU_OK', pressed: true },
        { tickMs: 3120, seq: 1, control: 'MENU_OK', pressed: false },
      ],
    };
    const scenarioPath = join(temporary, 'scenario.json');
    writeFileSync(scenarioPath, `${JSON.stringify(scenario, null, 2)}\n`);

    const nativeStart = performance.now();
    const native = parseSingleJsonStdout(runCli(uv008CliArgs('replay', scenarioPath, [
      '--speed', 'accelerated', '--engine', 'native', '--icount-shift', '4',
    ]), { timeoutMs: 30000 }));
    const nativeSeconds = (performance.now() - nativeStart) / 1000;

    const wasmStart = performance.now();
    const wasm = parseSingleJsonStdout(runCli(uv008CliArgs('replay', scenarioPath, [
      '--speed', 'accelerated', '--engine', 'wasm', '--icount-shift', '4',
    ]), { timeoutMs: 240000 }));
    const wasmSeconds = (performance.now() - wasmStart) / 1000;
    t.diagnostic(`cross-engine replay wall time: native ${nativeSeconds.toFixed(2)}s, wasm ${wasmSeconds.toFixed(2)}s`);

    assert.equal(native.exitedCleanly, true);
    assert.equal(wasm.exitedCleanly, true);
    assert.ok(native.events.length > 1000);
    assert.equal(
      JSON.stringify(native.events),
      JSON.stringify(wasm.events),
      'native and wasm observation arrays differ at icount shift 4',
    );
    assert.deepEqual(native.frameHashes, ['3b740900', 'e6614239']);
    assert.deepEqual(wasm.frameHashes, native.frameHashes);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('static packaging has zero docs firmware blobs and syncs runtime files', { timeout: 60000 }, () => {
  const docsRoot = join(simulatorRoot, 'docs');
  assert.deepEqual(
    walkFiles(docsRoot).filter(path => path.endsWith('.bin')),
    [],
    'docs/ must never contain firmware or other .bin files',
  );

  for (let run = 1; run <= 2; run++) {
    const packaged = spawnSync('bash', ['scripts/package-docs.sh'], {
      cwd: simulatorRoot,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(
      packaged.status,
      0,
      `package-docs run ${run} failed\nstdout:\n${packaged.stdout}\nstderr:\n${packaged.stderr}`,
    );
    for (const name of ['bridge.mjs', 'worker.mjs']) {
      const source = readFileSync(join(simulatorRoot, 'engine/m02', name), 'utf8');
      const expected = source
        .replace('../../src/fm-tx-validation.mjs', '../m04/fm-tx-validation.mjs')
        .replace('../../build/m02/wasm/qemu-system-cskyv2.js', './wasm/qemu-system-cskyv2.js');
      assert.equal(readFileSync(join(docsRoot, 'runtime/m02', name), 'utf8'), expected);
    }
    assert.deepEqual(
      readFileSync(join(docsRoot, 'runtime/m04/fm-tx-validation.mjs')),
      readFileSync(join(simulatorRoot, 'src/fm-tx-validation.mjs')),
    );
  }
});
