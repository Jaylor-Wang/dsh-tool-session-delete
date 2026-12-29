/**
 * Permanent session deletion, host half.
 *
 * Registers one Typert Remote service, `sessionDelete`, with two methods:
 * `describe` reports what a delete would destroy, and `deleteSession` performs
 * it. The browser reaches both over the ordinary `/api` RPC channel, so no
 * route, registry entry or permission is needed: the Gateway auto-claims every
 * endpoint a live `TypertRemoteService` declares on its prototype, and the
 * desktop browser peer is the owner principal.
 */
import { readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { Remote, RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { JsonlSessionPersistence } from "@deepseek-ai/dsh-session-persistence-jsonl";

/**
 * Session ids are the transport-safe segment characters DSH itself mints:
 * `session-<uuid>` for a top-level session, a bare uuid for a delegated child.
 * The leading-alphanumeric rule is what keeps `.` and `..` out.
 */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_$.-]{0,127}$/u;

/** The storage domain the projection cache checkpoints live in. */
const PROJECTION_CACHE_DOMAIN = "session_projcache";

/**
 * Declare one direct Remote method without decorator syntax: this runtime has
 * V8 decorators switched off, so `@Remote(…)` is a hard SyntaxError here.
 * `Remote(exportName)` returns the same decorator function the shipped
 * packages' compiler emits, and the only thing it needs from a decorator
 * context is `addInitializer`. The initializer derives the prototype from its
 * receiver, so it has to run against an instance.
 *
 * @param {object} Proto - Class carrying the method.
 * @param {string} method - Method name, which is also the wire export name.
 * @returns {void}
 */
function declareRemote(Proto, method) {
	const initializers = [];
	Remote(method)(void 0, {
		name: method,
		"static": false,
		private: false,
		addInitializer(initializer) {
			initializers.push(initializer);
		}
	});
	if (initializers.length !== 1) {
		throw new Error(`session-delete: cannot declare Remote method '${method}'`);
	}
	initializers[0].call(Object.create(Proto.prototype));
}

/**
 * Narrow one wire request to a well-formed session id.
 *
 * @param {unknown} request - Decoded wire argument.
 * @returns {string} the session id.
 */
function sessionIdOf(request) {
	const sessionId = request?.sessionId;
	if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) {
		throw new RemoteError("delete/invalid-request", "a session id must be transport-safe: letters, digits, `_`, `$`, `.` and `-`, starting with a letter or digit", {
			sessionId: typeof sessionId === "string" ? sessionId : null
		});
	}
	return sessionId;
}

/**
 * Test one path without following into a directory listing.
 *
 * @param {string} path - Absolute path to probe.
 * @returns {Promise<boolean>} whether the path exists.
 */
async function pathExists(path) {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if (error?.code === "ENOENT") return false;
		throw error;
	}
}

/** Delay after session-stop and flush before removing files, allowing writes to settle. */
const STOP_SETTLE_MS = 500;

/** Buffer delay allowing background projection writes on session/disposed to settle before purge. */
const CACHE_SETTLE_MS = 50;

/** Retry attempts and gap when removing logs on Windows (handles transient EBUSY / EPERM). */
const RM_RETRY_COUNT = 6;
const RM_RETRY_GAP_MS = 150;

/** Check if an error is a filesystem lock / busy error common on Windows. */
function isBusyError(error) {
	const code = error?.code;
	return code === "EBUSY" || code === "EPERM" || code === "EACCES" || code === "ENOTEMPTY";
}

/** Remove target recursively with retries for Windows filesystem locks. */
async function rmWithRetry(target) {
	let lastError;
	for (let attempt = 0; attempt < RM_RETRY_COUNT; attempt += 1) {
		try {
			await rm(target, { recursive: true, force: true });
			return;
		} catch (error) {
			if (!isBusyError(error)) throw error;
			lastError = error;
			await new Promise((resolve) => setTimeout(resolve, RM_RETRY_GAP_MS));
		}
	}
	throw lastError;
}

/** Verify file is gone, retrying briefly for Windows deferred file deletion semantics. */
async function verifyDeleted(path) {
	for (let attempt = 0; attempt < RM_RETRY_COUNT; attempt += 1) {
		if (!(await pathExists(path))) return true;
		await new Promise((resolve) => setTimeout(resolve, RM_RETRY_GAP_MS));
	}
	return !(await pathExists(path));
}

/**
 * Project one activity entry into the lossless JSON the browser renders.
 *
 * @param {{kind: string, items?: readonly unknown[]}} entry - Registry activity.
 * @returns {{kind: string, items: {id: string, label: string | null}[]}} the wire shape.
 */
function activityEntry(entry) {
	return {
		kind: String(entry?.kind ?? "other"),
		items: (entry?.items ?? []).map((item) => ({
			id: String(item?.id ?? ""),
			label: typeof item?.label === "string" ? item.label : null
		}))
	};
}

/**
 * Resolve the disk directory where session projection cache JSON documents live.
 *
 * Precedence:
 * 1. ctx.get("dshHomePath") if provided by the harness
 * 2. $DSH_HOME override
 * 3. ~/.dsh fallback
 *
 * @param {object} ctx - Host context.
 * @returns {string} absolute path to storages/session_projcache/sessions.
 */
function resolveProjectionCacheDir(ctx) {
	try {
		const dshHomePath = ctx.get?.("dshHomePath") ?? ctx.dshHomePath;
		if (typeof dshHomePath === "function") {
			return dshHomePath("storages", PROJECTION_CACHE_DOMAIN, "sessions");
		}
	} catch {
		// fall through
	}
	const dshHome = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0
		? resolve(process.env.DSH_HOME)
		: join(homedir(), ".dsh");
	return join(dshHome, "storages", PROJECTION_CACHE_DOMAIN, "sessions");
}

class SessionDeleteService extends TypertRemoteService {
	// Keep incomplete destructive attempts retryable even after the log and live entry are gone.
	pendingDeletes = new Map();
	deleting = new Set();
	/** Nothing below may run before the store, the live registry and the storage facility exist. */
	static inject = ["sessionPersistence", "sessions", "storageDomain"];

	/**
	 * @param {object} ctx - Host context carrying the injected services.
	 */
	constructor(ctx) {
		super(ctx, "sessionDelete");
	}

	/**
	 * Read what deleting one session would destroy: where it lives, how large
	 * its log is, whether the Host still holds it live, and which activity the
	 * registry reports (running turns, subagents, jobs and reminders).
	 *
	 * @param {{sessionId: string}} request - Session to inspect.
	 * @returns {Promise<object>} the facts the confirmation dialog renders.
	 */
	async describe(request) {
		const sessionId = sessionIdOf(request);
		const stored = await this.ctx.sessionPersistence.stat(sessionId);
		const live = this.ctx.sessions.get(sessionId);
		const pending = this.pendingDeletes.get(sessionId);
		if (stored === undefined && live === undefined && pending === undefined) {
			throw new RemoteError("session/not-found", `no session '${sessionId}'`, { sessionId });
		}
		this.assertSupported(sessionId, stored);
		const activity = await this.ctx.waterfall("workspace/session-activity", { sessionId }, () => Promise.resolve([]));
		return {
			sessionId,
			live: live !== undefined,
			cwd: stored?.header?.cwd ?? live?.header?.cwd ?? pending?.header?.cwd ?? null,
			sizeBytes: typeof stored?.sizeBytes === "number" ? stored.sizeBytes : null,
			activity: [...activity].map(activityEntry)
		};
	}

	/**
	 * Permanently remove one session: stop its work, drop its reminders and
	 * background jobs, flush whatever the Host still holds live, unlink the
	 * session directory and its projection checkpoint, then release the id from
	 * the live and durable registries so it stops being listed.
	 *
	 * The delete is irreversible — there is no undo and no trash — so every
	 * refusal is explicit and the postcondition is verified against the disk
	 * rather than assumed from a successful `rm`.
	 *
	 * @param {{sessionId: string}} request - Session to delete.
	 * @returns {Promise<object>} which artifacts were actually removed.
	 */
	async deleteSession(request) {
		const sessionId = sessionIdOf(request);
		if (this.deleting.has(sessionId)) {
			throw new RemoteError("delete/in-progress", `deletion of '${sessionId}' is already in progress`, { sessionId });
		}
		this.deleting.add(sessionId);
		try {
			return await this.performDelete(sessionId);
		} finally {
			this.deleting.delete(sessionId);
		}
	}

	async performDelete(sessionId) {
		let live = this.ctx.sessions.get(sessionId);
		let stored = await this.ctx.sessionPersistence.stat(sessionId);
		let pending = this.pendingDeletes.get(sessionId);
		if (live === undefined && stored === undefined && pending === undefined) {
			throw new RemoteError("session/not-found", `no session '${sessionId}'`, { sessionId });
		}
		// Capability checks happen before archiving or stopping any work.
		this.assertSupported(sessionId, stored);
		this.assertDetachable(this.ctx.sessions, sessionId);
		this.assertDetachable(this.ctx.get("agents"), sessionId);

		// Archive first. The durable archive set is what the providers'
		// `agent/pre-step` gate reads, so any wake induced by stopping work is
		// already blocked and cannot recreate the log we are about to unlink.
		// DSH 0.4.x performs the correctly shaped workspace/session-stop dispatch
		// inside archiveSession; do not dispatch it a second time. The entry is
		// dropped again in `release`, after the live registries no longer hold it.
		// A failed gate must not permit destructive work.
		const registry = this.ctx.get("workspaceRegistry");
		if (live !== undefined || stored !== undefined) {
			if (typeof registry?.archiveSession !== "function") {
				throw new RemoteError("delete/unsupported", "permanent deletion requires the DSH 0.4.x workspace archive admission API", { sessionId });
			}
			await registry.archiveSession(sessionId, { stopActivity: true });
		}

		live = this.ctx.sessions.get(sessionId);
		if (live !== undefined) {
			try {
				await this.ctx.sessions.flush(live);
			} catch (error) {
				throw new RemoteError("delete/flush-failed", `could not flush '${sessionId}'; no artifacts were deleted: ${String(error)}`, { sessionId, stage: "flush" });
			}
		}

		// Settle delay: give in-flight cancellation and flush disk writes a moment to settle.
		await new Promise((resolve) => setTimeout(resolve, STOP_SETTLE_MS));

		// Flush may materialize a previously pending session or select a new generation.
		stored = await this.ctx.sessionPersistence.stat(sessionId);
		this.assertSupported(sessionId, stored);
		pending ??= {
			header: stored?.header ?? live?.header,
			location: stored?.location,
			removed: { log: false, projectionCache: false, orphanedProjectionCaches: [] }
		};
		if (stored?.location !== undefined) pending.location = stored.location;
		this.pendingDeletes.set(sessionId, pending);
		const completed = { log: false, runtime: false, registry: false, projectionCache: false };
		const failures = [];
		try {
			pending.removed.log = (await this.removeLog(sessionId, pending.location)) || pending.removed.log;
			completed.log = true;
		} catch (error) {
			failures.push({ stage: "log", message: String(error) });
			return { sessionId, deleted: false, completed, removed: pending.removed, failures };
		}

		// Teardown live session and agent state FIRST.
		// Detaching the live session triggers `session/disposed`, which causes
		// `@deepseek-ai/dsh-session-projection-cache` to enqueue an async checkpoint
		// write (`flushSoft(session, "detach")`). Executing release first ensures that
		// this live-to-cold write-back is enqueued and handled before we permanently
		// purge the projection checkpoint from storageDomain and unlink the cache file.
		const released = await this.release(sessionId, { retainArchive: true });
		completed.runtime = released.runtime;
		completed.registry = released.registry;
		failures.push(...released.failures);
		// A still-live session can keep rewriting its checkpoint. Leave it for retry.
		if (completed.runtime) {
			try {
				pending.removed.projectionCache = (await this.removeProjectionCache(sessionId)) || pending.removed.projectionCache;
				completed.projectionCache = true;
			} catch (error) {
				failures.push({ stage: "projectionCache", message: String(error) });
			}
		}
		try {
			if (await this.ctx.sessionPersistence.stat(sessionId) !== undefined) {
				completed.log = false;
				failures.push({ stage: "log", message: "session is still visible in persistence" });
			}
		} catch (error) {
			completed.log = false;
			failures.push({ stage: "log", message: String(error) });
		}
		if (Object.values(completed).every(Boolean)) {
			try {
				await registry?.unarchiveSession(sessionId);
			} catch (error) {
				completed.registry = false;
				failures.push({ stage: "registry", message: String(error) });
			}
		}
		const deleted = Object.values(completed).every(Boolean);
		if (deleted) {
			pending.removed.orphanedProjectionCaches = await this.cleanOrphanedProjectionCaches();
			this.pendingDeletes.delete(sessionId);
		}
		return { sessionId, deleted, completed, removed: pending.removed, failures };
	}

	/** Only the JSONL backend owns a removable per-session directory. */
	assertSupported(sessionId, stored) {
		if (!(this.ctx.sessionPersistence instanceof JsonlSessionPersistence)) {
			throw new RemoteError("delete/unsupported", "permanent deletion requires the JSONL session backend; SQLite is not supported", { sessionId });
		}
		if (stored?.header?.id !== undefined && stored.header.id !== sessionId) {
			throw new RemoteError("delete/unsupported", "stored session identity does not match the request", { sessionId });
		}
		if (stored?.location !== undefined) this.logDirectory(sessionId, stored.location);
	}

	/** Validate the absolute, session-owned JSONL directory before recursive removal. */
	logDirectory(sessionId, location) {
		const encodedId = sessionId.replace(/\$/gu, "~0024");
		if (location?.kind !== "jsonl" || typeof location.path !== "string" || !isAbsolute(location.path)
			|| basename(dirname(location.path)) !== encodedId
			|| !/^session\.v\d+\.jsonl(?:\.zstd|\.zst)?$/u.test(basename(location.path))) {
			throw new RemoteError("delete/unsupported", "the store did not provide a supported per-session JSONL artifact location", { sessionId });
		}
		return dirname(location.path);
	}

	/**
	 * Take one deleted session out of every registry that would otherwise keep
	 * listing it.
	 *
	 * The Host's session corpus is persistence ∪ live (`SessionCorpus.
	 * listSessions`), so a session the Host still holds live keeps coming back
	 * after its log is gone: the browser drops the row, the next
	 * `sessions.refresh()` folds the live summary back in, and the row returns
	 * — which is why deleting a few in a row only made the earlier ones
	 * reappear. Detaching through the same teardown the owning fiber uses
	 * removes the entry and emits `session/disposed`, which the Session
	 * Controller relays as `api-session/removed` to every connected browser.
	 *
	 * This reaches for the registries' own teardown on purpose: a live session
	 * belongs to the fiber that created it and the runtime publishes no
	 * close/delete entry point. Failures are returned as incomplete stages;
	 * they must never be reported as a complete delete.
	 *
	 * @param {string} sessionId - Session that was just deleted.
	 * @param {{retainArchive?: boolean}} options - Keep the gate until all delete stages finish.
	 * @returns {Promise<object>} verified lifecycle stages and their failures.
	 */
	async release(sessionId, { retainArchive = false } = {}) {
		const failures = [];
		try {
			// Session first: agent/disposed must not see a registered Session to re-add.
			await this.detachLive(this.ctx.sessions, sessionId);
			await this.detachLive(this.ctx.get("agents"), sessionId);
		} catch (error) {
			failures.push({ stage: "runtime", message: String(error) });
			return { runtime: false, registry: false, failures };
		}

		// Durable registry state: a deleted id left in the archive set is a
		// dangling entry that keeps the id archived forever, and it is what
		// made deleted sessions show up under Archived again after a reload.
		const registry = this.ctx.get("workspaceRegistry");
		try {
			await registry?.unpinSession(sessionId);
		} catch (error) {
			failures.push({ stage: "registry", message: String(error) });
		}

		// Workspace accounting keeps a slot per session; drop the deleted one so
		// the workspace never accumulates ids whose logs are gone.
		try {
			for (const workspace of registry?.list?.() ?? []) {
				if (!workspace.sessionIds.includes(sessionId)) continue;
				try {
					await workspace.detachSession(sessionId);
				} catch (error) {
					failures.push({ stage: "registry", message: String(error) });
				}
			}
		} catch (error) {
			failures.push({ stage: "registry", message: String(error) });
		}
		// Keep the archive gate closed when registry cleanup needs a retry.
		if (failures.length === 0 && !retainArchive) {
			try {
				await registry?.unarchiveSession(sessionId);
			} catch (error) {
				failures.push({ stage: "registry", message: String(error) });
			}
		}
		return { runtime: true, registry: failures.length === 0, failures };
	}

	/** Isolate the host's internal teardown shape and refuse incompatible live stores. */
	assertDetachable(service, sessionId) {
		if (service === undefined) return;
		const entry = service.store?.get?.(sessionId);
		if ((entry !== undefined && typeof service.detachEntered !== "function")
			|| (service.get?.(sessionId) !== undefined && entry === undefined)) {
			throw new RemoteError("delete/unsupported", `live registry for '${sessionId}' has no usable detach entry point`, { sessionId });
		}
	}

	/**
	 * Remove one live entry from a registry that stores it by session id.
	 *
	 * Both the Agent registry and the Session store expose the same shape: an
	 * id-keyed `store` of entries plus `detachEntered(entry)`, the single
	 * teardown that unregisters the entry and emits its paired disposal event.
	 *
	 * @param {object | undefined} service - Registry carrying `store` and `detachEntered`.
	 * @param {string} sessionId - identity to detach.
	 * @returns {Promise<void>}
	 */
	async detachLive(service, sessionId) {
		this.assertDetachable(service, sessionId);
		if (service === void 0) return;
		const entry = service.store?.get?.(sessionId);
		if (entry === void 0) return;
		await service.detachEntered(entry);
		if (service.store.has(sessionId) || service.get?.(sessionId) !== undefined) {
			throw new Error(`live registry still holds '${sessionId}' after detach`);
		}
	}

	/**
	 * Unlink one session's whole directory and verify the artifact is gone.
	 *
	 * The actual selected generation comes from the public stat snapshot,
	 * including historical formats. Never derive a current-generation path.
	 *
	 * @param {string} sessionId - Session identity.
	 * @param {object | undefined} location - Public persistence snapshot location.
	 * @returns {Promise<boolean>} whether a materialized log was removed.
	 */
	async removeLog(sessionId, location) {
		if (location === undefined) return false;
		const directory = this.logDirectory(sessionId, location);
		const existed = await pathExists(directory);
		await rmWithRetry(directory);
		if (!(await verifyDeleted(directory))) {
			throw new RemoteError("delete/failed", `the session directory is still on disk after deletion: ${directory}`, { sessionId });
		}
		return existed;
	}

	/**
	 * Drop the projection checkpoint through the open storage domain, and
	 * defensively unlink the document from disk to ensure no orphaned checkpoint
	 * file remains even if the domain memory table was out of sync.
	 *
	 * @param {string} sessionId - Session whose checkpoint goes.
	 * @returns {Promise<boolean>} whether a checkpoint was removed.
	 */
	async removeProjectionCache(sessionId) {
		// Settle delay: allow any in-flight write/flush dispatched by `session/disposed`
		// during release to land in storageDomain and on disk before purging.
		await new Promise((resolve) => setTimeout(resolve, CACHE_SETTLE_MS));

		let removedDomain = false;
		const domain = this.ctx.get("storageDomain")?.get(PROJECTION_CACHE_DOMAIN);
		if (domain !== undefined) {
			removedDomain = (await domain.table("sessions").delete(sessionId)) === true;
		}

		let removedDisk = false;
		const cacheDir = resolveProjectionCacheDir(this.ctx);
		const targetFile = join(cacheDir, `${sessionId}.json`);
		if (await pathExists(targetFile)) {
			await rmWithRetry(targetFile);
			removedDisk = true;
		}
		if (!(await verifyDeleted(targetFile))) {
			throw new Error(`projection cache for '${sessionId}' is still on disk`);
		}

		return removedDomain || removedDisk;
	}

	/**
	 * Scan the projection cache directory and clean up orphaned checkpoint files
	 * whose underlying session is neither live nor present in session persistence.
	 *
	 * @returns {Promise<string[]>} list of cleaned up orphan session IDs.
	 */
	async cleanOrphanedProjectionCaches() {
		const cleaned = [];
		try {
			const cacheDir = resolveProjectionCacheDir(this.ctx);
			if (!(await pathExists(cacheDir))) return cleaned;

			const entries = await readdir(cacheDir, { withFileTypes: true });
			const cacheSessionFiles = entries
				.filter((e) => e.isFile() && e.name.endsWith(".json"))
				.map((e) => e.name);

			if (cacheSessionFiles.length === 0) return cleaned;

			const knownIds = new Set();
			if (this.ctx.sessions?.store) {
				for (const id of this.ctx.sessions.store.keys()) knownIds.add(id);
			}
			try {
				const list = await this.ctx.sessionPersistence?.list?.();
				if (!Array.isArray(list)) return cleaned;
				for (const item of list) {
					const id = item?.header?.id ?? item?.id;
					if (id) knownIds.add(id);
				}
			} catch {
				// Persistence list unavailable or rejected: skip orphan sweep safely
				return cleaned;
			}

			const domain = this.ctx.get("storageDomain")?.get(PROJECTION_CACHE_DOMAIN);
			for (const file of cacheSessionFiles) {
				const candidateId = file.slice(0, -5);
				if (!SESSION_ID.test(candidateId)) continue;
				if (!knownIds.has(candidateId)) {
					try {
						await domain?.table("sessions")?.delete(candidateId).catch(() => {});
						await rm(join(cacheDir, file), { force: true });
						cleaned.push(candidateId);
					} catch (err) {
						this.ctx.logger.warn(`session-delete: failed to clean orphan projection cache '${file}': ${String(err)}`);
					}
				}
			}
		} catch (error) {
			this.ctx.logger.warn(`session-delete: cleaning orphaned projection caches failed: ${String(error)}`);
		}
		return cleaned;
	}
}

declareRemote(SessionDeleteService, "describe");
declareRemote(SessionDeleteService, "deleteSession");

export { SessionDeleteService, SessionDeleteService as default };
