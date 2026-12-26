import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  DEFAULT_ICOUNT_SHIFT,
  DEFAULT_REPLAY_TIMEOUT_MS,
  buildReplayResult,
  canonicalizeObservationEvents,
  loadScenarioFile,
} from './cli-uv008.mjs';
import { createNodeUv008Session } from './node-uv008.mjs';
import { normalizeScenario } from './scenario.mjs';
import { createSimulatorSession } from './session.mjs';

/**
 * Minimal stateful UV008 MCP server using newline-delimited JSON-RPC 2.0.
 *
 * stdout is reserved exclusively for protocol messages (one complete JSON
 * object per line). Diagnostics and lifecycle logging go only to stderr.
 * No npm packages or MCP SDK are required.
 */

const SERVER_NAME = 'uv008-mcp';
const SERVER_VERSION = '1.0.0';
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const RECENT_TRANSITION_LIMIT = 64;

const sessions = new Map();
let shutdownPromise = null;

const sessionIdSchema = {
  type: 'string',
  format: 'uuid',
  description: 'Session identifier returned by uv008_session_start',
};

const toolDefinitions = Object.freeze([
  {
    name: 'uv008_session_start',
    description: 'Boot a free-running paced UV008 machine and return a stateful session id',
    inputSchema: {
      type: 'object',
      required: ['imagePath'],
      additionalProperties: false,
      properties: {
        imagePath: { type: 'string', description: 'Path to the local UV008 firmware image' },
        engine: { type: 'string', enum: ['native', 'wasm'], default: 'native' },
        icountShift: { type: 'integer', minimum: 0, default: DEFAULT_ICOUNT_SHIFT },
      },
    },
  },
  {
    name: 'uv008_set_control',
    description: 'Apply one live UV008 control state: boolean press for keys/buttons/POWER, positive detent count for rotary controls, or integer 0..32 for VOLUME',
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'control', 'value'],
      additionalProperties: false,
      properties: {
        sessionId: sessionIdSchema,
        control: { type: 'string', description: 'Canonical uv008.scenario.v1 control name' },
        value: {
          description: 'boolean for keys/buttons/POWER, positive integer detents for ROTARY_CW/ROTARY_CCW, integer 0..32 for VOLUME',
        },
      },
    },
  },
  {
    name: 'uv008_replay_scenario',
    description: 'Stop the live machine, replay a uv008.scenario.v1 document deterministically from fresh boot, and retain the recorded timeline in the session',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      additionalProperties: false,
      properties: {
        sessionId: sessionIdSchema,
        scenario: { type: 'object', description: 'Inline uv008.scenario.v1 object' },
        scenarioPath: { type: 'string', description: 'Path to a uv008.scenario.v1 JSON file' },
        speed: { type: 'string', enum: ['normal', 'accelerated'], default: 'accelerated' },
        timeoutMs: { type: 'integer', minimum: 1, default: DEFAULT_REPLAY_TIMEOUT_MS },
      },
    },
  },
  {
    name: 'uv008_get_registers',
    description: 'Return current/latest decoded register values and recent register transitions for a session',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      additionalProperties: false,
      properties: {
        sessionId: sessionIdSchema,
      },
    },
  },
  {
    name: 'uv008_get_timeline',
    description: 'Return canonical input/register/frame timeline events, firmware FM TX validation when available, and any legacy PTT preview (not firmware validation) for a session, optionally bounded by start and end ticks',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      additionalProperties: false,
      properties: {
        sessionId: sessionIdSchema,
        sinceTickMs: { type: 'integer', minimum: 0 },
        throughTickMs: { type: 'integer', minimum: 0 },
      },
    },
  },
  {
    name: 'uv008_session_stop',
    description: 'Terminate the machine owned by a session and return a final summary',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      additionalProperties: false,
      properties: {
        sessionId: sessionIdSchema,
      },
    },
  },
]);

function writeProtocolMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function response(id, result) {
  writeProtocolMessage({ jsonrpc: '2.0', id, result });
}

function protocolError(id, code, message, data = undefined) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  writeProtocolMessage({ jsonrpc: '2.0', id, error });
}

function logError(message) {
  process.stderr.write(`uv008-mcp: ${message}\n`);
}

function toolTextResult(payload) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ],
  };
}

function toolExecutionError(error) {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }),
      },
    ],
  };
}

function requireObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
}

function validateEngine(engine = 'native') {
  if (engine !== 'native' && engine !== 'wasm') {
    throw new RangeError('engine must be "native" or "wasm"');
  }
  return engine;
}

function validateShift(value = DEFAULT_ICOUNT_SHIFT) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError('icountShift must be a non-negative integer');
  }
  return value;
}

function getSessionRecord(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new TypeError('sessionId must be a non-empty string');
  }
  const record = sessions.get(sessionId);
  if (!record) throw new Error(`unknown or stopped UV008 session "${sessionId}"`);
  return record;
}

function readFirmwareImage(imagePath) {
  if (typeof imagePath !== 'string' || imagePath.length === 0) {
    throw new TypeError('imagePath must be a non-empty string');
  }
  const resolved = resolve(imagePath);
  try {
    return { resolved, bytes: readFileSync(resolved) };
  } catch (error) {
    throw new Error(`cannot read firmware image at ${resolved}: ${error.message}`);
  }
}

function canonicalEventsForRecord(record) {
  if (record.lastReplay) return record.lastReplay.events;
  return canonicalizeObservationEvents(record.session.getTimeline().events);
}

async function uv008SessionStart(args) {
  requireObject(args, 'uv008_session_start arguments');
  const engine = validateEngine(args.engine ?? 'native');
  const icountShift = validateShift(args.icountShift ?? DEFAULT_ICOUNT_SHIFT);
  const { resolved, bytes } = readFirmwareImage(args.imagePath);
  const adapter = createNodeUv008Session({ engine });
  const session = createSimulatorSession(adapter);
  const sessionId = randomUUID();
  try {
    await session.boot(bytes, {
      icountShift,
      paced: true,
    });
  } catch (error) {
    await session.destroy().catch(() => {});
    throw error;
  }
  sessions.set(sessionId, {
    sessionId,
    engine,
    icountShift,
    imagePath: resolved,
    imageSha256: createHash('sha256').update(bytes).digest('hex'),
    session,
    liveRunning: true,
    lastReplay: null,
    createdAt: new Date().toISOString(),
  });
  return {
    sessionId,
    engine,
    icountShift,
    paced: true,
    liveRunning: true,
    imagePath: resolved,
    controlState: session.getControlState(),
  };
}

async function uv008SetControl(args) {
  requireObject(args, 'uv008_set_control arguments');
  const record = getSessionRecord(args.sessionId);
  const value = Object.hasOwn(args, 'value') ? args.value : args.pressed;
  if (!Object.hasOwn(args, 'value') && !Object.hasOwn(args, 'pressed')) {
    throw new TypeError('uv008_set_control requires value (or pressed for boolean controls)');
  }
  // A finished replay exits its engine at the scenario stop tick, and
  // uv008_session_stop destroys the machine entirely. Live input requires a
  // running engine, so a stopped session is transparently re-booted into live
  // paced mode first; the completed replay record remains available through
  // uv008_get_timeline/uv008_get_registers. The fresh boot restarts the radio
  // from reset: control echoes after the restart carry the new boot's ticks.
  let restartedLive = false;
  if (!record.liveRunning) {
    const { bytes } = readFirmwareImage(record.imagePath);
    await record.session.boot(bytes, {
      icountShift: record.icountShift,
      paced: true,
    });
    record.liveRunning = true;
    restartedLive = true;
  }
  const applied = record.session.setControl(args.control, value);
  return {
    sessionId: record.sessionId,
    control: applied.control,
    acknowledged: true,
    pressed: applied.pressed,
    value: applied.value,
    echoTickMs: applied.tickMs,
    echoPending: applied.tickMs === null,
    restartedLive,
    state: applied.state,
  };
}

function loadReplayScenarioArgument(args) {
  const hasInline = args.scenario !== undefined;
  const hasPath = args.scenarioPath !== undefined;
  if (hasInline === hasPath) {
    throw new TypeError('uv008_replay_scenario requires exactly one of scenario or scenarioPath');
  }
  if (hasPath) {
    const loaded = loadScenarioFile(args.scenarioPath);
    return { scenario: loaded.scenario, scenarioFile: loaded.scenarioFile };
  }
  return {
    scenario: normalizeScenario(args.scenario),
    scenarioFile: null,
  };
}

function replaySummaryWithoutEvents(result) {
  const {
    events,
    ...summary
  } = result;
  return {
    ...summary,
    eventCount: events.length,
  };
}

async function uv008ReplayScenario(args) {
  requireObject(args, 'uv008_replay_scenario arguments');
  const record = getSessionRecord(args.sessionId);
  const speed = args.speed ?? 'accelerated';
  if (speed !== 'normal' && speed !== 'accelerated') {
    throw new RangeError('speed must be "normal" or "accelerated"');
  }
  const timeoutMs = args.timeoutMs ?? DEFAULT_REPLAY_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError('timeoutMs must be a positive integer');
  }
  const { scenario, scenarioFile } = loadReplayScenarioArgument(args);
  const expectedSha256 = scenario.firmwareRef?.expectedSha256;
  if (expectedSha256 !== undefined && expectedSha256.toLowerCase() !== record.imageSha256) {
    throw new Error(
      `firmware image SHA-256 mismatch: scenario expects ${expectedSha256.toLowerCase()} but session image is ${record.imageSha256}`,
    );
  }
  const replay = await record.session.replayScenario(scenario, {
    speed,
    icountShift: record.icountShift,
    timeoutMs,
  });
  const result = buildReplayResult({
    engine: record.engine,
    speed,
    icountShift: record.icountShift,
    scenarioFile,
    scenario: replay.scenario,
    stopTickMs: replay.stopTickMs,
    events: replay.events,
    exit: replay.exit,
    transmit: replay.transmit,
    validation: replay.validation,
  });
  record.liveRunning = false;
  record.lastReplay = {
    result,
    events: result.events,
    completedAt: new Date().toISOString(),
  };
  return replaySummaryWithoutEvents(result);
}

async function uv008GetRegisters(args) {
  requireObject(args, 'uv008_get_registers arguments');
  const record = getSessionRecord(args.sessionId);
  const snapshot = record.session.getRegisters();
  const events = canonicalEventsForRecord(record);
  const transitions = events
    .filter(event => event.type === 'register')
    .slice(-RECENT_TRANSITION_LIMIT)
    .map(event => ({
      tickMs: event.tickMs,
      seq: event.seq,
      name: event.name,
      addr: event.addr,
      oldHex: event.oldHex,
      newHex: event.newHex,
    }));
  return {
    sessionId: record.sessionId,
    tickMs: snapshot.tickMs,
    liveRunning: record.liveRunning,
    values: Object.fromEntries(Object.entries(snapshot.registers).map(([name, entry]) => [name, entry.hex])),
    registers: snapshot.registers,
    recentTransitions: transitions,
  };
}

async function uv008GetTimeline(args) {
  requireObject(args, 'uv008_get_timeline arguments');
  const record = getSessionRecord(args.sessionId);
  const sinceTickMs = args.sinceTickMs;
  if (sinceTickMs !== undefined && (!Number.isSafeInteger(sinceTickMs) || sinceTickMs < 0)) {
    throw new RangeError('sinceTickMs must be a non-negative integer');
  }
  const throughTickMs = args.throughTickMs;
  if (throughTickMs !== undefined && (!Number.isSafeInteger(throughTickMs) || throughTickMs < 0)) {
    throw new RangeError('throughTickMs must be a non-negative integer');
  }
  if (sinceTickMs !== undefined && throughTickMs !== undefined && sinceTickMs > throughTickMs) {
    throw new RangeError('sinceTickMs must be less than or equal to throughTickMs');
  }
  const events = canonicalEventsForRecord(record)
    .filter(event => sinceTickMs === undefined ||
      !Number.isInteger(event.tickMs) ||
      event.tickMs >= sinceTickMs)
    .filter(event => throughTickMs === undefined ||
      !Number.isInteger(event.tickMs) ||
      event.tickMs <= throughTickMs);
  const result = {
    sessionId: record.sessionId,
    sinceTickMs: sinceTickMs ?? null,
    throughTickMs: throughTickMs ?? null,
    liveRunning: record.liveRunning,
    replayed: record.lastReplay !== null,
    eventCount: events.length,
    events,
  };
  // The saved session projection is evaluated at the requested tick instead of
  // trimming a previously serialized tail, so rows beyond that tick cannot leak.
  const transmit = record.session.getTransmit({
    throughTickMs: throughTickMs ?? record.lastReplay?.result.stopTickMs ?? undefined,
  });
  if (transmit) result.transmit = transmit;
  const validation = record.session.getValidation({ throughTickMs });
  if (validation) result.validation = validation;
  return result;
}

async function uv008SessionStop(args) {
  requireObject(args, 'uv008_session_stop arguments');
  const record = getSessionRecord(args.sessionId);
  await record.session.destroy();
  sessions.delete(record.sessionId);
  const diagnostics = record.session.getDiagnostics();
  const events = canonicalEventsForRecord(record);
  return {
    sessionId: record.sessionId,
    stopped: true,
    engine: record.engine,
    icountShift: record.icountShift,
    liveRunning: false,
    replayed: record.lastReplay !== null,
    eventCount: events.length,
    finalFrameHash: record.lastReplay?.result.finalFrameHash ?? null,
    frameHashes: record.lastReplay?.result.frameHashes ?? [],
    lastExit: diagnostics.lastExit ?? null,
    diagnostics: {
      statusCount: diagnostics.status.length,
      errorCount: diagnostics.errors.length,
      errors: diagnostics.errors.slice(-8),
    },
  };
}

const toolHandlers = Object.freeze({
  uv008_session_start: uv008SessionStart,
  uv008_set_control: uv008SetControl,
  uv008_replay_scenario: uv008ReplayScenario,
  uv008_get_registers: uv008GetRegisters,
  uv008_get_timeline: uv008GetTimeline,
  uv008_session_stop: uv008SessionStop,
});

async function handleToolsCall(id, params) {
  requireObject(params, 'tools/call params');
  if (typeof params.name !== 'string') {
    throw Object.assign(new TypeError('tools/call params.name must be a string'), { code: -32602 });
  }
  const handler = toolHandlers[params.name];
  if (!handler) {
    throw Object.assign(new Error(`unknown MCP tool "${params.name}"`), { code: -32602 });
  }
  const args = params.arguments === undefined ? {} : requireObject(params.arguments, 'tools/call arguments');
  try {
    const payload = await handler(args);
    response(id, toolTextResult(payload));
  } catch (error) {
    response(id, toolExecutionError(error));
  }
}

async function handleRequest(message) {
  const hasId = Object.hasOwn(message, 'id');
  const id = hasId ? message.id : null;
  if (typeof message.method !== 'string') {
    if (hasId) protocolError(id, -32600, 'JSON-RPC message is missing method');
    return;
  }

  if (message.method === 'notifications/initialized') {
    return;
  }

  try {
    if (message.method === 'initialize') {
      if (!hasId) return;
      const params = message.params && typeof message.params === 'object' ? message.params : {};
      const requested = typeof params.protocolVersion === 'string' && params.protocolVersion.length > 0
        ? params.protocolVersion
        : DEFAULT_PROTOCOL_VERSION;
      response(id, {
        protocolVersion: requested,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: SERVER_NAME,
          version: SERVER_VERSION,
        },
      });
      return;
    }
    if (message.method === 'ping') {
      if (hasId) response(id, {});
      return;
    }
    if (message.method === 'tools/list') {
      if (hasId) response(id, { tools: toolDefinitions });
      return;
    }
    if (message.method === 'tools/call') {
      if (!hasId) return;
      await handleToolsCall(id, message.params ?? {});
      return;
    }
    if (hasId) protocolError(id, -32601, `method not found: ${message.method}`);
  } catch (error) {
    if (!hasId) return;
    const code = Number.isInteger(error?.code) ? error.code : -32603;
    protocolError(id, code, error instanceof Error ? error.message : String(error));
  }
}

function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch (error) {
    protocolError(null, -32700, `parse error: ${error.message}`);
    return;
  }
  const messages = Array.isArray(message) ? message : [message];
  for (const item of messages) {
    if (item === null || typeof item !== 'object' || Array.isArray(item) || item.jsonrpc !== '2.0') {
      protocolError(null, -32600, 'invalid JSON-RPC 2.0 request');
      continue;
    }
    handleRequest(item).catch(error => {
      logError(`internal request failure: ${error instanceof Error ? error.message : String(error)}`);
      if (Object.hasOwn(item, 'id')) {
        protocolError(item.id, -32603, error instanceof Error ? error.message : String(error));
      }
    });
  }
}

async function shutdown() {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    const records = [...sessions.values()];
    sessions.clear();
    await Promise.all(records.map(async record => {
      try {
        await record.session.destroy();
      } catch (error) {
        logError(`failed to stop session ${record.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }));
  })();
  return shutdownPromise;
}

async function shutdownThenExit(code) {
  await shutdown();
  process.exit(code);
}

const input = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});
input.on('line', handleLine);
input.on('close', () => {
  void shutdown();
});
process.on('SIGTERM', () => {
  void shutdownThenExit(0);
});
process.on('SIGINT', () => {
  void shutdownThenExit(0);
});

process.stderr.write('uv008-mcp: stdio server ready\n');
