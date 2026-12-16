import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl';
import { SessionDeleteService } from '../lib/index.js';

// Opt in to installed-host contracts without making host packages test dependencies.
if (process.env.DSH_TEST_HOST_ROOT) {
  const hostImport = (name) => import(pathToFileURL(path.join(
    process.env.DSH_TEST_HOST_ROOT, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js',
  )).href);
  const [{ Context }, { SessionStore }, { AgentRegistry }] = await Promise.all([
    hostImport('cordis'), hostImport('dsh-session-store'), hostImport('dsh-agent'),
  ]);

  test('installed JSONL backend publishes removable public snapshot locations', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-host-contract-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const persistence = new JsonlSessionPersistence(new Context(), { root, compression: 'none' });
    const sessionId = 'session-host-$-contract';
    const handle = await persistence.create({ id: sessionId, version: 4, createdAt: Date.now(), cwd: 'E:/test', isSeeded: false, delegationDepth: 0 });
    assert.equal((await persistence.stat(sessionId)).location, undefined);
    await handle.flush();
    const stored = await persistence.stat(sessionId);
    assert.equal(stored.location.kind, 'jsonl');
    // Close the owned handle before unlinking real Windows artifacts.
    await handle.close();
    const service = new SessionDeleteService({
      sessionPersistence: persistence,
      sessions: { get: () => undefined },
      get: () => undefined,
      parallel: async () => {},
      logger: { warn() {} },
    });
    service.removeProjectionCache = async () => false;
    service.cleanOrphanedProjectionCaches = async () => [];
    const result = await service.deleteSession({ sessionId });
    assert.equal(result.deleted, true);
    assert.equal(result.removed.log, true);
    assert.equal(await persistence.stat(sessionId), undefined);
    assert.deepEqual(await persistence.list(), []);
  });

  test('installed SessionStore and AgentRegistry teardown emits removed without a re-add', async () => {
    const sessionId = 'session-host-event-order';
    const session = { id: sessionId };
    const agent = { id: sessionId, session };
    const events = [];
    const warnings = [];
    // Use real host teardown methods with a narrow event dispatcher. The availability
    // predicate below is the controller's publishAgentAvailability contract.
    const ctx = {
      logger: { warn: (message) => warnings.push(message) },
      events: { dispatch: (_kind, args) => {
        if (args[1] === 'session/disposed') return [() => events.push('api-session/removed')];
        if (args[1] === 'agent/disposed') return [() => {
          if (sessions.get(agent.id) === agent.session) events.push('api-session/added');
          events.push('agent/disposed');
        }];
        return [];
      } },
    };
    const sessions = Object.create(SessionStore.prototype);
    Object.defineProperty(sessions, 'ctx', { value: ctx });
    sessions.store = new Map([[sessionId, { id: sessionId, session, carrier: {}, announcement: 'complete' }]]);
    const agents = Object.create(AgentRegistry.prototype);
    Object.defineProperty(agents, 'ctx', { value: ctx });
    agents.store = new Map([[sessionId, { id: sessionId, agent, carrier: {}, announced: true }]]);
    const service = new SessionDeleteService({ sessions, get: (name) => name === 'agents' ? agents : undefined });
    const result = await service.release(sessionId);
    assert.equal(result.runtime, true);
    assert.equal(result.registry, true);
    assert.deepEqual(events, ['api-session/removed', 'agent/disposed']);
    assert.deepEqual(warnings, []);
    assert.equal(sessions.get(sessionId), undefined);
    assert.equal(agents.get(sessionId), undefined);
  });
}
