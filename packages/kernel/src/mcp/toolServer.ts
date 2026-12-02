import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { LedgerEntry, McpEndpoint, Vendor } from '../core/types.js';
import type { PlanSpec } from '../graph/plan.js';

export type Toolset = 'planner' | 'worker';
/** ok:false is returned to the model as an MCP error result carrying the text. */
export interface ToolReply { ok: boolean; text: string }
export interface ToolHandlers {
  planSubmit(nodeId: string, plan: PlanSpec): Promise<ToolReply>;
  nodeAdd(nodeId: string, plan: PlanSpec): Promise<ToolReply>;
  nodeMessage(nodeId: string, a: { key: string; message: string }): Promise<ToolReply>;
  nodeRerun(nodeId: string, a: { key: string; vendor?: Vendor; model?: string; note?: string; doneCommands?: string[] }): Promise<ToolReply>;
  taskFinish(nodeId: string, a: { outcome: 'done' | 'failed'; summary: string }): Promise<ToolReply>;
  askHuman(nodeId: string, a: { question: string }): Promise<ToolReply>;
  reportProgress(nodeId: string, a: LedgerEntry): Promise<ToolReply>;
  /**
   * Answers Claude's permission prompt (`--permission-prompt-tool`). The reply text is the JSON the CLI expects
   * (`{"behavior":"allow","updatedInput":...}` or `{"behavior":"deny","message":...}`). `signal` aborts when the
   * HTTP client goes away before the reply is sent.
   */
  permission(nodeId: string, a: { tool_name: string; input: unknown; tool_use_id?: string }, signal?: AbortSignal): Promise<ToolReply>;
}
export interface ToolHost {
  register(nodeId: string, toolset: Toolset): McpEndpoint;
  unregister(nodeId: string): void;
  close(): Promise<void>;
}
export type StartTools = (h: ToolHandlers) => Promise<ToolHost>;

const vendor = z.enum(['claude', 'codex']);
const planNode = z.object({
  key: z.string().describe('Short unique id: lowercase letters, digits and dashes, starting with a letter.'),
  title: z.string(),
  goal: z.string().describe('What this node must achieve.'),
  deliverables: z.string().describe('What the node must produce when it is done.'),
  resources: z.string().optional().describe('Files, docs or context the node should use.'),
  boundaries: z.string().optional().describe('What the node must not touch or do.'),
  doneCommands: z.array(z.string()).default([]).describe('Shell commands that must succeed for the node to count as done.'),
  dependsOn: z.array(z.string()).optional().describe('Keys of nodes that must finish before this one starts.'),
  readOnly: z.boolean().optional().describe('True if the node only reads and must not change files.'),
  vendor: vendor.optional(),
  model: z.string().optional(),
  role: z.string().optional(),
});
const planShape = { nodes: z.array(planNode), notes: z.string().optional() };

const askHumanShape = { question: z.string() };
const reportShape = {
  satisfied: z.boolean().describe('True when the goal is fully met.'),
  looping: z.boolean().describe('True if you are repeating yourself without new results.'),
  progressing: z.boolean().describe('True if the last steps moved the work forward.'),
  next: z.string().describe('The next step you will take.'),
  knownFacts: z.array(z.string()).optional(),
  openQuestions: z.array(z.string()).optional(),
  note: z.string().optional(),
};

function buildServer(nodeId: string, toolset: Toolset, h: ToolHandlers, callGone: AbortSignal): McpServer {
  const server = new McpServer({ name: 'trellis', version: '0.0.0' });
  const run = async (f: () => Promise<ToolReply>) => {
    try {
      const r = await f();
      return r.ok ? { content: [{ type: 'text' as const, text: r.text }] } : { content: [{ type: 'text' as const, text: r.text }], isError: true };
    } catch (e) {
      return { content: [{ type: 'text' as const, text: e instanceof Error ? e.message : String(e) }], isError: true };
    }
  };
  if (toolset === 'planner') {
    server.registerTool('plan_submit', {
      description: "Submit the plan of child nodes that will do the work. Call this once after you have analysed the task. If the reply says \"Submitted for the user's review\", end your turn; you will be woken with the decision. Otherwise the reply tells you whether it was accepted; a plan that breaks the rules returns the errors to fix.",
      inputSchema: planShape,
    }, (a) => run(() => h.planSubmit(nodeId, a as PlanSpec)));
    server.registerTool('node_add', {
      description: "Add more nodes to the plan you already submitted. Use it when you discover extra work while the plan is running. It may need the user's approval; if so, end your turn — you will be woken with the decision.",
      inputSchema: planShape,
    }, (a) => run(() => h.nodeAdd(nodeId, a as PlanSpec)));
    server.registerTool('node_message', {
      description: 'Give new instructions to one of your FAILED child nodes; it resumes in the same session and worktree. Not for running or done nodes (use node_rerun for done ones).',
      inputSchema: { key: z.string(), message: z.string() },
    }, (a) => run(() => h.nodeMessage(nodeId, a)));
    server.registerTool('node_rerun', {
      description: "Run a failed, done or canceled (for example reverted by the user) child node again as a new version, optionally on a different vendor or model, with a note about what to do differently, and with corrected doneCommands that replace its check commands (a node that writes code needs at least one, a read-only node none). Use it when a node failed, its check command was wrong, or its result was not good enough. It may need the user's approval; if so, end your turn — you will be woken with the decision.",
      inputSchema: {
        key: z.string(), vendor: vendor.optional(), model: z.string().optional(), note: z.string().optional(),
        doneCommands: z.array(z.string()).optional().describe('Check commands for the new version, replacing the old ones.'),
      },
    }, (a) => run(() => h.nodeRerun(nodeId, a)));
    server.registerTool('task_finish', {
      description: 'End the whole task with an outcome and a summary for the user. Call it only when the work is complete or cannot be completed.',
      inputSchema: { outcome: z.enum(['done', 'failed']), summary: z.string() },
    }, (a) => run(() => h.taskFinish(nodeId, a)));
  }
  server.registerTool('ask_human', {
    description: 'Ask the user a question when you are blocked by missing information. If the reply says "Your question was sent to the user", end your turn; you will be resumed with the answer. Otherwise the reply contains the answer.',
    inputSchema: askHumanShape,
  }, (a) => run(() => h.askHuman(nodeId, a)));
  server.registerTool('permission', {
    description: 'Used by the CLI to ask the kernel whether a tool call may run. Not for you to call.',
    inputSchema: { tool_name: z.string(), input: z.record(z.string(), z.unknown()), tool_use_id: z.string().optional() },
  }, (a, extra) => run(() => h.permission(nodeId, a, AbortSignal.any([callGone, extra.signal]))));
  server.registerTool('report_progress', {
    description: 'Report where you stand: whether the goal is met, whether you are making progress, and your next step. Call it after each meaningful chunk of work.',
    inputSchema: reportShape,
  }, (a) => run(() => h.reportProgress(nodeId, a as LedgerEntry)));
  return server;
}

const MAX_BODY_BYTES = 1024 * 1024;
class BodyTooLarge extends Error {}

/** Reads the request body; a body beyond MAX_BODY_BYTES (declared or actual) rejects with BodyTooLarge, unread. */
const readBody = (req: http.IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) { reject(new BodyTooLarge()); return; }
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (c: Buffer) => {
    size += c.length;
    if (size > MAX_BODY_BYTES) { chunks.length = 0; reject(new BodyTooLarge()); return; }
    chunks.push(c);
  });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

export const startToolServer: StartTools = async (handlers) => {
  const routes = new Map<string, { nodeId: string; toolset: Toolset }>();

  let port = 0;
  // DNS-rebinding guard: only the loopback names this server was reached by are accepted as Host.
  const hostOk = (host: string | undefined): boolean => {
    const h = host?.toLowerCase();
    return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
  };

  const httpServer = http.createServer((req, res) => {
    void (async () => {
      if (!hostOk(req.headers.host)) { res.writeHead(403).end(); return; }
      const m = /^\/mcp\/([A-Za-z0-9_-]+)\/?$/.exec((req.url ?? '').split('?')[0] ?? '');
      const route = m?.[1] === undefined ? undefined : routes.get(m[1]);
      if (!route) { res.writeHead(404).end(); return; }
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
      let body: unknown;
      try { body = JSON.parse(await readBody(req)); } catch (e) {
        if (e instanceof BodyTooLarge) {
          res.writeHead(413, { connection: 'close' }).end(() => req.destroy()); // the rest of the body is never read
          return;
        }
        res.writeHead(400, { 'content-type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }));
        return;
      }
      // Aborts when the client hangs up before the reply is out: a call that waits for a person is then abandoned.
      const gone = new AbortController();
      res.on('close', () => { if (!res.writableFinished) gone.abort(); });
      const server = buildServer(route.nodeId, route.toolset, handlers, gone.signal);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    })().catch(() => { if (!res.headersSent) res.writeHead(500).end(); else res.end(); });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  port = (httpServer.address() as AddressInfo).port;

  return {
    register(nodeId, toolset) {
      const token = randomBytes(24).toString('base64url');
      routes.set(token, { nodeId, toolset });
      return { name: 'trellis', url: `http://127.0.0.1:${port}/mcp/${token}` };
    },
    unregister(nodeId) {
      for (const [token, r] of routes) if (r.nodeId === nodeId) routes.delete(token);
    },
    close() {
      return new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
    },
  };
};
