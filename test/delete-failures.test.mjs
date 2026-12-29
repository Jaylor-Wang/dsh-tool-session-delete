import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl';
import { SessionDeleteService } from '../lib/index.js';

async function fixture(t, { materialized = true, live = true, filename = 'session.v4.jsonl.zstd' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-delete-failures-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sessionId = 'session-regression';
  const header = { id: sessionId, cwd: 'E:/test' };
  const log = path.join(root, sessionId, filename);
  if (materialized) {
    await fs.mkdir(path.dirname(log), { recursive: true });
    await fs.writeFile(log, 'preserve on refusal');
  }
  const calls = [];
  const session = { id: sessionId, header };
  const store = new Map(live ? [[sessionId, session]] : []);
  const agents = {
    store: new Map(live ? [[sessionId, { id: sessionId }]] : []),
    detachEntered(entry) {
      calls.push(store.has(sessionId) ? 'api-session/added' : 'agent/disposed');
      this.store.delete(entry.id);
    },
  };
  const registry = {
    archiveSession: async () => { calls.push('archive'); },
    unarchiveSession: async () => { calls.push('unarchive'); },
    unpinSession: async () => { calls.push('unpin'); },
    list: () => [],
  };
  const table = { delete: async () => { calls.push('cache'); return false; } };
  const persistence = Object.assign(Object.create(JsonlSessionPersistence.prototype), {
    stat: async () => await fs.stat(log).catch(() => undefined)
      ? { header, location: { kind: 'jsonl', path: log } } : undefined,
    list: async () => [],
    locate: () => { throw new Error('private locate must never be used'); },
  });
  const ctx = {
    sessions: {
      store,
      get: (id) => store.get(id),
      flush: async () => { calls.push('flush'); },
      detachEntered: (entry) => { calls.push('session/disposed'); store.delete(entry.id); },
    },
    sessionPersistence: persistence,
    parallel: async (event, payload) => {
      if (event !== 'workspace/session-stop' || payload?.sessionIds?.[0] !== sessionId) {
        throw new Error('invalid workspace/session-stop request');
      }
      calls.push('stop');
    },
    waterfall: async () => [],
    logger: { warn() {} },
    get: (name) => ({
      agents, workspaceRegistry: registry,
      storageDomain: { get: () => ({ table: () => table }) },
      dshHomePath: (...segments) => path.join(root, ...segments),
    })[name],
  };
  return { root, sessionId, header, log, calls, store, agents, registry, table, ctx, service: new SessionDeleteService(ctx) };
}

const request = (f) => ({ sessionId: f.sessionId });
const exists = (file) => fs.stat(file).then(() => true, () => false);

test('flush failure preserves the log, live entries and checkpoint', async (t) => {
  const f = await fixture(t);
  f.ctx.sessions.flush = async () => { throw new Error('disk full'); };
  await assert.rejects(f.service.deleteSession(request(f)), { code: 'delete/flush-failed' });
  assert.equal(await fs.readFile(f.log, 'utf8'), 'preserve on refusal');
  assert.equal(f.store.has(f.sessionId), true);
  assert.equal(f.agents.store.has(f.sessionId), true);
  assert.deepEqual(f.calls, ['archive']);
});

test('archive failure aborts before flush or deletion', async (t) => {
  const f = await fixture(t);
  f.registry.archiveSession = async () => { throw new Error('archive failed'); };
  await assert.rejects(f.service.deleteSession(request(f)), /archive failed/);
  assert.equal(await exists(f.log), true);
  assert.equal(f.calls.includes('flush'), false);
});

test('hosts without DSH 0.4.x archive admission are rejected before side effects', async (t) => {
  const f = await fixture(t);
  f.registry.archiveSession = undefined;
  await assert.rejects(f.service.deleteSession(request(f)), { code: 'delete/unsupported' });
  assert.deepEqual(f.calls, []);
  assert.equal(await exists(f.log), true);
});

test('incompatible backends and live teardown are refused before side effects', async (t) => {
  for (const kind of ['sqlite', 'missing-detach', 'invalid-location']) {
    await t.test(kind, async (t) => {
      const f = await fixture(t);
      if (kind === 'sqlite') f.ctx.sessionPersistence = { stat: async () => ({ header: f.header }) };
      if (kind === 'missing-detach') f.ctx.sessions.detachEntered = undefined;
      if (kind === 'invalid-location') f.ctx.sessionPersistence.stat = async () => ({
        header: f.header, location: { kind: 'jsonl', path: path.join(f.root, 'shared', 'session.v4.jsonl') },
      });
      await assert.rejects(f.service.deleteSession(request(f)), { code: 'delete/unsupported' });
      assert.deepEqual(f.calls, []);
      assert.equal(await exists(f.log), true);
    });
  }
});

test('detach failures and silent no-ops never report success and can be retried', async (t) => {
  for (const mode of ['throw', 'no-op']) {
    await t.test(mode, async (t) => {
      const f = await fixture(t);
      const detach = f.ctx.sessions.detachEntered;
      f.ctx.sessions.detachEntered = () => { if (mode === 'throw') throw new Error('detach failed'); };
      const result = await f.service.deleteSession(request(f));
      assert.equal(result.deleted, false);
      assert.equal(result.completed.runtime, false);
      assert.equal(result.removed.log, true);
      assert.equal(f.agents.store.has(f.sessionId), true);
      assert.equal(f.calls.includes('unarchive'), false);
      assert.equal(f.calls.includes('cache'), false);
      f.ctx.sessions.detachEntered = detach;
      const retry = await f.service.deleteSession(request(f));
      assert.equal(retry.deleted, true);
      assert.equal(retry.removed.log, true);
      assert.equal(f.calls.includes('api-session/added'), false);
      assert.ok(f.calls.indexOf('session/disposed') < f.calls.indexOf('agent/disposed'));
    });
  }
});

test('registry and cache failures stay retryable after disk and live removal', async (t) => {
  for (const stage of ['registry', 'projectionCache', 'unarchive']) {
    await t.test(stage, async (t) => {
      const f = await fixture(t);
      const owner = stage === 'projectionCache' ? f.table : f.registry;
      const method = stage === 'registry' ? 'unpinSession' : stage === 'unarchive' ? 'unarchiveSession' : 'delete';
      const original = owner[method];
      owner[method] = async () => { throw new Error(`${stage} failed`); };
      const result = await f.service.deleteSession(request(f));
      assert.equal(result.deleted, false);
      const failedStage = stage === 'unarchive' ? 'registry' : stage;
      assert.equal(result.completed[failedStage], false);
      assert.ok(result.failures.some((failure) => failure.stage === failedStage));
      assert.equal((await f.service.describe(request(f))).sessionId, f.sessionId);
      owner[method] = original;
      // Real WorkspaceRegistry refuses archiving unknown ids once both log and live are gone.
      f.registry.archiveSession = async () => { throw new Error('unknown session'); };
      assert.equal((await f.service.deleteSession(request(f))).deleted, true);
      assert.equal(f.service.pendingDeletes.size, 0);
    });
  }
});

test('historical snapshot location removes all generations and reports log removal', async (t) => {
  const f = await fixture(t, { live: false, filename: 'session.v1.jsonl' });
  await fs.writeFile(path.join(path.dirname(f.log), 'session.v2.jsonl'), 'another generation');
  const result = await f.service.deleteSession(request(f));
  assert.equal(result.deleted, true);
  assert.equal(result.removed.log, true);
  assert.equal(await exists(path.dirname(f.log)), false);
});

test('unmaterialized live session succeeds without removed artifacts', async (t) => {
  const f = await fixture(t, { materialized: false });
  const result = await f.service.deleteSession(request(f));
  assert.equal(result.deleted, true);
  assert.equal(result.removed.log, false);
  assert.equal(result.removed.projectionCache, false);
  assert.equal(f.store.size, 0);
});

test('post-flush snapshot selects the newly materialized artifact', async (t) => {
  const f = await fixture(t, { materialized: false });
  f.ctx.sessions.flush = async () => {
    await fs.mkdir(path.dirname(f.log), { recursive: true });
    await fs.writeFile(f.log, 'materialized by flush');
  };
  const result = await f.service.deleteSession(request(f));
  assert.equal(result.deleted, true);
  assert.equal(result.removed.log, true);
  assert.equal(await exists(f.log), false);
});

test('a concurrent delete is refused while the first request owns the session', async (t) => {
  const f = await fixture(t);
  let unblock;
  let entered;
  const archived = new Promise((resolve) => { entered = resolve; });
  f.registry.archiveSession = () => new Promise((resolve) => { unblock = resolve; entered(); });
  const first = f.service.deleteSession(request(f));
  await archived;
  await assert.rejects(f.service.deleteSession(request(f)), { code: 'delete/in-progress' });
  unblock();
  assert.equal((await first).deleted, true);
});
