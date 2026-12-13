import http from 'node:http';
import { config } from './ai/config.js';
import { startConnectionMonitor, stopConnectionMonitor, chatWithOllama } from './ai/ollamaClient.js';
import { SqliteMemoryStore } from './memory/sqliteStore.js';
import { createPrismaClient } from './planning/prisma.js';
import { AgentRegistry } from './planning/agents/agentRegistry.js';
import { createBuiltinAgents } from './planning/agents/builtinAgents.js';
import { createPlanner } from './planning/planner.js';
import { QueueDispatcher } from './planning/queue/queueDispatcher.js';
import { PlanExecutor } from './planning/executor.js';
import { attachVoiceGateway } from './voice/voiceGateway.js';
import { ModuleManager } from './modules/manager.js';
import { ModuleForge } from './modules/forge.js';
import { bindModuleManager } from './modules/registry.js';
import { PlaywrightBrowserEngine } from './browser/playwrightEngine.js';
import { OpenClawAgentController } from './browser/openclawController.js';
import { BrowserManager } from './browser/browserManager.js';
import { createBrowserWsServer } from './browser/browserGateway.js';
import { OutreachQueueTopology } from './outreach/queues.js';
import { OutreachPolicyGate } from './outreach/policyGate.js';
import { GmailRestClient } from './outreach/gmailClient.js';
import { JobAgent } from './outreach/jobAgent.js';
import { EmailAgent } from './outreach/emailAgent.js';
import { SettingsVaultStore } from './system/settingsStore.js';
import { TaskScheduler } from './system/scheduler.js';
import { createApp } from './app.js';

const memoryStore = new SqliteMemoryStore({ dbPath: config.memoryDbPath });
await memoryStore.init();

const prisma = createPrismaClient();
const agentRegistry = new AgentRegistry();
for (const agent of createBuiltinAgents({ chatFn: chatWithOllama })) {
  agentRegistry.register(agent);
}

const queueDispatcher = new QueueDispatcher();
await queueDispatcher.init();

const planner = createPlanner({
  chatFn: chatWithOllama,
  agentRegistry,
  memoryStore
});

const executor = new PlanExecutor({
  prisma,
  agentRegistry,
  memoryStore,
  queueDispatcher
});

const moduleManager = new ModuleManager({
  prisma,
  modulesStoreDir: config.modulesStoreDir,
  modulesDataDir: config.modulesDataDir,
  memoryStore
});
await moduleManager.init();
bindModuleManager(moduleManager);

const moduleForge = new ModuleForge({
  prisma,
  moduleManager,
  chatFn: chatWithOllama
});

const browserWs = createBrowserWsServer();
const playwrightEngine = new PlaywrightBrowserEngine({
  profilesDir: config.browserProfilesDir,
  screenshotsDir: config.browserScreenshotsDir,
  downloadsDir: config.browserDownloadsDir
});
const openclawController = new OpenClawAgentController({ chatFn: chatWithOllama });
const browserManager = new BrowserManager({
  prisma,
  engine: playwrightEngine,
  controller: openclawController,
  profilesDir: config.browserProfilesDir,
  screenshotsDir: config.browserScreenshotsDir,
  downloadsDir: config.browserDownloadsDir,
  defaultAllowedDomains: config.browserAllowedDomains,
  onBroadcast: payload => browserWs.broadcast(payload)
});
await browserManager.init();

const outreachQueues = new OutreachQueueTopology();
const gmailClient = new GmailRestClient();
const settingsStore = new SettingsVaultStore({ gmailClient });
await settingsStore.init();
const outreachPolicyGate = new OutreachPolicyGate({ prisma, settingsStore });

const jobAgent = new JobAgent({
  prisma,
  memoryStore,
  policyGate: outreachPolicyGate,
  browserEngine: playwrightEngine,
  chatFn: chatWithOllama
});
const emailAgent = new EmailAgent({
  prisma,
  memoryStore,
  policyGate: outreachPolicyGate,
  gmailClient,
  queueTopology: outreachQueues,
  chatFn: chatWithOllama
});
outreachQueues.registerProcessor('outreach-submission', payload =>
  jobAgent.executeApprovedSubmission(payload.applicationId, { headless: payload.headless !== false })
);
outreachQueues.registerProcessor('outreach-sending', payload =>
  emailAgent.executeApprovedSend(payload.emailMessageId)
);
outreachQueues.registerProcessor('outreach-replies', () => emailAgent.pollReplies());
await outreachQueues.init();

const taskScheduler = new TaskScheduler({ prisma, planner, executor });

let voiceGateway = null;
const app = createApp({
  memoryStore,
  prisma,
  planner,
  executor,
  agentRegistry,
  queueDispatcher,
  moduleManager,
  moduleForge,
  browserManager,
  outreachDeps: {
    prisma,
    jobAgent,
    emailAgent,
    policyGate: outreachPolicyGate,
    queueTopology: outreachQueues,
    gmailClient
  },
  settingsStore,
  taskScheduler,
  onSessionUpdated: sessionId => voiceGateway?.notifySessionUpdated(sessionId)
});
moduleManager.recordActivity = app.locals.recordActivity;
browserManager.recordActivity = app.locals.recordActivity;
taskScheduler.recordActivity = app.locals.recordActivity;
taskScheduler.start();

const httpServer = http.createServer(app);
voiceGateway = attachVoiceGateway({
  httpServer: null,
  memoryStore,
  settingsStore,
  autonomousDeps: {
    prisma,
    planner,
    executor,
    agentRegistry,
    queueDispatcher,
    moduleManager,
    browserManager,
    outreachDeps: {
      prisma,
      jobAgent,
      emailAgent,
      policyGate: outreachPolicyGate,
      queueTopology: outreachQueues,
      gmailClient
    }
  },
  recordActivity: app.locals.recordActivity
});

httpServer.on('upgrade', (request, socket, head) => {
  const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
  if (pathname === '/ws/voice') {
    voiceGateway.wss.handleUpgrade(request, socket, head, ws => {
      voiceGateway.wss.emit('connection', ws, request);
    });
  } else if (pathname === '/ws/browser') {
    browserWs.wss.handleUpgrade(request, socket, head, ws => {
      browserWs.wss.emit('connection', ws, request);
    });
  } else {
    socket.destroy();
  }
});

httpServer.listen(config.port, '127.0.0.1', () => {
  startConnectionMonitor();
  const queueStatus = queueDispatcher.getStatus();
  console.log('');
  console.log('================================');
  console.log('       ULTRON ONLINE');
  console.log('================================');
  console.log(`Backend: http://127.0.0.1:${config.port}`);
  console.log(`Voice WS: ws://127.0.0.1:${config.port}/ws/voice`);
  console.log(`Browser WS: ws://127.0.0.1:${config.port}/ws/browser`);
  console.log(`Voice Service: ${config.voiceServiceUrl}`);
  console.log(`AI Model: ${config.ollamaModel}`);
  console.log(`Ollama: ${config.ollamaBaseUrl}`);
  console.log(`Memory DB: ${config.memoryDbPath}`);
  console.log(`Modules Dir: ${config.modulesStoreDir}`);
  console.log(`Task Queue: ${queueStatus.mode}`);
  console.log(`Outreach Queues: ${outreachQueues.getTopologyStatus().mode}`);
  console.log('================================');
});

async function shutdown() {
  stopConnectionMonitor();
  taskScheduler.stop();
  await outreachQueues.close();
  await playwrightEngine.closeAll();
  await browserWs.close();
  await voiceGateway?.close();
  await queueDispatcher.close();
  await prisma.$disconnect();
  await memoryStore.close();
}

httpServer.on('close', () => {
  void shutdown();
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2500).unref();
  });
}
