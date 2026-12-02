import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const name = 'dsh-session-admin';
export const inject = ['tools', 'agents'];

export function normalizeConfig(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    auditFile: typeof source.auditFile === 'string' && source.auditFile.trim()
      ? source.auditFile.trim()
      : join(homedir(), '.dsh', 'session-admin-audit.jsonl'),
    maxTitleBytes: Number.isInteger(source.maxTitleBytes) && source.maxTitleBytes > 0 ? source.maxTitleBytes : 120,
    allowedActors: Array.isArray(source.allowedActors) ? source.allowedActors.map(String) : [],
    rosterFile: typeof source.rosterFile === 'string' ? source.rosterFile.trim() : '',
    workspaceStoreFile: typeof source.workspaceStoreFile === 'string' ? source.workspaceStoreFile.trim() : '',
  };
}

export function normalizeTitle(input, maxBytes) {
  const title = String(input ?? '').replace(/\s+/g, ' ').trim();
  if (!title) {
    const error = new Error('title is empty');
    error.code = 'E_TITLE_EMPTY';
    throw error;
  }
  if (Buffer.byteLength(title, 'utf8') > maxBytes) {
    const error = new Error('title too long');
    error.code = 'E_TITLE_TOO_LONG';
    throw error;
  }
  return title;
}

export function titleDigest(title) {
  const text = String(title ?? '');
  return {
    prefix: Buffer.from(text, 'utf8').subarray(0, 40).toString('utf8'),
    sha256: createHash('sha256').update(text).digest('hex'),
  };
}

const E = (code, message) => {
  const error = new Error(message ?? code);
  error.code = code;
  return error;
};

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig);

  function getService(key) {
    try {
      return typeof ctx.get === 'function' ? ctx.get(key) : undefined;
    } catch {
      return undefined;
    }
  }

  function resolveRosterFile() {
    if (cfg.rosterFile) return cfg.rosterFile;
    const candidates = [];
    try {
      const wd = ctx.get?.('workingDirectory');
      if (wd?.defaultDirectory) candidates.push(join(wd.defaultDirectory, 'coordination', 'state.json'));
    } catch {
      /* fall through */
    }
    if (process.env.TEAM_ROOM_DIR) candidates.push(join(process.env.TEAM_ROOM_DIR, 'state.json'));
    try {
      const cwd = process.cwd();
      candidates.push(join(cwd, 'coordination', 'state.json'));
    } catch {
      /* ignore */
    }
    for (const candidate of candidates) {
      try {
        if (readFileSync(candidate, 'utf8')) return candidate;
      } catch {
        /* try next */
      }
    }
    return candidates[0] ?? '';
  }

  let rosterCache = { at: 0, file: '', map: new Map() };
  function rosterName(sessionId) {
    const file = resolveRosterFile();
    if (!file || !sessionId) return undefined;
    const now = Date.now();
    if (now - rosterCache.at > 5000 || rosterCache.file !== file) {
      const map = new Map();
      try {
        const state = JSON.parse(readFileSync(file, 'utf8'));
        for (const member of Array.isArray(state.members) ? state.members : []) {
          if (member?.sessionId && member?.name) map.set(String(member.sessionId), String(member.name));
        }
      } catch {
        /* 名册读不到不影响主流程 */
      }
      rosterCache = { at: now, file, map };
    }
    return rosterCache.map.get(String(sessionId));
  }

  function callingAgent() {
    try {
      const agents = getService('agents');
      if (!agents || typeof agents.currentInitiator !== 'function') return undefined;
      return agents.currentInitiator();
    } catch {
      return undefined;
    }
  }

  function actor() {
    try {
      const agent = callingAgent();
      const id = String(agent?.id ?? '');
      const rawName = String(agent?.name ?? '').trim();
      if (rawName && rawName !== 'unknown') return { id, name: rawName };
      const mapped = rosterName(id);
      if (mapped) return { id, name: mapped };
      return { id, name: id || 'unknown' };
    } catch {
      return { id: '', name: 'unknown' };
    }
  }

  function audit(event) {
    const current = actor();
    const record = { at: new Date().toISOString(), actor: current.name, actorId: current.id, ...event };
    try {
      mkdirSync(dirname(cfg.auditFile), { recursive: true });
      appendFileSync(cfg.auditFile, JSON.stringify(record) + '\n');
    } catch {
      /* 审计写不进去不能阻断操作，但结果里标记 */
    }
    return record;
  }

  function resolveSession(sessionId) {
    const sessions = getService('sessions');
    if (!sessions) throw E('E_SERVICE_UNAVAILABLE', 'sessions service unavailable');
    const id = sessionId === 'self' ? actor().id : String(sessionId ?? '');
    if (!id) throw E('E_SESSION_NOT_FOUND', 'sessionId is required');
    let session;
    try {
      session = sessions.get(id);
    } catch {
      session = undefined;
    }
    if (!session) throw E('E_SESSION_NOT_FOUND', 'session not found or not live: ' + id);
    return session;
  }

  function assertArchiveActor() {
    const current = actor();
    const allowed = cfg.allowedActors;
    if (!allowed.length) throw E('E_FORBIDDEN', 'archive requires allowedActors configuration');
    if (!allowed.includes(current.name) && !allowed.includes(current.id)) {
      throw E('E_FORBIDDEN', 'actor not allowed to archive: ' + current.name);
    }
  }

  const objectSchema = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
  const textOutput = (schema) => ({ schema, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] });

  ctx.tools.register({
    name: 'session_rename',
    description: 'Rename one DSH session through the host session-title service. Use self or a session id; the title is durable and pinned (automatic title generation stops for that session).',
    parameters: objectSchema({
      sessionId: { type: 'string', description: 'Session id, or "self" for the calling agent session.' },
      title: { type: 'string', description: 'New title.' },
    }, ['sessionId', 'title']),
    output: textOutput(objectSchema({
      ok: { type: 'boolean' },
      sessionId: { type: 'string' },
      title: { type: 'string' },
      eventSeq: { type: 'number' },
      changed: { type: 'boolean' },
    }, ['ok'])),
    async execute(args = {}) {
      const titleService = getService('sessionTitle');
      if (!titleService || typeof titleService.rename !== 'function') throw E('E_SERVICE_UNAVAILABLE', 'sessionTitle service unavailable');
      const title = normalizeTitle(args.title, cfg.maxTitleBytes);
      const session = resolveSession(args.sessionId);
      const before = typeof titleService.get === 'function' ? titleService.get(session) : undefined;
      try {
        const snapshot = titleService.rename(session, title);
        const record = audit({ action: 'rename', sessionId: String(session.id ?? args.sessionId), before: before ? titleDigest(before.title) : null, after: titleDigest(title), result: 'ok' });
        void record;
        return { ok: true, sessionId: String(session.id ?? args.sessionId), title: snapshot?.title ?? title, eventSeq: Number(snapshot?.eventSeq ?? 0), changed: before?.title !== title };
      } catch (error) {
        if (error?.name === 'SessionTitleInvalidError' || /empty/i.test(String(error?.message))) throw E('E_TITLE_EMPTY', String(error?.message ?? error));
        audit({ action: 'rename', sessionId: String(session.id ?? args.sessionId), after: titleDigest(title), result: 'error', error: String(error?.message ?? error) });
        throw E('E_RENAME_FAILED', String(error?.message ?? error));
      }
    },
    presentCall: (args) => ({ card: 'generic', title: '会话改名', kind: 'other', rawInput: args }),
  });

  ctx.tools.register({
    name: 'session_archive',
    description: 'Archive or unarchive one DSH session through the host workspace registry. Dry-run by default; pass confirm:true to really archive. Archiving is refused for the calling session and may reclaim worktrees created by that session.',
    parameters: objectSchema({
      sessionId: { type: 'string', description: 'Session id to archive.' },
      archive: { type: 'boolean', description: 'true to archive (default), false to unarchive.' },
      confirm: { type: 'boolean', description: 'Must be true to perform the change; omit for dry-run.' },
      stopActivity: { type: 'boolean', description: 'Archive even if the session is running (stops its work).' },
    }, ['sessionId']),
    output: textOutput(objectSchema({
      ok: { type: 'boolean' },
      sessionId: { type: 'string' },
      archived: { type: 'boolean' },
      dryRun: { type: 'boolean' },
      changed: { type: 'boolean' },
    }, ['ok'])),
    async execute(args = {}) {
      const registry = getService('workspaceRegistry');
      if (!registry) throw E('E_SERVICE_UNAVAILABLE', 'workspaceRegistry service unavailable');
      const sessionId = String(args.sessionId ?? '');
      if (!sessionId) throw E('E_SESSION_NOT_FOUND', 'sessionId is required');
      if (sessionId === actor().id) throw E('E_SELF_ARCHIVE_FORBIDDEN', 'refusing to archive the calling session');
      const wantArchive = args.archive !== false;
      const confirm = args.confirm === true;

      if (!wantArchive) {
        if (confirm && typeof registry.unarchiveSession === 'function') {
          await registry.unarchiveSession(sessionId);
          audit({ action: 'unarchive', sessionId, result: 'ok' });
          return { ok: true, sessionId, archived: false, dryRun: false, changed: true };
        }
        return { ok: true, sessionId, archived: false, dryRun: true, changed: false };
      }

      assertArchiveActor();
      if (!confirm) {
        return { ok: true, sessionId, archived: false, dryRun: true, changed: false };
      }
      await registry.archiveSession(sessionId, args.stopActivity === true ? { stopActivity: true } : {});
      audit({ action: 'archive', sessionId, stopActivity: args.stopActivity === true, result: 'ok' });
      return { ok: true, sessionId, archived: true, dryRun: false, changed: true };
    },
    presentCall: (args) => ({ card: 'generic', title: '会话归档', kind: 'other', rawInput: args }),
  });

  function resolveWorkspaceStoreFile() {
    if (cfg.workspaceStoreFile) return cfg.workspaceStoreFile;
    try {
      return join(homedir(), '.dsh', 'storages', 'workspace.json');
    } catch {
      return '';
    }
  }

  function freshRosterBinding() {
    const file = resolveRosterFile();
    if (!file) return null;
    try {
      const state = JSON.parse(readFileSync(file, 'utf8'));
      const bound = new Set();
      for (const member of Array.isArray(state.members) ? state.members : []) {
        if (member?.sessionId) bound.add(String(member.sessionId));
      }
      if (bound.size === 0) return null;
      return bound;
    } catch {
      return null;
    }
  }

  function readArchivedSet() {
    const file = resolveWorkspaceStoreFile();
    if (!file) return new Set();
    try {
      const store = JSON.parse(readFileSync(file, 'utf8'));
      const ids = Array.isArray(store?.global?.archivedSessionIds)
        ? store.global.archivedSessionIds
        : Array.isArray(store?.archivedSessionIds) ? store.archivedSessionIds : [];
      return new Set(ids.map(String));
    } catch {
      return new Set();
    }
  }

  async function lastActivityOf(query, sessionId) {
    try {
      const events = await query.listEvents(sessionId);
      let last = 0;
      for (const event of events) if (Number(event.time) > last) last = Number(event.time);
      return last > 0 ? last : undefined;
    } catch {
      return undefined;
    }
  }

  ctx.tools.register({
    name: 'session_sweep',
    description: 'Archive idle orphan sessions that are not bound in the live coordination roster. Dry-run by default; reads the roster fresh at call time and refuses to archive the calling session, roster members, or sessions without a known last activity.',
    parameters: objectSchema({
      dryRun: { type: 'boolean', description: 'true (default) only lists candidates; false archives up to 20.' },
      minIdleMinutes: { type: 'integer', description: 'Idle threshold in minutes; values below 10 are treated as 10.' },
    }, []),
    output: textOutput(objectSchema({
      ok: { type: 'boolean' },
      scanned: { type: 'integer' },
      dryRun: { type: 'boolean' },
      rosterBound: { type: 'integer' },
      candidates: { type: 'array', items: objectSchema({ sessionId: { type: 'string' }, title: { type: 'string' }, reason: { type: 'string' } }, ['sessionId']) },
      archived: { type: 'array', items: { type: 'string' } },
      skipped: { type: 'array', items: objectSchema({ sessionId: { type: 'string' }, why: { type: 'string' } }, ['sessionId', 'why']) },
    }, ['ok'])),
    async execute(args = {}) {
      const query = getService('sessionQuery');
      const registry = getService('workspaceRegistry');
      if (!query || typeof query.listSessions !== 'function') throw E('E_SERVICE_UNAVAILABLE', 'sessionQuery service unavailable');
      const dryRun = args.dryRun !== false;
      const minIdleMinutes = Math.max(10, Number.isInteger(args.minIdleMinutes) ? args.minIdleMinutes : 10);
      const selfId = String(callingAgent()?.id ?? '');
      const bound = freshRosterBinding();
      if (!bound) throw E('E_ROSTER_UNAVAILABLE', 'roster unreadable or empty; refusing to sweep');
      const archivedSet = readArchivedSet();
      const records = await query.listSessions();
      const now = Date.now();
      const candidates = [];
      const skipped = [];
      for (const record of records) {
        const sessionId = String(record?.header?.id ?? '');
        if (!sessionId) continue;
        if (archivedSet.has(sessionId)) { skipped.push({ sessionId, why: 'already-archived' }); continue; }
        if (bound.has(sessionId)) { skipped.push({ sessionId, why: 'roster-bound' }); continue; }
        if (selfId && sessionId === selfId) { skipped.push({ sessionId, why: 'self' }); continue; }
        const last = await lastActivityOf(query, sessionId);
        if (!last) { skipped.push({ sessionId, why: 'no-activity-time' }); continue; }
        if (now - last < minIdleMinutes * 60000) { skipped.push({ sessionId, why: 'not-idle' }); continue; }
        let title;
        try {
          const t = await query.readTitle(sessionId);
          title = t?.title;
        } catch {
          title = undefined;
        }
        candidates.push({ sessionId, title, reason: `idle ${Math.round((now - last) / 60000)}m` });
      }
      if (dryRun) {
        return { ok: true, scanned: records.length, dryRun: true, rosterBound: bound.size, candidates, archived: [], skipped };
      }
      assertArchiveActor();
      if (!registry || typeof registry.archiveSession !== 'function') throw E('E_SERVICE_UNAVAILABLE', 'workspaceRegistry service unavailable');
      const archived = [];
      for (const candidate of candidates.slice(0, 20)) {
        const liveBound = freshRosterBinding();
        if (!liveBound) throw E('E_ROSTER_UNAVAILABLE', 'roster became unreadable during sweep; aborting');
        if (liveBound.has(candidate.sessionId) || candidate.sessionId === String(callingAgent()?.id ?? '')) {
          skipped.push({ sessionId: candidate.sessionId, why: 'recheck-rejected' });
          continue;
        }
        try {
          await registry.archiveSession(candidate.sessionId, {});
          archived.push(candidate.sessionId);
          audit({ action: 'sweep_archive', sessionId: candidate.sessionId, before: candidate.title ? titleDigest(candidate.title) : null, result: 'ok' });
        } catch (error) {
          skipped.push({ sessionId: candidate.sessionId, why: 'archive-failed: ' + String(error?.message ?? error) });
        }
      }
      for (const candidate of candidates.slice(20)) skipped.push({ sessionId: candidate.sessionId, why: 'over-limit-20' });
      return { ok: true, scanned: records.length, dryRun: false, rosterBound: bound.size, candidates, archived, skipped };
    },
    presentCall: (args) => ({ card: 'generic', title: '清理僵尸会话', kind: 'other', rawInput: args }),
  });

  ctx.tools.register({
    name: 'session_team_enable',
    description: 'Enable or disable DSH Agent Teams for the calling root session. Only the current live root may call this; descendants inherit the selection. Persists team/mode in the root session log.',
    parameters: objectSchema({
      enable: { type: 'boolean', description: 'true to enable (default), false to disable.' },
    }, []),
    output: textOutput(objectSchema({
      ok: { type: 'boolean' },
      sessionId: { type: 'string' },
      enabled: { type: 'boolean' },
    }, ['ok'])),
    async execute(args = {}) {
      const teams = getService('agentTeams');
      if (!teams || typeof teams.setEnabled !== 'function') throw E('E_SERVICE_UNAVAILABLE', 'agentTeams service unavailable');
      let agent;
      try {
        agent = callingAgent();
      } catch {
        agent = undefined;
      }
      if (!agent) throw E('E_NOT_ROOT', 'no calling agent');
      const enabled = args.enable !== false;
      try {
        await teams.setEnabled(agent, enabled);
      } catch (error) {
        const message = String(error?.message ?? error);
        if (/descendant|not .*root|root/i.test(message)) throw E('E_NOT_ROOT', message);
        throw E('E_TEAM_ENABLE_FAILED', message);
      }
      audit({ action: enabled ? 'team_enable' : 'team_disable', sessionId: String(agent.id ?? ''), result: 'ok' });
      return { ok: true, sessionId: String(agent.id ?? ''), enabled };
    },
    presentCall: (args) => ({ card: 'generic', title: args.enable === false ? '关闭 Agent Teams' : '开启 Agent Teams', kind: 'other', rawInput: args }),
  });

  function readPinned() {
    const file = resolveWorkspaceStoreFile();
    if (!file) return [];
    try {
      const store = JSON.parse(readFileSync(file, 'utf8'));
      const ids = Array.isArray(store?.global?.pinnedSessionIds)
        ? store.global.pinnedSessionIds
        : Array.isArray(store?.pinnedSessionIds) ? store.pinnedSessionIds : [];
      return ids.map(String);
    } catch {
      return [];
    }
  }

  ctx.tools.register({
    name: 'session_pin',
    description: 'Pin or unpin sessions in the workspace sidebar through the host workspace controller. No args pins the calling session; syncRoster pins every roster-bound session and unpins stale ones. Dry-run lists the plan without writing.',
    parameters: objectSchema({
      sessionId: { type: 'string', description: 'Session to pin/unpin; omit to use the calling session.' },
      unpin: { type: 'boolean', description: 'true removes the pin instead of adding one.' },
      syncRoster: { type: 'boolean', description: 'true pins each roster member current session and unpins sessions no longer bound.' },
      dryRun: { type: 'boolean', description: 'true only lists the planned pins/unpins.' },
    }, []),
    output: textOutput(objectSchema({
      ok: { type: 'boolean' },
      dryRun: { type: 'boolean' },
      pins: { type: 'array', items: { type: 'string' } },
      unpins: { type: 'array', items: { type: 'string' } },
      pinned: { type: 'array', items: { type: 'string' } },
    }, ['ok'])),
    async execute(args = {}) {
      const controller = getService('workspaceController');
      if (!controller || typeof controller.pinSession !== 'function') throw E('E_SERVICE_UNAVAILABLE', 'workspaceController service unavailable');
      const dryRun = args.dryRun === true;
      const current = String(callingAgent()?.id ?? '');
      const pinned = readPinned();
      const pins = [];
      const unpins = [];
      if (args.syncRoster === true) {
        const bound = freshRosterBinding();
        if (!bound) throw E('E_ROSTER_UNAVAILABLE', 'roster unreadable or empty; refusing to sync pins');
        for (const id of bound) pins.push(id);
        for (const id of pinned) if (!bound.has(id)) unpins.push(id);
      } else {
        const target = String(args.sessionId ?? current);
        if (!target) throw E('E_SESSION_NOT_FOUND', 'no sessionId and no calling session');
        if (args.unpin === true) unpins.push(target);
        else pins.push(target);
      }
      const unique = (list) => [...new Set(list)];
      const plannedPins = unique(pins);
      const plannedUnpins = unique(unpins);
      if (dryRun) {
        return { ok: true, dryRun: true, pins: plannedPins, unpins: plannedUnpins, pinned };
      }
      for (const id of plannedPins) await controller.pinSession({ sessionId: id });
      for (const id of plannedUnpins) await controller.unpinSession({ sessionId: id });
      const applied = { pins: plannedPins, unpins: plannedUnpins };
      if (applied.pins.length) audit({ action: 'pin', sessionId: applied.pins.join(','), result: 'ok' });
      if (applied.unpins.length) audit({ action: 'unpin', sessionId: applied.unpins.join(','), result: 'ok' });
      return { ok: true, dryRun: false, pins: plannedPins, unpins: plannedUnpins, pinned: readPinned() };
    },
    presentCall: (args) => ({ card: 'generic', title: args.unpin === true ? '取消会话置顶' : '置顶会话', kind: 'other', rawInput: args }),
  });
}
