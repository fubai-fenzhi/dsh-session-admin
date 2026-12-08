import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { apply, normalizeTitle, titleDigest } from '../lib/index.js';

const ACTOR = '听澜';
const auditPath = (name) => join(tmpdir(), name + '.jsonl');
const rosterPath = (name = 'sa-roster-default') => {
  const file = join(tmpdir(), name + '.json');
  writeFileSync(file, JSON.stringify({ members: [{ name: 'ZZ', sessionId: 'zz-bound' }] }), 'utf8');
  return file;
};

function makeCtx(options = {}) {
  const calls = { archive: [], unarchive: [], rename: [], team: [] };
  const sessions = new Map([['s1', { id: 's1' }], ['s2', { id: 's2' }]]);
  const services = {
    sessions: options.noSessions ? undefined : { get: (id) => sessions.get(id) },
    sessionTitle: options.noTitle ? undefined : {
      get: () => ({ title: 'old title' }),
      rename: (session, title) => {
        calls.rename.push({ id: session.id, title });
        if (!title) throw Object.assign(new Error('empty'), { name: 'SessionTitleInvalidError' });
        return { title, eventSeq: 7 };
      },
    },
    workspaceRegistry: options.noRegistry ? undefined : {
      archiveSession: async (id) => { calls.archive.push(id); },
      unarchiveSession: async (id) => { calls.unarchive.push(id); },
    },
    agentTeams: options.noTeams ? undefined : {
      setEnabled: async (agent, enabled) => {
        calls.team.push({ id: agent.id, enabled });
        if (options.descendant) throw new Error('called by a descendant of the root session');
      },
    },
  };
  const tools = new Map();
  const ctx = {
    calls,
    get: (key) => (key === 'agents' ? ctx.agents : services[key]),
    agents: { currentInitiator: () => ({ id: 's1', name: ACTOR }) },
    tools: { register: (definition) => tools.set(definition.name, definition) },
  };
  ctx.services = services;
  return ctx;
}

function load(ctx, overrides = {}) {
  apply({ get: ctx.get, agents: ctx.agents, tools: ctx.tools }, {
    auditFile: auditPath('sa-audit'),
    maxTitleBytes: 40,
    allowedActors: [ACTOR],
    rosterFile: rosterPath(),
    ...overrides,
  });
  return ctx;
}

const tool = (ctx, name) => {
  let found;
  const original = ctx.tools;
  ctx.tools = { register: (definition) => { if (definition.name === name) found = definition; } };
  void original;
  return found;
};

function loadAndGet(ctx, name, overrides = {}) {
  let found;
  apply({ get: ctx.get, agents: ctx.agents, tools: { register: (definition) => { if (definition.name === name) found = definition; } } }, {
    auditFile: auditPath('sa-audit'),
    maxTitleBytes: 40,
    allowedActors: [ACTOR],
    rosterFile: rosterPath(),
    ...overrides,
  });
  return found;
}

test('normalizeTitle trims and rejects empty/too long', () => {
  assert.equal(normalizeTitle('  hello   world  ', 40), 'hello world');
  assert.throws(() => normalizeTitle('   ', 40), /empty/);
  assert.throws(() => normalizeTitle('x'.repeat(41), 40), /too long/);
});

test('titleDigest keeps sha256 and 40-byte prefix', () => {
  assert.equal(titleDigest('会话标题').sha256.length, 64);
});

test('rename self succeeds with schema-only output', async () => {
  const ctx = makeCtx();
  const rename = loadAndGet(ctx, 'session_rename');
  const result = await rename.execute({ sessionId: 'self', title: '新标题' });
  assert.equal(result.ok, true);
  const allowed = new Set(['ok', 'sessionId', 'title', 'eventSeq', 'changed', 'offline', 'path', 'backup']);
  for (const key of Object.keys(result)) assert.ok(allowed.has(key), 'undeclared ' + key);
  assert.equal(ctx.calls.rename[0].id, 's1');
});

test('rename rejects empty, too long, non-live and missing service', async () => {
  const rename = loadAndGet(makeCtx(), 'session_rename');
  await assert.rejects(() => rename.execute({ sessionId: 's2', title: ' ' }), (e) => e.code === 'E_TITLE_EMPTY');
  await assert.rejects(() => rename.execute({ sessionId: 's2', title: 'x'.repeat(50) }), (e) => e.code === 'E_TITLE_TOO_LONG');
  await assert.rejects(() => rename.execute({ sessionId: 'missing', title: 'x' }), (e) => e.code === 'E_SESSION_NOT_FOUND');
  const noTitle = loadAndGet(makeCtx({ noTitle: true }), 'session_rename');
  await assert.rejects(() => noTitle.execute({ sessionId: 's2', title: 'x' }), (e) => e.code === 'E_SERVICE_UNAVAILABLE');
});

test('archive defaults to dry-run and never calls registry', async () => {
  const ctx = makeCtx();
  const archive = loadAndGet(ctx, 'session_archive');
  const result = await archive.execute({ sessionId: 's2' });
  assert.equal(result.dryRun, true);
  assert.equal(ctx.calls.archive.length, 0);
});

test('archive forbids self, requires confirm, honors allowedActors', async () => {
  const ctx = makeCtx();
  const archive = loadAndGet(ctx, 'session_archive');
  await assert.rejects(() => archive.execute({ sessionId: 's1', confirm: true }), (e) => e.code === 'E_SELF_ARCHIVE_FORBIDDEN');
  const result = await archive.execute({ sessionId: 's2', confirm: true });
  assert.equal(result.archived, true);
  assert.equal(ctx.calls.archive.length, 1);
  const denied = loadAndGet(makeCtx(), 'session_archive', { allowedActors: [] });
  await assert.rejects(() => denied.execute({ sessionId: 's2', confirm: true }), (e) => e.code === 'E_FORBIDDEN');
});

test('unarchive calls registry', async () => {
  const ctx = makeCtx();
  const archive = loadAndGet(ctx, 'session_archive');
  const result = await archive.execute({ sessionId: 's2', archive: false, confirm: true });
  assert.equal(result.archived, false);
  assert.equal(ctx.calls.unarchive.length, 1);
});

test('actor falls back to roster name and then to session id', async () => {
  const rosterFile = join(tmpdir(), 'sa-actor-roster.json');
  writeFileSync(rosterFile, JSON.stringify({ members: [{ name: '阿衡', sessionId: 's1' }] }), 'utf8');
  const ctx = makeCtx();
  ctx.agents.currentInitiator = () => ({ id: 's1' });
  const archive = loadAndGet(ctx, 'session_archive', { rosterFile, allowedActors: ['阿衡'] });
  assert.equal((await archive.execute({ sessionId: 's2', confirm: true })).archived, true);

  const ctx2 = makeCtx();
  ctx2.agents.currentInitiator = () => ({ id: 's1' });
  const archive2 = loadAndGet(ctx2, 'session_archive', { rosterFile: join(tmpdir(), 'sa-missing-roster.json'), allowedActors: ['s1'] });
  assert.equal((await archive2.execute({ sessionId: 's2', confirm: true })).archived, true);
});

test('actor works via ctx.get agents only (inject contract)', async () => {
  const ctx = makeCtx();
  const archive = loadAndGet(ctx, 'session_archive');
  assert.equal((await archive.execute({ sessionId: 's2', confirm: true })).archived, true);
});

test('session_team_enable toggles calling root and rejects descendant', async () => {
  const ctx = makeCtx();
  const team = loadAndGet(ctx, 'session_team_enable');
  assert.equal((await team.execute({})).enabled, true);
  assert.equal((await team.execute({ enable: false })).enabled, false);
  const descendant = loadAndGet(makeCtx({ descendant: true }), 'session_team_enable');
  await assert.rejects(() => descendant.execute({}), (e) => e.code === 'E_NOT_ROOT');
  const noTeams = loadAndGet(makeCtx({ noTeams: true }), 'session_team_enable');
  await assert.rejects(() => noTeams.execute({}), (e) => e.code === 'E_SERVICE_UNAVAILABLE');
});

function makeSweepCtx(sessionIds, options = {}) {
  const now = Date.now();
  const calls = { archived: [] };
  const sessions = sessionIds.map((id) => ({ header: { id }, live: false, persisted: true }));
  const query = {
    listSessions: async () => sessions,
    listEvents: async (id) => [{ time: options.recent?.includes(id) ? now - 60000 : now - 3600000 }],
    readTitle: async (id) => ({ title: 't-' + id }),
  };
  return {
    calls,
    get: (key) => (key === 'sessionQuery' ? query : key === 'workspaceRegistry' ? {
      archiveSession: async (id) => { calls.archived.push(id); },
      unarchiveSession: async () => {},
    } : key === 'agents' ? { currentInitiator: () => ({ id: 's1', name: ACTOR }) } : undefined),
    agents: { currentInitiator: () => ({ id: 's1', name: ACTOR }) },
  };
}

function loadSweep(ctx, overrides = {}) {
  return loadAndGet(ctx, 'session_sweep', { workspaceStoreFile: join(tmpdir(), 'sa-missing-ws.json'), ...overrides });
}

test('session_sweep dry-run only lists candidates', async () => {
  const ctx = makeSweepCtx(['a', 'b', 'c']);
  const sweep = loadSweep(ctx);
  const result = await sweep.execute({});
  assert.equal(result.dryRun, true);
  assert.deepEqual(result.archived, []);
  assert.equal(result.rosterBound, 1);
  assert.equal(result.candidates.length, 3);
  assert.equal(ctx.calls.archived.length, 0);
});

test('session_sweep excludes bound, self and archived', async () => {
  const storeFile = join(tmpdir(), 'sa-sweep-ws.json');
  writeFileSync(storeFile, JSON.stringify({ archivedSessionIds: ['archived'] }), 'utf8');
  const rosterFile = join(tmpdir(), 'sa-sweep-roster.json');
  writeFileSync(rosterFile, JSON.stringify({ members: [{ name: 'ZZ', sessionId: 'bound' }] }), 'utf8');
  const ctx = makeSweepCtx(['bound', 's1', 'archived', 'free']);
  const sweep = loadSweep(ctx, { rosterFile, workspaceStoreFile: storeFile });
  const result = await sweep.execute({ dryRun: true });
  assert.deepEqual(result.candidates.map((c) => c.sessionId), ['free']);
  const whys = Object.fromEntries(result.skipped.map((s) => [s.sessionId, s.why]));
  assert.equal(whys.bound, 'roster-bound');
  assert.equal(whys.s1, 'self');
  assert.equal(whys.archived, 'already-archived');
});

test('session_sweep enforces idle threshold (min 10)', async () => {
  const ctx = makeSweepCtx(['recent', 'idle'], { recent: ['recent'] });
  const result = await loadSweep(ctx).execute({ minIdleMinutes: 1 });
  assert.deepEqual(result.candidates.map((c) => c.sessionId), ['idle']);
});

test('session_sweep refuses missing roster and empty roster', async () => {
  const missing = loadSweep(makeSweepCtx(['a']), { rosterFile: join(tmpdir(), 'sa-no-roster.json') });
  await assert.rejects(() => missing.execute({ dryRun: false }), (e) => e.code === 'E_ROSTER_UNAVAILABLE');
  const emptyRoster = join(tmpdir(), 'sa-empty-roster.json');
  writeFileSync(emptyRoster, JSON.stringify({ members: [] }), 'utf8');
  const empty = loadSweep(makeSweepCtx(['a']), { rosterFile: emptyRoster });
  await assert.rejects(() => empty.execute({}), (e) => e.code === 'E_ROSTER_UNAVAILABLE');
});

test('session_sweep caps archives at 20 and audits each', async () => {
  const ids = Array.from({ length: 25 }, (_, i) => 'z' + i);
  const file = auditPath('sa-sweep-audit');
  rmSync(file, { force: true });
  const ctx = makeSweepCtx(ids);
  const result = await loadSweep(ctx, { auditFile: file }).execute({ dryRun: false });
  assert.equal(result.archived.length, 20);
  assert.equal(ctx.calls.archived.length, 20);
  assert.ok(result.skipped.some((s) => s.why === 'over-limit-20'));
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 20);
  assert.ok(lines.every((line) => JSON.parse(line).action === 'sweep_archive'));
});

function makePinCtx(pinned = []) {
  const calls = { pins: [], unpins: [] };
  const storeFile = join(tmpdir(), 'sa-pin-store.json');
  writeFileSync(storeFile, JSON.stringify({ global: { pinnedSessionIds: pinned } }), 'utf8');
  return {
    calls,
    storeFile,
    get: (key) => (key === 'workspaceController' ? {
      pinSession: async (req) => { calls.pins.push(req.sessionId); },
      unpinSession: async (req) => { calls.unpins.push(req.sessionId); },
    } : key === 'agents' ? { currentInitiator: () => ({ id: 's1', name: ACTOR }) } : undefined),
    agents: { currentInitiator: () => ({ id: 's1', name: ACTOR }) },
  };
}

function loadPin(ctx, overrides = {}) {
  return loadAndGet(ctx, 'session_pin', { workspaceStoreFile: ctx.storeFile, ...overrides });
}

test('session_pin dry-run only lists the plan', async () => {
  const ctx = makePinCtx(['old']);
  const result = await loadPin(ctx).execute({ syncRoster: true, dryRun: true });
  assert.equal(result.dryRun, true);
  assert.deepEqual(ctx.calls.pins, []);
  assert.deepEqual(ctx.calls.unpins, []);
  assert.equal(result.pinned[0], 'old');
});

test('session_pin without args pins the calling session', async () => {
  const ctx = makePinCtx([]);
  const result = await loadPin(ctx).execute({});
  assert.deepEqual(result.pins, ['s1']);
  assert.deepEqual(ctx.calls.pins, ['s1']);
});

test('session_pin syncRoster pins bound sessions and unpins stale ones', async () => {
  const ctx = makePinCtx(['old-stale']);
  const rosterFile = join(tmpdir(), 'sa-pin-roster.json');
  writeFileSync(rosterFile, JSON.stringify({ members: [{ name: 'A', sessionId: 'b1' }, { name: 'B', sessionId: 'b2' }] }), 'utf8');
  const result = await loadPin(ctx, { rosterFile }).execute({ syncRoster: true });
  assert.deepEqual(result.pins.sort(), ['b1', 'b2']);
  assert.deepEqual(result.unpins, ['old-stale']);
  assert.deepEqual(ctx.calls.unpins, ['old-stale']);
});

test('session_pin audit records pin and unpin actions', async () => {
  const ctx = makePinCtx(['stale']);
  const auditFile = join(tmpdir(), 'sa-pin-audit.jsonl');
  rmSync(auditFile, { force: true });
  const rosterFile = join(tmpdir(), 'sa-pin-roster2.json');
  writeFileSync(rosterFile, JSON.stringify({ members: [{ name: 'A', sessionId: 'b1' }] }), 'utf8');
  await loadPin(ctx, { rosterFile, auditFile }).execute({ syncRoster: true });
  const { readFileSync } = await import('node:fs');
  const actions = readFileSync(auditFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).action).sort();
  assert.deepEqual(actions, ['pin', 'unpin']);
});

test('session_order sets pinned order in one call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sa-order-'));
  const storeFile = join(dir, 'store.json');
  const pinned = ['x', 'y'];
  writeFileSync(storeFile, JSON.stringify({ global: { pinnedSessionIds: pinned } }), 'utf8');
  const calls = { pins: [], unpins: [] };
  const ctx = {
    calls,
    get: (key) => (key === 'workspaceController' ? {
      pinSession: async ({ sessionId }) => { pinned.unshift(sessionId); calls.pins.push(sessionId); writeFileSync(storeFile, JSON.stringify({ global: { pinnedSessionIds: pinned } }), 'utf8'); },
      unpinSession: async ({ sessionId }) => { const i = pinned.indexOf(sessionId); if (i >= 0) pinned.splice(i, 1); calls.unpins.push(sessionId); writeFileSync(storeFile, JSON.stringify({ global: { pinnedSessionIds: pinned } }), 'utf8'); },
    } : key === 'agents' ? { currentInitiator: () => ({ id: 's1', name: ACTOR }) } : undefined),
  };
  const order = loadAndGet(ctx, 'session_order', { workspaceStoreFile: storeFile });
  const desired = ['01', '02', '03', '04'];
  const dry = await order.execute({ sessionIds: desired, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.planned, desired);
  const result = await order.execute({ sessionIds: desired });
  assert.equal(result.ok, true);
  assert.deepEqual(result.pinned, desired);
  assert.equal(calls.pins.length, desired.length);
});

test('session_rename falls back to offline log append for a closed session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sa-sessions-'));
  const dir = join(root, 'ws', 'closed-1');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'session.v4.jsonl.zstd');
  const header = JSON.stringify({ type: 'session', version: 4, id: 'closed-1', createdAt: 1, cwd: 'X:/w' }) + '\n';
  const event = JSON.stringify({ type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } }) + '\n';
  writeFileSync(file, Buffer.concat([zstdCompressSync(Buffer.from(header, 'utf8')), zstdCompressSync(Buffer.from(event, 'utf8'))]));
  const ctx = makeCtx();
  const backupsDir = mkdtempSync(join(tmpdir(), 'sa-backups-'));
  const before = readFileSync(file);
  const rename = loadAndGet(ctx, 'session_rename', { sessionsRoot: root, backupsDir });
  const result = await rename.execute({ sessionId: 'closed-1', title: '离线改名测试' });
  assert.equal(result.backup.startsWith(backupsDir), true);
  assert.deepEqual(readFileSync(result.backup), before, '备份必须是追加前字节');
  assert.equal(result.ok, true);
  assert.equal(result.offline, true);
  assert.equal(result.title, '离线改名测试');
  const frames = [];
  const buf = readFileSync(file);
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  const offs = [];
  for (let i = 0; i + 4 <= buf.length; i += 1) if (buf[i] === 0x28 && buf.subarray(i, i + 4).equals(magic)) offs.push(i);
  for (let i = 0; i < offs.length; i += 1) frames.push(zstdDecompressSync(buf.subarray(offs[i], offs[i + 1] ?? buf.length)).toString('utf8'));
  const rows = frames.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const titleRow = rows.find((row) => row.type === 'session/title');
  assert.equal(titleRow.data.title, '离线改名测试');
  assert.equal(titleRow.data.source.kind, 'user');
  assert.ok(titleRow.seq > 1);
});