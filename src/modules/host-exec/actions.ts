/**
 * `run_on_host` delivery-action bodies: precheck, approval card, the approved
 * run, and the audit log.
 *
 * SECURITY: this runs shell commands on the EVO as Scott — the most powerful
 * action in the install. Authorization is enforced host-side by the guard
 * (./guard.ts), which holds EVERY request; nothing here runs without Scott's
 * approval reply. The container's MCP tool is untrusted and is never relied
 * on to authorize itself.
 */
import fs from 'fs';
import path from 'path';

import { log } from '../../log.js';
import type { Session } from '../../types.js';
import { notifyAgent, requestApproval } from '../approvals/index.js';
import { parseRequest } from './guard.js';
import { runApprovedCommands } from './run.js';

/** Audit log: one JSON line per approved run. */
const AUDIT_LOG = path.resolve('logs', 'host-exec.jsonl');

interface AuditCommandRecord {
  command: string;
  exitCode: number | null;
  durationMs: number;
  outputLength: number;
  output: string;
  status: string;
}

function appendAuditLine(record: Record<string, unknown>): void {
  try {
    fs.mkdirSync(path.dirname(AUDIT_LOG), { recursive: true });
    fs.appendFileSync(AUDIT_LOG, `${JSON.stringify(record)}\n`);
  } catch (err) {
    log.error('host-exec: could not write the audit log', { err });
  }
}

/**
 * Guard precheck: malformed requests are answered without ever creating a
 * hold. Checks: commands is a list of 1–5 non-empty strings, each ≤ 2,000
 * characters; why is non-empty; cwd exists and is a folder; timeout in range.
 */
export function validateRunOnHost(content: Record<string, unknown>, session: Session): boolean {
  const req = parseRequest(content);
  if (!req) {
    notifyAgent(
      session,
      'run_on_host failed: malformed request (need 1–5 non-empty commands each ≤ 2,000 chars, a non-empty why, an existing cwd folder, and a timeout of 1–600 seconds).',
    );
    return false;
  }
  if (!fs.existsSync(req.cwd) || !fs.statSync(req.cwd).isDirectory()) {
    notifyAgent(session, `run_on_host failed: cwd "${req.cwd}" does not exist or is not a folder.`);
    return false;
  }
  return true;
}

/** Guard hold: card Scott with the EXACT commands, word for word, numbered. */
export async function requestRunOnHostHold(content: Record<string, unknown>, session: Session): Promise<void> {
  const req = parseRequest(content);
  if (!req) return; // precheck already answered the requester

  const commandLines = req.commands.map((c, i) => `${i + 1}. ${c}`).join('\n');
  await requestApproval({
    session,
    agentName: session.agent_group_id,
    action: 'run_on_host',
    payload: {
      commands: req.commands,
      cwd: req.cwd,
      timeout: req.timeout,
      why: req.why,
    },
    title: `Run on EVO: ${req.commands.length} command${req.commands.length === 1 ? '' : 's'}`,
    question:
      `Why: ${req.why}\n\n` +
      `${commandLines}\n\n` +
      `Folder: ${req.cwd}   Time limit: ${req.timeout}s each\n` +
      'These run as Scott on the EVO.',
  });
}

/** One run at a time per session: queue a second approved run behind the first. */
let runChain: Promise<void> = Promise.resolve();

/** Guard allow body (runs only after Scott approved): execute, report, audit. */
export async function runOnHostApproved(content: Record<string, unknown>, session: Session): Promise<void> {
  const req = parseRequest(content);
  if (!req) {
    notifyAgent(session, 'run_on_host failed: malformed request after approval — nothing ran.');
    return;
  }

  const queued = runChain.then(async () => {
    // The approval handler in ./index.js stamps the approval id onto the
    // payload before re-entering, so the audit line records it.
    const approvalId = typeof content.approvalId === 'string' ? content.approvalId : null;
    const { results, stoppedAt } = await runApprovedCommands(req.commands, req.cwd, req.timeout);
    appendAuditLine({
      timestamp: new Date().toISOString(),
      action: 'run_on_host',
      approvalId,
      agentGroupId: session.agent_group_id,
      sessionId: session.id,
      why: req.why,
      commands: req.commands,
      cwd: req.cwd,
      timeout: req.timeout,
      results: results.map((r) => ({
        command: r.command,
        exitCode: r.exitCode,
        durationMs: r.durationMs,
        outputLength: r.output.length,
        output: r.output,
        status: r.status,
      })),
      stoppedAt,
    });

    const lines = results.map((r, i) => {
      const head =
        stoppedAt !== null && i > stoppedAt
          ? 'not run (stopped at the previous command)'
          : r.status === 'timed out'
            ? `TIMED OUT after ${req.timeout}s`
            : r.status === 'spawn error'
              ? 'could not be started'
              : `exit code ${r.exitCode}`;
      const cut =
        r.outputCutChars > 0 ? ` (first ${r.outputCutChars} chars cut — showing the last ${r.output.length})` : '';
      const body = r.output.trim().length > 0 ? `\n${r.output.trim()}` : '\n(no output)';
      return `--- command ${i + 1}: ${head}, ${r.durationMs}ms${cut}\n${r.command}${body}`;
    });
    const failedNote =
      stoppedAt !== null
        ? `\nStopped at command ${stoppedAt + 1} of ${req.commands.length}; the rest were not run.`
        : `\nAll ${req.commands.length} command(s) completed.`;
    notifyAgent(session, `run_on_host results (approved by Scott):\n${lines.join('\n')}${failedNote}`);
    log.info('host-exec run completed', {
      agentGroupId: session.agent_group_id,
      sessionId: session.id,
      commandCount: req.commands.length,
      stoppedAt,
    });
  });
  // Keep the chain alive even if this run throws, so later runs still execute.
  runChain = queued.catch(() => undefined);
  await queued;
}
