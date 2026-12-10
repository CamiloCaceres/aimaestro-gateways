/**
 * Google Chat Gateway - entry point.
 *
 * Pub/Sub pull subscriptions in (no public URL needed), the Chat REST API out, AMP between.
 * Binds the management API to 127.0.0.1 by default (BIND_ADDRESS or HOST overrides).
 */

import * as path from 'path';
import { timingSafeEqual } from 'crypto';
import express, { Request, Response, NextFunction } from 'express';
import { loadConfig } from './config.js';
import { resolveBindAddress, formatHttpUrl, exposureWarning, refusesToStart } from './bind-address.js';
import { loadSecurityConfig, type SecurityConfig } from './content-security.js';
import { createAgentResolver } from './agent-resolver.js';
import { createTargetResolver } from './target.js';
import { DmDirectory } from './dm-directory.js';
import { ThreadStore } from './thread-store.js';
import { ChatClient } from './chat-client.js';
import { startBot, processQueued, noticeParked, type BotRuntime, type InboundDeps } from './inbound.js';
import { InboundQueue } from './inbound-queue.js';
import { DedupeStore } from './dedupe.js';
import { ensurePrivateDir } from './state.js';
import { createFirmRuntime, createFirmDeliverHandler, createFirmSpacePostHandler } from './firm.js';
import { metrics } from './metrics.js';
import * as fs from 'fs';
import { startOutboundPoller } from './outbound.js';
import { createActivityRouter } from './api/activity-api.js';
import { createStatsRouter } from './api/stats-api.js';
import type { GatewayConfig } from './types.js';

function authMiddleware(adminToken: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!adminToken) {
      console.warn('[AUTH] No ADMIN_TOKEN configured - API access is unrestricted');
      return next();
    }
    const auth = req.headers.authorization || '';
    const expected = `Bearer ${adminToken}`;
    if (auth.length === expected.length && timingSafeEqual(Buffer.from(auth), Buffer.from(expected))) {
      return next();
    }
    res.status(401).json({ error: 'Unauthorized' });
  };
}

async function main(): Promise<void> {
  let config: GatewayConfig;
  let securityConfig: SecurityConfig;
  try {
    config = await loadConfig();
    securityConfig = loadSecurityConfig();
  } catch (err) {
    console.error('[FATAL] Failed to load config:', err);
    process.exit(1);
  }

  console.log('========================================');
  console.log('AI Maestro - Google Chat Gateway (AMP)');
  console.log('========================================');
  console.log(`Port: ${config.port}`);
  console.log(`Agent: ${config.amp.agentAddress}`);
  console.log(`Default agent: ${config.amp.defaultAgent || (config.firm ? '(none: untagged firm messages go to the firm app)' : '(none: every bot has a dedicated agent)')}`);
  console.log(`Tenant: ${config.amp.tenant}`);
  console.log(`Maestro: ${config.amp.maestroUrl}`);
  console.log(`Inbox: ${config.amp.inboxDir}`);
  console.log(`Bots: ${config.bots.map((b) => b.id).join(', ')}`);
  console.log(`Security: ${securityConfig.operatorUsers.length} operator user(s) whitelisted, ${config.admins.length} admin(s)`);
  console.log(`State: ${config.stateDir}`);
  console.log(`Firm mode: ${config.firm ? `on (bot ${config.firm.botId}, ${new URL(config.firm.inboundUrl).origin}, domains ${config.firm.emailDomains.join(', ')})` : 'off'}`);

  ensurePrivateDir(config.stateDir);

  const resolver = createAgentResolver(config);
  const dms = new DmDirectory(path.join(config.stateDir, 'dm-directory.json'));
  const targetResolver = createTargetResolver(config.cache.userTtlMs, dms);

  const threadStorePath = path.join(config.stateDir, 'thread-store.json');
  const threadStore = new ThreadStore(undefined, threadStorePath);
  // Before 0.2 the store sat next to the code and was saved only on shutdown: import it once.
  const legacyThreadStore = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'thread-store.json');
  if (!fs.existsSync(threadStorePath) && fs.existsSync(legacyThreadStore)) {
    threadStore.load(legacyThreadStore);
    threadStore.save();
  }
  threadStore.startCleanup(60000);

  const firm = config.firm ? createFirmRuntime(config.firm, path.join(config.stateDir, 'firm-threads.json'), dms) : undefined;
  const deps: InboundDeps = {
    config,
    resolver,
    securityConfig: () => securityConfig,
    threadStore,
    dedupe: new DedupeStore(path.join(config.stateDir, 'dedupe.json')),
    firm,
    dms,
  };
  const queue = new InboundQueue(config.stateDir, {
    baseDelayMs: parseInt(process.env.INBOUND_RETRY_BASE_MS || '30000', 10),
  });

  const runtimes: BotRuntime[] = config.bots.map((bot) =>
    startBot(deps, bot, ChatClient.fromCredentials(bot.credentialsFile, bot.impersonateServiceAccount), queue)
  );
  queue.start(
    (entry, once) => processQueued(deps, runtimes, entry, once),
    (entry) => noticeParked(runtimes, entry)
  );
  console.log(`[QUEUE] Inbound queue at ${queue.dir} (${queue.depth()} waiting)`);

  const stopPoller = startOutboundPoller(
    config,
    runtimes.map((r) => ({ bot: r.bot, chat: r.chat })),
    threadStore,
    targetResolver
  );

  const httpApp = express();
  // Firm replies can be long; the default 100 kB is too small.
  httpApp.use(express.json({ limit: '2mb' }));

  httpApp.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'google-chat-gateway',
      protocol: 'AMP',
      bots: runtimes.map((r) => ({ id: r.bot.id, agent: r.bot.agent ?? null, subscribed: r.connected() })),
      amp: { agent: config.amp.agentAddress, maestro: config.amp.maestroUrl, tenant: config.amp.tenant },
      threads: threadStore.size(),
      firm: { enabled: Boolean(firm), bot: firm?.config.botId ?? null },
      queue: { depth: queue.depth() },
      timestamp: new Date().toISOString(),
    });
  });

  // The firm app authenticates with FIRM_GATEWAY_TOKEN, not ADMIN_TOKEN, so this sits before the /api guard.
  if (firm) {
    const firmBot = runtimes.find((r) => r.bot.id === firm.config.botId)!;
    httpApp.post('/api/firm/deliver', createFirmDeliverHandler({ firm, chat: firmBot.chat }));
    httpApp.post('/api/firm/space-post', createFirmSpacePostHandler({ firm, chat: firmBot.chat }));
  } else {
    for (const route of ['/api/firm/deliver', '/api/firm/space-post']) {
      httpApp.post(route, (_req, res) => {
        res.status(404).json({ error: 'not_found', detail: 'firm mode is off' });
      });
    }
  }

  httpApp.use('/api', authMiddleware(config.adminToken));

  httpApp.get('/api/config', (_req, res) => {
    res.json({
      port: config.port,
      bots: config.bots.map((b) => ({ id: b.id, projectId: b.projectId, subscriptionId: b.subscriptionId, agent: b.agent ?? null })),
      amp: { agentAddress: config.amp.agentAddress, defaultAgent: config.amp.defaultAgent, tenant: config.amp.tenant, maestroUrl: config.amp.maestroUrl },
      operatorUsers: securityConfig.operatorUsers.length,
      admins: config.admins.length,
      firm: config.firm
        ? { bot: config.firm.botId, inbound: new URL(config.firm.inboundUrl).origin, emailDomains: config.firm.emailDomains, appUrl: config.firm.appUrl }
        : null,
    });
  });
  httpApp.use('/api/activity', createActivityRouter());
  httpApp.use(
    '/api/stats',
    createStatsRouter(
      () => config,
      () => ({ firm: Boolean(firm), queueDepth: queue.depth(), ...metrics })
    )
  );

  const bindAddress = resolveBindAddress();
  const exposure = exposureWarning(bindAddress, config.adminToken);
  if (refusesToStart(bindAddress, config.adminToken)) {
    console.error(`\n!!! ${exposure}\nNot starting. Set ADMIN_TOKEN, or bind to 127.0.0.1, or set ALLOW_NO_ADMIN_TOKEN=true if the port is published to loopback only.\n`);
    process.exit(1);
  }
  if (exposure) console.warn(`\n!!! ${exposure}\n`);

  const server = httpApp.listen(config.port, bindAddress, () => {
    console.log(`[HTTP] Management API on ${formatHttpUrl(bindAddress, config.port)}`);
  });

  console.log('');
  console.log('Gateway ready! (AMP Protocol)');
  console.log('  - DM the app, or @mention it in a space');
  console.log('  - Shared apps: use @AIM:agent-name to pick the agent');
  console.log('  - Agents can start conversations via context.gchat.to');
  if (firm) console.log(`  - Firm mode: DMs to ${firm.config.botId} go to the firm app; replies via POST /api/firm/deliver`);
  console.log('========================================');

  let isShuttingDown = false;

  async function shutdown(signal: string): Promise<void> {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`\n[SHUTDOWN] Received ${signal}, shutting down...`);

    stopPoller();
    queue.stop();
    threadStore.stopCleanup();
    threadStore.save(threadStorePath);
    resolver.clearCaches();
    targetResolver.clearCaches();
    server.close();
    await Promise.all(runtimes.map((r) => r.stop()));
    console.log('[SHUTDOWN] Complete');
    process.exit(0);
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
