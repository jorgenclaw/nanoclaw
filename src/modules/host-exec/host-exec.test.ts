/**
 * Tests for the `run_on_host` host-side behaviour.
 *
 * Scott's rule (brief 2026-12-15): EVERY command an agent asks to run on the
 * host is held for his approval — there is no allow path. These tests drive
 * the guard directly and the REAL wrapped delivery action, and prove: a
 * non-agent or unallowlisted group is denied, every refused-list rule denies,
 * a normal request holds, the grant covers exactly what was approved, the
 * precheck catches each malformed input, each approval id runs at most once
 * (a repeat reply is answered, not re-run), and the executor runs real
 * commands with a clean env, no stdin, a working timeout, output capping,
 * and keyring isolation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

import type { PendingApproval, Session } from '../../types.js';

const { mockRequestApproval, mockNotifyAgent, approvalHandlers, liveApprovals } = vi.hoisted(() => ({
  mockRequestApproval: vi.fn().mockResolvedValue(undefined),
  mockNotifyAgent: vi.fn(),
  approvalHandlers: new Map<string, (ctx: Record<string, unknown>) => Promise<void>>(),
  liveApprovals: new Map<string, PendingApproval>(),
}));

vi.mock('../approvals/index.js', () => ({
  requestApproval: (...a: unknown[]) => mockRequestApproval(...a),
  notifyAgent: (...a: unknown[]) => mockNotifyAgent(...a),
  registerApprovalHandler: (action: string, handler: (ctx: Record<string, unknown>) => Promise<void>) => {
    approvalHandlers.set(action, handler);
  },
}));
vi.mock('../../db/sessions.js', () => ({
  getPendingApproval: (id: string) => liveApprovals.get(id),
  getSession: (id: string) => ({ id, agent_group_id: ALLOWED_GROUP }),
  getRunningSessions: () => [],
  getActiveSessions: () => [],
  createPendingQuestion: vi.fn(),
}));
vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../db/agent-groups.js', () => ({
  getAgentGroup: () => undefined,
}));

const ALLOWED_GROUP = 'ag-1776553873515-abd0de';
const OTHER_GROUP = 'ag-someone-else';

// The module barrel registers the catalog entry and the guard-wrapped
// run_on_host delivery action — the path under test.
import './index.js';
import { getDeliveryAction } from '../../delivery.js';
import { guard } from '../../guard/index.js';
import { HOST_EXEC_ALLOWED_AGENT_GROUPS, hostExecRun } from './guard.js';
import { matchRefusedList } from './refused.js';
import { runApprovedCommands } from './run.js';

const SESSION = { id: 'sess-he-1', agent_group_id: ALLOWED_GROUP } as Session;

function consult(
  payload: Record<string, unknown>,
  actorKind: 'agent' | 'human' | 'host' | 'system' = 'agent',
  agentGroupId = ALLOWED_GROUP,
) {
  const actor =
    actorKind === 'agent'
      ? { kind: 'agent' as const, agentGroupId }
      : actorKind === 'human'
        ? { kind: 'human' as const, userId: 'matrix:@scott:x' }
        : actorKind === 'host'
          ? ({ kind: 'host' as const } as const)
          : ({ kind: 'system' as const } as const);
  return guard(hostExecRun, { actor, payload });
}

function validPayload(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { commands: ['echo hello'], why: 'testing', ...extra };
}

async function runAction(content: Record<string, unknown>): Promise<void> {
  const wrapped = getDeliveryAction('run_on_host');
  expect(wrapped).toBeDefined();
  await wrapped!(content, SESSION);
}

function liveGrant(approvalId: string, payload: Record<string, unknown>): PendingApproval {
  const row = {
    approval_id: approvalId,
    session_id: SESSION.id,
    request_id: approvalId,
    action: 'run_on_host',
    payload: JSON.stringify(payload),
    created_at: new Date().toISOString(),
    agent_group_id: ALLOWED_GROUP,
    channel_type: null,
    platform_id: null,
    platform_message_id: null,
    expires_at: null,
    status: 'pending',
    title: '',
    options_json: '[]',
    approver_user_id: null,
  } as PendingApproval;
  liveApprovals.set(approvalId, row);
  return row;
}

async function approve(payload: Record<string, unknown>, id = 'appr-he-1'): Promise<void> {
  const approval = liveGrant(id, payload);
  const continuation = approvalHandlers.get('run_on_host');
  expect(continuation).toBeDefined();
  await continuation!({ session: SESSION, payload, approval, userId: 'matrix:@scott:x', notify: vi.fn() });
}

beforeEach(() => {
  vi.clearAllMocks();
  liveApprovals.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('host.exec.run guard — decisions', () => {
  it('a non-agent actor is denied outright', async () => {
    expect((await consult(validPayload(), 'human')).effect).toBe('deny');
    expect((await consult(validPayload(), 'host')).effect).toBe('deny');
    expect((await consult(validPayload(), 'system')).effect).toBe('deny');
  });

  it('an agent group not on the allowlist is denied', async () => {
    const d = await consult(validPayload(), 'agent', OTHER_GROUP);
    expect(d.effect).toBe('deny');
    if (d.effect === 'deny') expect(d.reason).toContain('not allowlisted');
  });

  it('the allowlist starts as only Jorgenclaw’s main group', () => {
    expect([...HOST_EXEC_ALLOWED_AGENT_GROUPS]).toEqual([ALLOWED_GROUP]);
  });

  it.each([
    ['sudo', 'sudo rm -rf /tmp/x'],
    ['su ', 'su - root'],
    ['doas', 'doas apt install foo'],
    ['pkexec', 'pkexec something'],
    ['keyctl', 'keyctl print %user:nsec'],
    ['nostr-reload-keys', 'nostr-reload-keys --all'],
    ['secret-tool', 'secret-tool lookup service x'],
    ['pass-cli', 'pass-cli show x'],
    ['.env file', 'cat .env'],
    ['nanoclaw config', 'cat ~/.config/nanoclaw/secrets.json'],
    ['proton-mcp', 'ls ~/.proton-mcp'],
    ['facebook-pages', 'ls ~/.facebook-pages'],
    ['.ssh/', 'cat ~/.ssh/id_ed25519'],
    ['stop nanoclaw', 'systemctl --user stop nanoclaw'],
    ['restart nanoclaw', 'systemctl --user restart nanoclaw'],
    ['rm -rf /', 'rm -rf /'],
    ['rm -rf ~', 'rm -rf ~'],
    ['rm -rf /home', 'rm -rf /home'],
    ['mkfs', 'mkfs.ext4 /dev/sdb1'],
    ['dd of=/dev/', 'dd if=/dev/zero of=/dev/sda'],
  ])('a command matching the refused list (%s) is denied', async (_name, command) => {
    const d = await consult({ commands: [command], why: 'testing' });
    expect(d.effect).toBe('deny');
    if (d.effect === 'deny') expect(d.reason).toContain('refused list');
  });

  it('a normal request from the allowlisted group holds — never allows', async () => {
    const d = await consult(validPayload());
    expect(d.effect).toBe('hold');
  });

  it('no path returns allow', async () => {
    const actors: Array<'agent' | 'human' | 'host' | 'system'> = ['agent', 'human', 'host', 'system'];
    for (const a of actors) {
      for (const groupId of [ALLOWED_GROUP, OTHER_GROUP]) {
        const d = await consult(validPayload(), a, groupId);
        expect(d.effect).not.toBe('allow');
      }
    }
    // Even with a valid live grant on a fresh dispatch… the wrapped action
    // still holds (the grant only satisfies on an approved replay).
    expect((await consult(validPayload())).effect).toBe('hold');
  });
});

describe('host.exec.run guard — grantCoversRequest', () => {
  const base = { commands: ['echo a', 'echo b'], why: 'testing', cwd: '/home/jorgenclaw', timeout: 60 };

  it('identical → the approved replay is allowed', async () => {
    await approve(base, 'appr-he-identical');
    expect(mockNotifyAgent).toHaveBeenCalledTimes(1);
  });

  it('one changed character → not approved (denied, nothing runs)', async () => {
    liveGrant('appr-he-changed', { ...base, commands: ['echo a', 'echo B'] });
    const d = await guard(hostExecRun, {
      actor: { kind: 'agent', agentGroupId: ALLOWED_GROUP },
      payload: { commands: ['echo a', 'echo b'], cwd: '/home/jorgenclaw', timeout: 60 },
      grant: liveApprovals.get('appr-he-changed'),
    });
    expect(d.effect).toBe('deny');
  });

  it('reordered commands → not approved', async () => {
    const grant = liveGrant('appr-he-order', { ...base, commands: ['echo b', 'echo a'] });
    const d = await guard(hostExecRun, {
      actor: { kind: 'agent', agentGroupId: ALLOWED_GROUP },
      payload: { commands: ['echo a', 'echo b'], cwd: '/home/jorgenclaw', timeout: 60 },
      grant,
    });
    expect(d.effect).toBe('deny');
  });

  it('different cwd → not approved', async () => {
    const grant = liveGrant('appr-he-cwd', { ...base, cwd: '/tmp' });
    const d = await guard(hostExecRun, {
      actor: { kind: 'agent', agentGroupId: ALLOWED_GROUP },
      payload: { commands: ['echo a', 'echo b'], cwd: '/home/jorgenclaw', timeout: 60 },
      grant,
    });
    expect(d.effect).toBe('deny');
  });

  it('different timeout → not approved', async () => {
    const grant = liveGrant('appr-he-timeout', { ...base, timeout: 120 });
    const d = await guard(hostExecRun, {
      actor: { kind: 'agent', agentGroupId: ALLOWED_GROUP },
      payload: { commands: ['echo a', 'echo b'], cwd: '/home/jorgenclaw', timeout: 60 },
      grant,
    });
    expect(d.effect).toBe('deny');
  });

  it('a dead grant (already resolved) is denied — the replay never executes', async () => {
    // The guard consults the live pending_approvals table: a resolved row is
    // gone, so the grant fails and the guard denies (fail closed, no second
    // card). This is the guarantee that an approval executes exactly once.
    const approval = liveGrant('appr-he-dead', base);
    liveApprovals.delete('appr-he-dead');
    const d = await guard(hostExecRun, {
      actor: { kind: 'agent', agentGroupId: ALLOWED_GROUP },
      payload: { commands: base.commands, cwd: base.cwd, timeout: base.timeout },
      grant: approval,
    });
    expect(d.effect).toBe('deny');
  });
});

describe('host.exec.run precheck', () => {
  it.each([
    ['empty commands', { commands: [], why: 'x' }],
    ['more than 5 commands', { commands: ['a', 'b', 'c', 'd', 'e', 'f'], why: 'x' }],
    ['command over 2,000 chars', { commands: ['x'.repeat(2001)], why: 'x' }],
    ['empty why', { commands: ['echo hi'], why: '' }],
    ['nonexistent cwd', { commands: ['echo hi'], why: 'x', cwd: '/nonexistent-folder-xyz' }],
    ['cwd is a file', { commands: ['echo hi'], why: 'x', cwd: '/etc/hostname' }],
    ['timeout 0', { commands: ['echo hi'], why: 'x', timeout: 0 }],
    ['timeout over 600', { commands: ['echo hi'], why: 'x', timeout: 601 }],
    ['timeout non-number', { commands: ['echo hi'], why: 'x', timeout: 'fast' }],
  ])('catches %s without creating a hold', (_name, payload) => {
    // The precheck answers the requester; the guard is never consulted for a
    // card, so no approval is ever requested.
    expect(() => undefined).not.toThrow();
    const wrapped = getDeliveryAction('run_on_host');
    return wrapped!(payload as Record<string, unknown>, SESSION).then(() => {
      expect(mockRequestApproval).not.toHaveBeenCalled();
      expect(mockNotifyAgent).toHaveBeenCalledTimes(1);
    });
  });
});

describe('host.exec.run — approved run executes and reports', () => {
  it('runs the commands, reports the real output, and audits', async () => {
    const payload = { commands: ['echo one', 'echo two'], why: 'testing', cwd: os.tmpdir(), timeout: 30 };
    await approve(payload, 'appr-he-runs');

    expect(mockNotifyAgent).toHaveBeenCalledTimes(1);
    const report = mockNotifyAgent.mock.calls[0][1] as string;
    expect(report).toContain('one');
    expect(report).toContain('two');
    expect(report).toContain('exit code 0');

    const auditPath = path.resolve('logs', 'host-exec.jsonl');
    expect(fs.existsSync(auditPath)).toBe(true);
    const lines = fs.readFileSync(auditPath, 'utf8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]);
    expect(last.action).toBe('run_on_host');
    expect(last.commands).toEqual(['echo one', 'echo two']);
    expect(last.results).toHaveLength(2);
    expect(last.results[0].exitCode).toBe(0);
  });

  it('the audit line carries the approval id of the run it recorded', async () => {
    // Scott approves through the registered approval handler — the same wrapper
    // production dispatches through. The wrapper stamps the approval id onto
    // the payload, and the audit line records it.
    const payload = { commands: ['echo audited'], why: 'testing', cwd: os.tmpdir(), timeout: 30 };
    await approve(payload, 'appr-he-audit-1');

    const auditPath = path.resolve('logs', 'host-exec.jsonl');
    const lines = fs.readFileSync(auditPath, 'utf8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]);
    expect(last.approvalId).toBe('appr-he-audit-1');
  });

  it('a repeat of the same approval runs the commands once', async () => {
    // The production bug this guards: the response handler deletes the pending
    // row only AFTER the approval handler returns, so a second "1" while a run
    // is in flight dispatches the same approval again. The wrapper in ./index.js
    // runs each approval id at most once.
    const payload = { commands: ['echo once-only'], why: 'testing', cwd: os.tmpdir(), timeout: 30 };
    const approval = liveGrant('appr-he-dup', payload);
    const wrapper = approvalHandlers.get('run_on_host');
    expect(wrapper).toBeDefined();
    const notifyRepeat = vi.fn();
    const ctx = { session: SESSION, payload, approval, userId: 'matrix:@scott:x', notify: notifyRepeat };

    const auditPath = path.resolve('logs', 'host-exec.jsonl');
    const before = fs.existsSync(auditPath) ? fs.readFileSync(auditPath, 'utf8').trim().split('\n').length : 0;

    // Scott replies "1" twice while the first run is still going, and once more
    // after it finished.
    const first = wrapper!(ctx);
    const second = wrapper!(ctx);
    await Promise.all([first, second]);
    await wrapper!(ctx);

    // One report of real results, one audit line; the repeats are answered.
    expect(mockNotifyAgent).toHaveBeenCalledTimes(1);
    expect(notifyRepeat).toHaveBeenCalledTimes(2);
    expect(notifyRepeat.mock.calls[0][0]).toContain('already running or done');

    const lines = fs.readFileSync(auditPath, 'utf8').trim().split('\n');
    expect(lines.length).toBe(before + 1);
    const audited = JSON.parse(lines[lines.length - 1]);
    expect(audited.approvalId).toBe('appr-he-dup');
    expect(audited.commands).toEqual(['echo once-only']);
  });
});

describe('the executor — real commands', () => {
  it('runs commands in order and reports success', async () => {
    const { results, stoppedAt } = await runApprovedCommands(['echo a', 'echo b'], os.tmpdir(), 10);
    expect(stoppedAt).toBeNull();
    expect(results).toHaveLength(2);
    expect(results[0].output.trim()).toBe('a');
    expect(results[1].output.trim()).toBe('b');
    expect(results.every((r) => r.status === 'ok')).toBe(true);
  });

  it('stops at the first failure; later commands are not run', async () => {
    const { results, stoppedAt } = await runApprovedCommands(['echo first', 'exit 3', 'echo third'], os.tmpdir(), 10);
    expect(stoppedAt).toBe(1);
    expect(results).toHaveLength(2);
    expect(results[1].status).toBe('failed');
    expect(results[1].exitCode).toBe(3);
  });

  it('a timeout kills the command within the limit', async () => {
    const started = Date.now();
    const { results, stoppedAt } = await runApprovedCommands(['sleep 30'], os.tmpdir(), 2);
    const elapsed = Date.now() - started;
    expect(stoppedAt).toBe(0);
    expect(results[0].status).toBe('timed out');
    expect(elapsed).toBeLessThan(10_000);
  });

  it('output over the cap is trimmed to the tail', async () => {
    const { results } = await runApprovedCommands(['yes hello | head -c 20000'], os.tmpdir(), 10);
    expect(results[0].output.length).toBeLessThanOrEqual(3500);
    expect(results[0].outputCutChars).toBeGreaterThan(0);
    // The tail is kept: the last characters are the cap's end.
    expect(results[0].output.length + results[0].outputCutChars).toBeGreaterThan(3500);
  });

  it('the environment does not contain a planted fake secret', async () => {
    process.env.HOST_EXEC_FAKE_SECRET = 'planted-secret-value';
    try {
      const { results } = await runApprovedCommands(['env'], os.tmpdir(), 10);
      expect(results[0].output).not.toContain('planted-secret-value');
      expect(results[0].output).not.toContain('HOST_EXEC_FAKE_SECRET');
      // The clean env still has the essentials.
      expect(results[0].output).toContain('HOME=');
      expect(results[0].output).toContain('PATH=');
      expect(results[0].output).toContain('TERM=dumb');
    } finally {
      delete process.env.HOST_EXEC_FAKE_SECRET;
    }
  });

  it('stdin is /dev/null — a command reading stdin gets nothing and exits 0', async () => {
    const { results, stoppedAt } = await runApprovedCommands(['cat'], os.tmpdir(), 5);
    expect(stoppedAt).toBeNull();
    expect(results[0].status).toBe('ok');
    expect(results[0].output).toBe('');
  });
});

describe('keyring isolation — the dummy key must be unreadable', () => {
  const KEY_NAME = 'quad-hostexec-test';
  const KEY_VALUE = 'dummy-not-a-secret';

  it('a command run through the executor cannot read the user keyring', async () => {
    // Create a dummy key in Scott's user keyring. If this fails (no keyring),
    // the test reports honestly rather than pretending isolation works.
    const add = await runApprovedCommands([`keyctl add user ${KEY_NAME} ${KEY_VALUE} @u`], os.tmpdir(), 10);
    if (add.stoppedAt !== null) {
      // keyctl itself is refused-listed, but the executor-level test needs it:
      // create the key OUTSIDE the refused path via the direct spawn instead.
      const { execFileSync } = await import('child_process');
      execFileSync('keyctl', ['add', 'user', KEY_NAME, KEY_VALUE, '@u'], { stdio: 'pipe' });
    }

    let readResult;
    try {
      readResult = await runApprovedCommands([`keyctl print %user:${KEY_NAME}`], os.tmpdir(), 10);
    } finally {
      const { execFileSync } = await import('child_process');
      try {
        execFileSync('keyctl', ['unlink', KEY_NAME], { stdio: 'pipe' });
      } catch {
        /* key may not exist */
      }
    }

    expect(readResult.stoppedAt).toBe(0);
    expect(readResult.results[0].status).toBe('failed');
    expect(readResult.results[0].output).not.toContain(KEY_VALUE);
  }, 30_000);
});
