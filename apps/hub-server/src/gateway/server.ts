import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { consoleWebSocketProtocol } from '@omni-hub/shared-types';
import type { HubDatabase } from '../db/index.js';
import { HubAccess, type HubAccessConfig, type Principal } from './access.js';
import { HubControl, type HubCredentialSource } from './hub-control.js';
import { authTarget, identifier, webOrigin } from './wire.js';

const targetIdentifier = z.union([webOrigin, z.string().regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/).max(256)]);
const leaseDuration = z.number().int().min(1_000).max(120_000).default(30_000);
const leaseReason = z.enum(['manual', 'auth_prompt', 'captcha', 'circuit_breaker', 'risk_check']);
const acquireBody = z.object({ reason: leaseReason.default('manual'), ttlMs: leaseDuration });
const renewBody = z.object({ leaseId: identifier, ttlMs: leaseDuration });
const releaseBody = z.object({ leaseId: identifier, resumeAgent: z.boolean().default(false) });
const resetBody = z.object({ targetIdentifier });
const deviceParams = z.object({ deviceId: identifier });
const lookup = z.object({ credentialId: identifier, target: authTarget });
const clipboardBody = z.object({ url: webOrigin, username: z.string().max(256), label: z.string().max(128).optional() });
const policyInput = z.object({
  ruleId: identifier,
  enabled: z.boolean(),
  agentPattern: z.union([z.literal('*'), identifier]),
  devicePattern: z.union([z.literal('*'), identifier]),
  targetIdentifier,
  credentialId: identifier,
  autoSubmit: z.boolean(),
  maxConsecutiveFailures: z.number().int().min(1).max(2),
});

export interface HubServerOptions {
  db: HubDatabase;
  credentials: HubCredentialSource;
  access: HubAccessConfig;
  consoleOrigins?: string[];
}

export async function createHubServer(options: HubServerOptions) {
  const origins = new Set(options.consoleOrigins ?? []);
  if ([...origins].some((origin) => !webOrigin.safeParse(origin).success)) {
    throw new Error('Hub console origins must be exact web origins');
  }
  const access = new HubAccess(options.access);
  const control = new HubControl(options.db, options.credentials);
  const app = Fastify({ logger: false, bodyLimit: 32 * 1024, requestTimeout: 15_000 });
  const authorized = new WeakMap<FastifyRequest, Principal>();
  const permittedOrigin = (request: FastifyRequest) => !request.headers.origin || origins.has(request.headers.origin);

  app.setErrorHandler((_error, _request, reply) => {
    reply.code(500).send({ error: 'Hub operation failed' });
  });
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('Cache-Control', 'no-store');
    return payload;
  });
  await app.register(cors, {
    origin: (origin, callback) => callback(null, Boolean(origin && origins.has(origin))),
    allowedHeaders: ['Authorization', 'Content-Type'],
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  });
  await app.register(websocket, {
    options: {
      maxPayload: 3_100_000,
      perMessageDeflate: false,
      handleProtocols: (protocols) => protocols.has(consoleWebSocketProtocol) ? consoleWebSocketProtocol : false,
    },
    preClose(done) {
      control.close();
      for (const socket of this.websocketServer.clients) {
        socket.terminate();
      }
      this.websocketServer.close(done);
    },
  });

  function requireRole(role: Principal['role']) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      const principal = access.authenticate(request.headers.authorization);
      if (!principal || principal.role !== role || !permittedOrigin(request)) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      authorized.set(request, principal);
    };
  }

  const operator = { preHandler: requireRole('operator') };
  const principalOf = <Role extends Principal['role']>(request: FastifyRequest, role: Role) => {
    const principal = authorized.get(request);
    return principal?.role === role ? principal as Extract<Principal, { role: Role }> : undefined;
  };

  app.get('/healthz', async () => ({ ok: true }));
  app.get('/api/devices', operator, async () => ({ devices: control.sessions.listDevices() }));
  app.get('/api/credentials', operator, async () => ({ credentials: options.db.listCredentialMetadata() }));
  app.get('/api/interventions', operator, async () => ({ interventions: options.db.listInterventions() }));
  app.get('/api/audit', operator, async () => ({ records: options.db.listAudit() }));
  app.get('/api/policies', operator, async () => ({ policies: options.db.listPolicies() }));

  app.put('/api/policies/:ruleId', operator, async (request, reply) => {
    const parsed = policyInput.safeParse(request.body);
    if (!parsed.success || (request.params as { ruleId: string }).ruleId !== parsed.data.ruleId) {
      return invalid(reply);
    }
    const policy = parsed.data;
    const metadata = options.db.listCredentialMetadata().find((credential) => credential.credentialId === policy.credentialId);
    if (!metadata || ![...metadata.allowedOrigins, ...metadata.allowedAppIds].includes(policy.targetIdentifier)) {
      return reply.code(409).send({ error: 'Credential binding does not match this target' });
    }
    options.db.savePolicy(policy);
    return { policy };
  });

  app.delete('/api/policies/:ruleId', operator, async (request, reply) => {
    const parsed = identifier.safeParse((request.params as { ruleId: string }).ruleId);
    return parsed.success ? { deleted: options.db.deletePolicy(parsed.data) } : invalid(reply);
  });

  app.post('/api/credentials/onepassword', operator, async (request, reply) => {
    const parsed = lookup.safeParse(request.body);
    if (!parsed.success) {
      return invalid(reply);
    }
    const metadata = await options.credentials.addOnePassword?.(parsed.data.credentialId, parsed.data.target);
    if (!metadata) {
      return reply.code(404).send({ error: 'No authorized credential binding found' });
    }
    options.db.saveCredentialMetadata(metadata);
    return { credential: metadata };
  });

  app.post('/api/credentials/apple/import', operator, async (_request, reply) => {
    if (!options.credentials.chooseAppleImport) {
      return unavailable(reply);
    }
    return { imported: await options.credentials.chooseAppleImport() };
  });

  app.post('/api/credentials/apple/clipboard', operator, async (request, reply) => {
    const parsed = clipboardBody.safeParse(request.body);
    if (!parsed.success) {
      return invalid(reply);
    }
    if (!options.credentials.importAppleClipboard) {
      return unavailable(reply);
    }
    await options.credentials.importAppleClipboard(parsed.data);
    return { imported: true };
  });

  app.post('/api/devices/:deviceId/lease', operator, async (request, reply) => {
    const params = deviceParams.safeParse(request.params);
    const body = acquireBody.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return invalid(reply);
    }
    const lease = control.acquire(params.data.deviceId, principalOf(request, 'operator')!.operatorId, body.data.reason, body.data.ttlMs);
    return lease ? reply.code(201).send({ lease }) : unavailable(reply);
  });

  app.post('/api/devices/:deviceId/lease/renew', operator, async (request, reply) => {
    const params = deviceParams.safeParse(request.params);
    const body = renewBody.safeParse(request.body);
    if (!params.success || !body.success) {
      return invalid(reply);
    }
    const holder = { ...params.data, leaseId: body.data.leaseId, operatorId: principalOf(request, 'operator')!.operatorId };
    const lease = control.renew(holder, body.data.ttlMs);
    return lease ? { lease } : unavailable(reply);
  });

  app.post('/api/devices/:deviceId/lease/release', operator, async (request, reply) => {
    const params = deviceParams.safeParse(request.params);
    const body = releaseBody.safeParse(request.body);
    if (!params.success || !body.success) {
      return invalid(reply);
    }
    const holder = { ...params.data, leaseId: body.data.leaseId, operatorId: principalOf(request, 'operator')!.operatorId };
    return control.release(holder, body.data.resumeAgent) ? { released: true } : unavailable(reply);
  });

  app.post('/api/devices/:deviceId/circuit/reset', operator, async (request, reply) => {
    const params = deviceParams.safeParse(request.params);
    const body = resetBody.safeParse(request.body);
    if (!params.success || !body.success) {
      return invalid(reply);
    }
    return control.resetCircuit(params.data.deviceId, body.data.targetIdentifier) ? { reset: true } : unavailable(reply);
  });

  app.post('/api/devices/:deviceId/autofill', operator, async (request, reply) => {
    const params = deviceParams.safeParse(request.params);
    const body = z.object({ leaseId: identifier.optional() }).safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return invalid(reply);
    }
    const requested = body.data.leaseId
      ? await control.requestOperatorAutofill({
        ...params.data, leaseId: body.data.leaseId, operatorId: principalOf(request, 'operator')!.operatorId,
      })
      : control.requestAutofill(params.data.deviceId);
    return requested ? { requested: true } : unavailable(reply);
  });

  app.post('/api/console-ticket', operator, async (request, reply) => {
    const origin = request.headers.origin;
    if (!origin || !origins.has(origin)) {
      return reply.code(403).send({ error: 'Console origin is not allowed' });
    }
    const ticket = access.issueConsoleTicket(principalOf(request, 'operator')!, origin);
    return ticket ? { ticket } : reply.code(429).send({ error: 'No console tickets available' });
  });

  app.get('/ws/sidecar', { websocket: true, preValidation: requireRole('sidecar') }, (socket, request) => {
    control.acceptSidecar(socket, principalOf(request, 'sidecar')!);
  });

  app.get('/ws/console', {
    websocket: true,
    preValidation: async (request, reply) => {
      const origin = request.headers.origin;
      const principal = origin && origins.has(origin)
        ? access.consumeConsoleTicket(request.headers['sec-websocket-protocol'], origin)
        : !origin ? access.authenticate(request.headers.authorization) : null;
      if (principal?.role !== 'operator') {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      authorized.set(request, principal);
    },
  }, (socket, request) => {
    control.acceptConsole(socket, principalOf(request, 'operator')!.operatorId);
  });

  app.post('/mcp', { preHandler: requireRole('agent') }, async (request, reply) => {
    const agentName = principalOf(request, 'agent')!.agentName;
    const server = new McpServer({ name: 'omni-takeover-hub', version: '0.1.0' });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const disconnect = new AbortController();
    server.registerTool('request_human_takeover', {
      description: 'Wait for an operator to finish a takeover on the provisioned device.',
      inputSchema: { deviceId: identifier, reason: z.string().min(1).max(160), targetIdentifier },
    }, async (args, extra) => {
      try {
        const resumed = await control.requestHuman(args.deviceId, agentName, args.targetIdentifier,
          AbortSignal.any([extra.signal, disconnect.signal]));
        return { content: [{ type: 'text', text: resumed ? 'Agent may resume.' : 'Takeover is unavailable.' }], isError: !resumed };
      } catch {
        return { content: [{ type: 'text', text: 'Takeover is unavailable.' }], isError: true };
      }
    });
    await server.connect(transport);
    reply.hijack();
    reply.raw.setHeader('Cache-Control', 'no-store');
    reply.raw.once('close', () => {
      disconnect.abort();
      void server.close().catch(() => {});
    });
    await transport.handleRequest(request.raw, reply.raw, request.body);
  });
  app.route({
    method: ['GET', 'DELETE'], url: '/mcp', preHandler: requireRole('agent'),
    handler: (_request, reply) => reply.code(405).send({ error: 'Use MCP POST requests' }),
  });
  return { app, control };
}

function invalid(reply: FastifyReply) {
  return reply.code(400).send({ error: 'Invalid request' });
}

function unavailable(reply: FastifyReply) {
  return reply.code(409).send({ error: 'The requested device action is unavailable' });
}
