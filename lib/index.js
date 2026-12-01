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
}
