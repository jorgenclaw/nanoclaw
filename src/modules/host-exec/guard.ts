/**
 * Host-exec guard — `host.exec.run`.
 *
 * Scott's rule (brief 2026-12-15): there is NEVER an allow path for running
 * commands on the host. Every request from an allowlisted agent group is an
 * unconditional HOLD; Scott replies to the approval card and only his approval
 * runs anything. Anything that is not an agent (a forged human/host actor) is
 * denied outright. A command matching the refused list (./refused.ts) is
 * denied with the rule's name.
 *
 * The approval grant is bound to exactly what Scott saw: the same commands
 * (same order, same text), cwd and timeout. A changed byte means not approved.
 */
import { DENY, HOLD, defineGuardedAction, type GuardInput } from '../../guard/index.js';
import { matchRefusedList } from './refused.js';

/**
 * Agent groups allowed to ask for host commands. Starts as only Jorgenclaw's
 * main group, per the brief. One obvious constant — add ids here, deliberately.
 */
export const HOST_EXEC_ALLOWED_AGENT_GROUPS: ReadonlySet<string> = new Set(['ag-1776553873515-abd0de']);

export const HOST_EXEC_DEFAULT_CWD = '/home/jorgenclaw';
export const HOST_EXEC_DEFAULT_TIMEOUT_S = 60;
export const HOST_EXEC_MAX_TIMEOUT_S = 600;
export const HOST_EXEC_MAX_COMMANDS = 5;
export const HOST_EXEC_MAX_COMMAND_CHARS = 2000;

/** Normalized shape of a validated run_on_host request payload. */
export interface HostExecRequest {
  commands: string[];
  why: string;
  cwd: string;
  timeout: number;
}

/**
 * Parse and normalize the request fields off a delivery-action payload.
 * Returns null when a field is missing or malformed in a way the precheck
 * also rejects — callers treat null as "invalid, already answered".
 */
export function parseRequest(payload: Record<string, unknown>): HostExecRequest | null {
  const commands = normalizeCommands(payload.commands);
  if (!commands) return null;
  const why = typeof payload.why === 'string' ? payload.why.trim() : '';
  if (!why) return null;
  const cwd = normalizeCwd(payload.cwd);
  const timeout = normalizeTimeout(payload.timeout);
  if (cwd === null || timeout === null) return null;
  return { commands, why, cwd, timeout };
}

export function normalizeCommands(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const commands = value.map((c) => (typeof c === 'string' ? c.trim() : '')).filter((c) => c.length > 0);
  if (commands.length === 0 || commands.length > HOST_EXEC_MAX_COMMANDS) return null;
  if (commands.some((c) => c.length > HOST_EXEC_MAX_COMMAND_CHARS)) return null;
  return commands;
}

export function normalizeCwd(value: unknown): string | null {
  if (value == null || value === '') return HOST_EXEC_DEFAULT_CWD;
  if (typeof value !== 'string') return null;
  const cwd = value.trim();
  return cwd.length > 0 ? cwd : HOST_EXEC_DEFAULT_CWD;
}

export function normalizeTimeout(value: unknown): number | null {
  if (value == null || value === '') return HOST_EXEC_DEFAULT_TIMEOUT_S;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < 1 || value > HOST_EXEC_MAX_TIMEOUT_S) return null;
  return Math.floor(value);
}

/**
 * The approval only covers exactly what Scott saw: same commands (same order,
 * same text), same cwd, same timeout. A changed byte means not approved.
 */
function grantCoversRequest(grant: { payload: string }, input: GuardInput): boolean {
  try {
    const approved = JSON.parse(grant.payload) as Record<string, unknown>;
    const same = (key: string) => JSON.stringify(approved[key] ?? null) === JSON.stringify(input.payload[key] ?? null);
    return same('commands') && same('cwd') && same('timeout');
  } catch {
    return false;
  }
}

export const hostExecRun = defineGuardedAction({
  action: 'host.exec.run',
  grantActionName: 'run_on_host',
  grantCoversRequest,
  decide: (input) => {
    if (input.actor.kind !== 'agent') {
      return DENY('run_on_host is a container-originated action.');
    }
    if (!HOST_EXEC_ALLOWED_AGENT_GROUPS.has(input.actor.agentGroupId)) {
      return DENY(`agent group ${input.actor.agentGroupId} is not allowlisted for run_on_host.`);
    }
    const req = parseRequest(input.payload);
    if (!req) {
      return DENY('run_on_host request is malformed (commands/why/cwd/timeout failed validation).');
    }
    for (const command of req.commands) {
      const rule = matchRefusedList(command);
      if (rule) return DENY(`command refused by the refused list: ${rule}`);
    }
    // There is never an ALLOW path: every run needs Scott's reply.
    return HOLD("every command an agent asks to run on the host requires Scott's approval");
  },
});
