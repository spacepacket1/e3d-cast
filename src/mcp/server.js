'use strict';

// Model Context Protocol server (stdio) for Cast. Zero dependencies: MCP over
// stdio is newline-delimited JSON-RPC 2.0. Matches the conventions of the
// e3d-pilot MCP server. Never writes anything but protocol messages to stdout.

const path = require('path');
const readline = require('readline');
const { createClient, redact } = require('./client');
const { createTools, errorText } = require('./tools');

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const VERSION = (() => {
  try { return require('../../package.json').version; } catch (_error) { return '0.0.0'; }
})();

const envInt = (env, name, dflt) => {
  const n = Number.parseInt(env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

function loadConfig(env = process.env) {
  return {
    baseUrl: env.CAST_API_URL || 'https://cast.e3d.ai',
    key: (env.CAST_CREDIT_KEY || env.CAST_API_KEY || '').trim(),
    maxCredits: envInt(env, 'CAST_MCP_MAX_CREDITS', 1000),
    readOnly: /^(1|true|yes)$/i.test(env.CAST_MCP_READ_ONLY || ''),
    downloadDir: path.resolve(env.CAST_MCP_DOWNLOAD_DIR || path.join(process.cwd(), 'cast-downloads')),
    maxDownloadBytes: envInt(env, 'CAST_MCP_MAX_DOWNLOAD_MB', 500) * 1024 * 1024,
    timeoutMs: envInt(env, 'CAST_MCP_TIMEOUT_SEC', 60) * 1000,
    maxConcurrentSpends: envInt(env, 'CAST_MCP_MAX_CONCURRENT_SPENDS', 2),
    pollMs: envInt(env, 'CAST_MCP_POLL_MS', 4000),
  };
}

const INSTRUCTIONS = [
  'Cast turns a topic, a transcript or an audio URL into a finished captioned video.',
  'Workflow: cast_quote first (free), then cast_create_video with max_credits (spends credits), then cast_get_job with wait_seconds until it succeeds, then cast_download_artifact (or, on the hosted server, cast_get_download_link) to get the video.',
  'Never create a video unless the user asked for one. Tell the user the quoted cost before spending.',
  'Cast does not publish or email anything; it only produces files.',
].join(' ');

// Local stdio mode reads everything from the environment. Hosted mode (src/mcp/http.js) passes the caller's key
// explicitly and overrides config, so a CAST_CREDIT_KEY in the server's own environment is never used for a caller.
function createServer({ env = process.env, write, log = () => {}, fetchImpl, key, configOverrides, hooks, hosted } = {}) {
  const config = Object.assign(loadConfig(env), configOverrides || {});
  if (key !== undefined) config.key = key;
  const client = createClient({ baseUrl: config.baseUrl, key: config.key, timeoutMs: config.timeoutMs, fetchImpl });
  const tools = createTools({ client, config, hooks, hosted });
  const byName = new Map(tools.map((t) => [t.name, t]));
  let activeSpends = 0;
  let initialized = false;
  const cancelled = new Set();

  const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
  const replyError = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });

  async function callTool(params) {
    const tool = byName.get(params && params.name);
    if (!tool) return { code: -32602, message: `Unknown tool: ${params && params.name}` };
    const args = (params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)) ? params.arguments : {};
    if (tool.spends) {
      if (activeSpends >= config.maxConcurrentSpends) {
        return { result: { isError: true, content: [{ type: 'text', text: `Too many videos are being started at once (limit ${config.maxConcurrentSpends}). Wait for one to start, then try again.` }] } };
      }
      activeSpends += 1;
    }
    try {
      const result = await tool.handler(args, { cancelled: () => false });
      return { result };
    } catch (error) {
      log(`tool ${tool.name} failed: ${redact(error && error.message || error, config.key)}`);
      return { result: { isError: true, content: [{ type: 'text', text: errorText(error, config.key) }] } };
    } finally {
      if (tool.spends) activeSpends -= 1;
    }
  }

  async function handle(message) {
    if (!message || message.jsonrpc !== '2.0') return;
    const { id, method, params } = message;
    const isRequest = id !== undefined && id !== null && typeof method === 'string';
    if (!isRequest) {
      if (method === 'notifications/initialized') initialized = true;
      if (method === 'notifications/cancelled' && params) cancelled.add(params.requestId);
      return; // notifications and stray responses get no reply
    }
    switch (method) {
      case 'initialize': {
        const asked = params && params.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0];
        return reply(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'e3d-cast', version: VERSION },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return reply(id, {});
      case 'tools/list':
        return reply(id, {
          tools: tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
        });
      case 'tools/call': {
        const outcome = await callTool(params);
        if (outcome.code) return replyError(id, outcome.code, outcome.message);
        return reply(id, outcome.result);
      }
      case 'resources/list':
        return reply(id, { resources: [] });
      case 'prompts/list':
        return reply(id, { prompts: [] });
      default:
        return replyError(id, -32601, `Method not found: ${method}`);
    }
  }

  return { handle, config, isInitialized: () => initialized };
}

function runStdio() {
  const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  const log = (line) => process.stderr.write(`[e3d-cast-mcp] ${line}\n`);
  const server = createServer({ write: out, log });
  const { config } = server;
  log(`ready (api ${config.baseUrl}, ${config.key ? 'credit key set' : 'no credit key: read-only tools only'}, ` +
    `${config.readOnly ? 'READ-ONLY' : `spend cap ${config.maxCredits} credits/video`})`);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Set();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch (_error) {
      return out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    const task = Promise.resolve(server.handle(message)).catch((error) => {
      log(`internal error: ${redact(error && error.stack || error, config.key)}`);
      if (message && message.id !== undefined && message.id !== null) {
        out({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Internal error' } });
      }
    }).finally(() => pending.delete(task));
    pending.add(task);
  });
  // Let in-flight calls finish when the client closes stdin.
  rl.on('close', () => { Promise.allSettled([...pending]).then(() => process.exit(0)); });
}

module.exports = { createServer, loadConfig, runStdio, SUPPORTED_PROTOCOLS, INSTRUCTIONS };
