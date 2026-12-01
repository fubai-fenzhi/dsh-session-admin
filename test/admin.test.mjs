import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';

import { apply, normalizeTitle, titleDigest } from '../lib/index.js';

function makeCtx(options = {}) {
  const calls = { archive: [], unarchive: [], rename: [], team: [] };
  const sessions = new Map([
    ['s1', { id: 's1' }],
    ['s2', { id: 's2' }],
  ]);
  const services = {
    sessions: options.noSessions
      ? undefined
      : { get: (id) => sessions.get(id) },
    sessionTitle: options.noTitle
      ? undefined
      : {
        get: () => ({ title: 'old title' }),
        rename: (session, title) => {
          calls.rename.push({ id: session.id, title });
          if (!title) throw Object.assign(new Error('empty'), { name: 'SessionTitleInvalidError' });
          return { title, eventSeq: 7 };
        },
      },
    workspaceRegistry: options.noRegistry
      ? undefined
      : {
        archiveSession: async (id, opts) => { calls.archive.push({ id, opts }); },
        unarchiveSession: async (id) => { calls.unarchive.push({ id }); },
      },
    agentTeams: options.noTeams
      ? undefined
      : {
        setEnabled: async (agent, enabled) => {
          calls.team.push({ id: agent.id, enabled });
          if (options.descendant) throw new Error('called by a descendant of the root session');
        },
      },
  };
  const tools = new Map();
  const ctx = {
    calls,
    tools,
    get: (key) => services[key],
    agents: { currentInitiator: () => ({ id: 's1', name: '听澜' }) },
    toolsRegister: (definition) => tools.set(definition.name, definition),
  };
  services.agents = { currentInitiator: (...args) => ctx.agents.currentInitiator(...args) };
  return ctx;
}

function withTools(ctxForRegister) {
  const ctx = ctxForRegister;
  const base = {
    get: ctx.get,
    agents: ctx.agents,
    tools: { register: ctx.toolsRegister },
  };
  const config = {
    auditFile: join(tmpdir(), 'dsh-session-admin-test-audit.jsonl'),
    maxTitleBytes: 40,
    allowedActors: ['听澜'],
  };
  apply(base, config);
  return { ctx, rename: ctx.tools.get('session_rename'), archive: ctx.tools.get('session_archive'), config };
}

test('normalizeTitle trims and collapses whitespace', () => {
  assert.equal(normalizeTitle('  hello   world  ', 40), 'hello world');
});

test('normalizeTitle rejects empty and too long', () => {
  assert.throws(() => normalizeTitle('   ', 40), /title is empty/);
  assert.throws(() => normalizeTitle('x'.repeat(41), 40), /title too long/);
});

test('titleDigest keeps 40-byte prefix and sha256', () => {
  const digest = titleDigest('会话标题测试');
  assert.equal(typeof digest.sha256, 'string');
  assert.equal(digest.sha256.length, 64);
});

test('rename self succeeds', async () => {
  const { rename, ctx } = withTools(makeCtx());
  const result = await rename.execute({ sessionId: 'self', title: '新标题' });
  assert.equal(result.ok, true);
  assert.equal(result.title, '新标题');
  assert.equal(ctx.calls.rename[0].id, 's1');
});

test('rename empty title fails with E_TITLE_EMPTY', async () => {
  const { rename } = withTools(makeCtx());
  await assert.rejects(() => rename.execute({ sessionId: 's2', title: '  ' }), (error) => error.code === 'E_TITLE_EMPTY');
});

test('rename too long fails with E_TITLE_TOO_LONG', async () => {
  const { rename } = withTools(makeCtx());
  await assert.rejects(() => rename.execute({ sessionId: 's2', title: 'x'.repeat(50) }), (error) => error.code === 'E_TITLE_TOO_LONG');
});

test('rename non-live session fails with E_SESSION_NOT_FOUND', async () => {
  const { rename } = withTools(makeCtx());
  await assert.rejects(() => rename.execute({ sessionId: 'missing', title: 'x' }), (error) => error.code === 'E_SESSION_NOT_FOUND');
});

test('rename with missing service fails with E_SERVICE_UNAVAILABLE', async () => {
  const { rename } = withTools(makeCtx({ noTitle: true }));
  await assert.rejects(() => rename.execute({ sessionId: 's2', title: 'x' }), (error) => error.code === 'E_SERVICE_UNAVAILABLE');
});

test('archive is dry-run without confirm and does not call registry', async () => {
  const { archive, ctx } = withTools(makeCtx());
  const result = await archive.execute({ sessionId: 's2' });
  assert.equal(result.dryRun, true);
  assert.equal(result.changed, false);
  assert.equal(ctx.calls.archive.length, 0);
});

test('archive self is forbidden', async () => {
  const { archive } = withTools(makeCtx());
  await assert.rejects(() => archive.execute({ sessionId: 's1', confirm: true }), (error) => error.code === 'E_SELF_ARCHIVE_FORBIDDEN');
});

test('archive confirm with allowed actor calls registry', async () => {
  const { archive, ctx } = withTools(makeCtx());
  const result = await archive.execute({ sessionId: 's2', confirm: true });
  assert.equal(result.archived, true);
  assert.equal(ctx.calls.archive.length, 1);
  assert.equal(ctx.calls.archive[0].id, 's2');
});

test('archive is idempotent at wrapper level (second call still resolves)', async () => {
  const { archive, ctx } = withTools(makeCtx());
  await archive.execute({ sessionId: 's2', confirm: true });
  const second = await archive.execute({ sessionId: 's2', confirm: true });
  assert.equal(second.ok, true);
  assert.equal(ctx.calls.archive.length, 2);
});

test('archive denied when allowedActors is empty', async () => {
  const bare = makeCtx();
  const base = { get: bare.get, agents: bare.agents, tools: { register: bare.toolsRegister } };
  apply(base, { auditFile: join(tmpdir(), 'dsh-session-admin-test-audit.jsonl'), maxTitleBytes: 40, allowedActors: [] });
  const archive = bare.tools.get('session_archive');
  await assert.rejects(() => archive.execute({ sessionId: 's2', confirm: true }), (error) => error.code === 'E_FORBIDDEN');
  rmSync(join(tmpdir(), 'dsh-session-admin-test-audit.jsonl'), { force: true });
});

test('archive with missing registry fails with E_SERVICE_UNAVAILABLE', async () => {
  const { archive } = withTools(makeCtx({ noRegistry: true }));
  await assert.rejects(() => archive.execute({ sessionId: 's2', confirm: true }), (error) => error.code === 'E_SERVICE_UNAVAILABLE');
});

test('unarchive calls registry', async () => {
  const { archive, ctx } = withTools(makeCtx());
  const result = await archive.execute({ sessionId: 's2', archive: false, confirm: true });
  assert.equal(result.archived, false);
  assert.equal(ctx.calls.unarchive.length, 1);
});

test('session_team_enable enables the calling root', async () => {
  const ctx = makeCtx();
  const base = { get: ctx.get, agents: ctx.agents, tools: { register: ctx.toolsRegister } };
  apply(base, { auditFile: join(tmpdir(), 'dsh-session-admin-test-audit.jsonl'), maxTitleBytes: 40, allowedActors: [] });
  const team = ctx.tools.get('session_team_enable');
  const result = await team.execute({});
  assert.equal(result.ok, true);
  assert.equal(result.enabled, true);
  assert.deepEqual(ctx.calls.team[0], { id: 's1', enabled: true });
});

test('session_team_enable fails with E_SERVICE_UNAVAILABLE when service missing', async () => {
  const ctx = makeCtx({ noTeams: true });
  const base = { get: ctx.get, agents: ctx.agents, tools: { register: ctx.toolsRegister } };
  apply(base, { auditFile: join(tmpdir(), 'dsh-session-admin-test-audit.jsonl'), maxTitleBytes: 40, allowedActors: [] });
  const team = ctx.tools.get('session_team_enable');
  await assert.rejects(() => team.execute({}), (error) => error.code === 'E_SERVICE_UNAVAILABLE');
});

test('session_team_enable rejects descendant callers with E_NOT_ROOT', async () => {
  const ctx = makeCtx({ descendant: true });
  const base = { get: ctx.get, agents: ctx.agents, tools: { register: ctx.toolsRegister } };
  apply(base, { auditFile: join(tmpdir(), 'dsh-session-admin-test-audit.jsonl'), maxTitleBytes: 40, allowedActors: [] });
  const team = ctx.tools.get('session_team_enable');
  await assert.rejects(() => team.execute({ enable: false }), (error) => error.code === 'E_NOT_ROOT');
});

test('actor name falls back to the coordination roster by session id', async () => {
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'session-admin-roster-'));
  const rosterFile = join(dir, 'state.json');
  writeFileSync(rosterFile, JSON.stringify({ members: [{ name: '阿衡', sessionId: 's1' }] }), 'utf8');
  const ctx = makeCtx();
  ctx.agents.currentInitiator = () => ({ id: 's1' });
  const base = { get: ctx.get, agents: ctx.agents, tools: { register: ctx.toolsRegister } };
  apply(base, { auditFile: join(dir, 'audit.jsonl'), maxTitleBytes: 40, allowedActors: ['阿衡'], rosterFile });
  const archive = ctx.tools.get('session_archive');
  const result = await archive.execute({ sessionId: 's2', confirm: true });
  assert.equal(result.archived, true);
});

test('rename output only contains declared schema keys (no extra fields)', async () => {
  const { rename } = withTools(makeCtx());
  const result = await rename.execute({ sessionId: 'self', title: '新标题' });
  const allowed = new Set(['ok', 'sessionId', 'title', 'eventSeq', 'changed']);
  for (const key of Object.keys(result)) assert.ok(allowed.has(key), `undeclared key ${key}`);
});

test('actor works when agents is only reachable through ctx.get (inject contract)', async () => {
  const ctx = makeCtx();
  const base = { get: ctx.get, tools: { register: ctx.toolsRegister } };
  apply(base, { auditFile: join(tmpdir(), 'dsh-session-admin-test-audit.jsonl'), maxTitleBytes: 40, allowedActors: ['听澜'] });
  const archive = ctx.tools.get('session_archive');
  const result = await archive.execute({ sessionId: 's2', confirm: true });
  assert.equal(result.archived, true);
});

test('actor name falls back to the session id when roster is unreadable', async () => {
  const ctx = makeCtx();
  ctx.agents.currentInitiator = () => ({ id: 's1' });
  const base = { get: ctx.get, agents: ctx.agents, tools: { register: ctx.toolsRegister } };
  apply(base, { auditFile: join(tmpdir(), 'dsh-session-admin-test-audit.jsonl'), maxTitleBytes: 40, allowedActors: ['s1'], rosterFile: join(tmpdir(), 'missing-roster.json') });
  const archive = ctx.tools.get('session_archive');
  const result = await archive.execute({ sessionId: 's2', confirm: true });
  assert.equal(result.archived, true);
});
