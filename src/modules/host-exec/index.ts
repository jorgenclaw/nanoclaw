/**
 * Host-exec module — lets an agent ask Scott to run exact shell commands on
 * the EVO host, and brings the real output back.
 *
 * Registers its guard-catalog entry (./guard.js) and one guard-wrapped
 * delivery action, `run_on_host`. The guard holds EVERY request for Scott's
 * approval — there is no allow path; the approval handler re-enters the
 * wrapped action carrying the approval row as its grant, and
 * `runOnHostApproved` then executes the commands and reports the real output.
 *
 * Container side: container/agent-runner/src/mcp-tools/run-on-host.ts (the
 * tool) and run-on-host.instructions.md (how to use it).
 */
import { reenterGuardedDeliveryAction, registerDeliveryAction } from '../../delivery.js';
import { notifyAgent, registerApprovalHandler } from '../approvals/index.js';
import { runOnHostApproved, requestRunOnHostHold, validateRunOnHost } from './actions.js';
import { hostExecRun } from './guard.js';

registerDeliveryAction('run_on_host', runOnHostApproved, {
  guardAction: hostExecRun,
  precheck: validateRunOnHost,
  requestHold: requestRunOnHostHold,
  onDeny: (_content, session, reason) => notifyAgent(session, `run_on_host denied: ${reason}`),
});

// The shared response handler deletes the pending row only AFTER this handler
// returns, so a second "1" while a run is in flight would dispatch the same
// approval again and run the commands twice. Each approval id therefore runs
// at most once: the wrapper stamps the id onto the payload (the grant check
// ignores extra fields) so the audit log records it, and a repeat reply is
// answered, never re-run.
const reenterRunOnHost = reenterGuardedDeliveryAction('run_on_host');
const startedApprovals = new Set<string>();
registerApprovalHandler('run_on_host', async (ctx) => {
  const id = ctx.approval.approval_id;
  if (startedApprovals.has(id)) {
    ctx.notify('run_on_host: that approval is already running or done — ignored the repeat.');
    return;
  }
  startedApprovals.add(id);
  await reenterRunOnHost({ ...ctx, payload: { ...ctx.payload, approvalId: id } });
});
