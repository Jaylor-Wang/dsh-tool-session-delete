import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl';

// Import our SessionDeleteService via relative path
const mod = await import('../lib/index.js');
const { SessionDeleteService } = mod;

test('SessionDeleteService describe and full delete lifecycle', async (t) => {
  const sessionId = 'session-01234567-89ab-cdef-0123-456789abcdef';
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-test-session-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));
  const sessionDir = path.join(tempDir, sessionId);
  await fs.mkdir(sessionDir, { recursive: true });
  const logFile = path.join(sessionDir, 'session.v4.jsonl.zstd');
  await fs.writeFile(logFile, 'mock-log-bytes-content-12345');

  const projCacheDir = path.join(tempDir, 'storages', 'session_projcache', 'sessions');
  await fs.mkdir(projCacheDir, { recursive: true });
  const targetCacheFile = path.join(projCacheDir, `${sessionId}.json`);
  await fs.writeFile(targetCacheFile, '{"version":7,"record":{}}');

  const orphanSessionId = 'session-99999999-aaaa-bbbb-cccc-999999999999';
  const orphanCacheFile = path.join(projCacheDir, `${orphanSessionId}.json`);
  await fs.writeFile(orphanCacheFile, '{"version":7,"record":{}}');

  const calls = {
    parallel: [],
    flushed: [],
    archived: [],
    unarchived: [],
    unpinned: [],
    workspaceDetached: [],
    projCacheDeleted: [],
    agentDetached: [],
    sessionDetached: []
  };

  const mockLiveSession = {
    header: { id: sessionId, cwd: 'E:/Github/workspace' },
    id: sessionId
  };

  const mockAgent = {
    id: sessionId
  };

  const agentStore = new Map([[sessionId, mockAgent]]);
  const sessionStore = new Map([[sessionId, mockLiveSession]]);
  const mockContext = {
    logger: {
      warn: () => {}
    },
    parallel: async (event, payload) => {
      calls.parallel.push({ event, payload });
    },
    waterfall: async (event, payload, fallback) => {
      return [{ kind: 'schedule', items: [{ id: 'rem-1', label: 'Reminder 1' }] }];
    },
    get: (serviceName) => {
      if (serviceName === 'dshHomePath') {
        return (...segments) => path.join(tempDir, ...segments);
      }
      if (serviceName === 'workspaceRegistry') {
        return {
          archiveSession: async (id, opts) => { calls.archived.push({ id, opts }); },
          unarchiveSession: async (id) => { calls.unarchived.push(id); },
          unpinSession: async (id) => { calls.unpinned.push(id); },
          list: () => [
            { id: 'ws-main', sessionIds: [sessionId, 'other-session'], detachSession: async (id) => { calls.workspaceDetached.push({ ws: 'ws-main', id }); } }
          ]
        };
      }
      if (serviceName === 'storageDomain') {
        return {
          get: (domainName) => {
            if (domainName === 'session_projcache') {
              return {
                table: (tableName) => ({
                  delete: async (id) => {
                    calls.projCacheDeleted.push({ domain: domainName, table: tableName, id });
                    return true;
                  }
                })
              };
            }
            return undefined;
          }
        };
      }
      if (serviceName === 'agents') {
        return {
          store: agentStore,
          detachEntered: (entry) => { calls.agentDetached.push(entry); agentStore.delete(entry.id); }
        };
      }
      return undefined;
    },
    sessions: {
      get: (id) => sessionStore.get(id),
      flush: async (session) => { calls.flushed.push(session.id); },
      store: sessionStore,
      detachEntered: (entry) => { calls.sessionDetached.push(entry); sessionStore.delete(entry.id); }
    },
    sessionPersistence: Object.assign(Object.create(JsonlSessionPersistence.prototype), {
      stat: async (id) => (await fs.stat(logFile).catch(() => undefined)) ? ({
        header: { id: sessionId, cwd: 'E:/Github/workspace' },
        sizeBytes: 10240,
        location: { kind: 'jsonl', path: logFile }
      }) : undefined,
      list: async () => [
        { header: { id: sessionId, cwd: 'E:/Github/workspace' } }
      ],
    })
  };

  const service = new SessionDeleteService(mockContext);

  await t.test('describe reports correct facts, size, and activity', async () => {
    const desc = await service.describe({ sessionId });
    assert.equal(desc.sessionId, sessionId);
    assert.equal(desc.live, true);
    assert.equal(desc.cwd, 'E:/Github/workspace');
    assert.equal(desc.sizeBytes, 10240);
    assert.equal(desc.activity.length, 1);
    assert.equal(desc.activity[0].kind, 'schedule');
  });

  await t.test('deleteSession executes complete defensive sequence and cleans up disk', async () => {
    const res = await service.deleteSession({ sessionId });
    assert.equal(res.sessionId, sessionId);
    assert.equal(res.deleted, true);

    // 1. Quiesce
    assert.equal(calls.archived.length, 1);
    // DSH 0.4.x archive admission dispatches the stop event itself; the
    // delete service must not send a duplicate request.
    assert.deepEqual(calls.parallel, []);
    assert.deepEqual(calls.flushed, [sessionId]);

    // 2. Disk log unlinked
    const logStillExists = await fs.stat(logFile).then(() => true, () => false);
    assert.equal(logStillExists, false, 'session log file must be removed from disk');
    const dirStillExists = await fs.stat(sessionDir).then(() => true, () => false);
    assert.equal(dirStillExists, false, 'session directory must be removed from disk');

    // 3. Projection cache cleared from domain table and disk
    assert.deepEqual(calls.projCacheDeleted, [
      { domain: 'session_projcache', table: 'sessions', id: sessionId },
      { domain: 'session_projcache', table: 'sessions', id: orphanSessionId }
    ]);
    const targetCacheStillExists = await fs.stat(targetCacheFile).then(() => true, () => false);
    assert.equal(targetCacheStillExists, false, 'target session projection cache must be removed from disk');
    const orphanCacheStillExists = await fs.stat(orphanCacheFile).then(() => true, () => false);
    assert.equal(orphanCacheStillExists, false, 'orphaned projection cache file must be pruned from disk');
    assert.deepEqual(res.removed.orphanedProjectionCaches, [orphanSessionId]);

    // 4. Teardown and unpinning
    assert.deepEqual(calls.unarchived, [sessionId]);
    assert.deepEqual(calls.unpinned, [sessionId], 'unpinSession must be called');
    assert.deepEqual(calls.workspaceDetached, [{ ws: 'ws-main', id: sessionId }]);
    assert.equal(calls.agentDetached.length, 1);
    assert.equal(calls.sessionDetached.length, 1);
  });

  await t.test('release teardown before cache removal prevents resurrected projection cache', async () => {
    const liveSessionId = 'session-resurrected-1111-2222-333344445555';
    const liveLogFile = path.join(tempDir, liveSessionId, 'session.v4.jsonl.zstd');
    await fs.mkdir(path.dirname(liveLogFile), { recursive: true });
    await fs.writeFile(liveLogFile, 'live-data');

    const liveCacheFile = path.join(projCacheDir, `${liveSessionId}.json`);
    const liveStore = new Map([[liveSessionId, { header: { id: liveSessionId }, id: liveSessionId }]]);
    let checkpointWrite;

    const contextWithFlushOnDispose = {
      ...mockContext,
      get: (serviceName) => {
        if (serviceName === 'storageDomain') {
          return {
            get: (domainName) => ({
              table: () => ({
                delete: async () => true
              })
            })
          };
        }
        return mockContext.get(serviceName);
      },
      sessions: {
        get: (id) => liveStore.get(id),
        flush: async () => {},
        store: liveStore,
        detachEntered: (entry) => {
          // Simulate dsh-session-projection-cache flushSoft on session/disposed:
          // Re-creating the cache document during detach
          liveStore.delete(entry.id);
          checkpointWrite = fs.writeFile(liveCacheFile, '{"version":7,"record":{"resurrected":true}}');
        }
      },
      sessionPersistence: Object.assign(Object.create(JsonlSessionPersistence.prototype), {
        stat: async () => (await fs.stat(liveLogFile).catch(() => undefined))
          ? { header: { id: liveSessionId }, sizeBytes: 100, location: { kind: 'jsonl', path: liveLogFile } } : undefined,
        list: async () => [],
      })
    };

    const flushService = new SessionDeleteService(contextWithFlushOnDispose);
    const result = await flushService.deleteSession({ sessionId: liveSessionId });
    await checkpointWrite;

    assert.equal(result.deleted, true);
    // Cache must be cleanly unlinked even if detachEntered wrote it back
    const fileExists = await fs.stat(liveCacheFile).then(() => true, () => false);
    assert.equal(fileExists, false, 'resurrected cache file from session/disposed must be purged');
  });

  await t.test('unpinSession failures report incomplete registry cleanup', async () => {
    const brokenContext = {
      ...mockContext,
      get: (serviceName) => {
        if (serviceName === 'workspaceRegistry') {
          return {
            unarchiveSession: async () => {},
            unpinSession: async () => { throw new Error('Simulated registry lock'); },
            list: () => []
          };
        }
        return mockContext.get(serviceName);
      }
    };
    const robustService = new SessionDeleteService(brokenContext);
    const result = await robustService.release(sessionId);
    assert.equal(result.runtime, true);
    assert.equal(result.registry, false);
    assert.deepEqual(result.failures, [{ stage: 'registry', message: 'Error: Simulated registry lock' }]);
  });

});
