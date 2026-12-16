/**
 * Run-on-host MCP tool: run_on_host.
 *
 * Asks the host to run exact shell commands on the EVO box. The host decides —
 * every request is held for Scott's approval (src/modules/host-exec), and the
 * real output comes back later as a system chat message. This tool only writes
 * the outbound request; the container is untrusted and is never relied on to
 * authorize itself.
 */
import { writeMessageOut } from '../db/messages-out.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

function generateId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function err(text: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${text}` }], isError: true };
}

export const runOnHost: McpToolDefinition = {
  tool: {
    name: 'run_on_host',
    description:
      'Ask to run exact shell commands on the EVO host as Scott (Scott approves every request, then the real output is sent back to you). At most 5 commands, all for one purpose. Fire-and-forget.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        commands: {
          type: 'array',
          items: { type: 'string' },
          description:
            'The exact shell commands to run, in order (1–5). Each one runs verbatim; they stop at the first failure.',
        },
        why: {
          type: 'string',
          description: 'One sentence saying what this is for. Shown to Scott on the approval card.',
        },
        cwd: {
          type: 'string',
          description: 'Optional folder to run in on the host. Defaults to /home/jorgenclaw.',
        },
        timeout: {
          type: 'number',
          description: 'Optional per-command time limit in seconds. Default 60, maximum 600.',
        },
      },
      required: ['commands', 'why'],
    },
  },
  async handler(args) {
    if (!Array.isArray(args.commands) || args.commands.length === 0 || args.commands.length > 5) {
      return err('commands must be a list of 1–5 strings');
    }
    if (!args.commands.every((c) => typeof c === 'string' && c.trim().length > 0)) {
      return err('every command must be a non-empty string');
    }
    const why = typeof args.why === 'string' ? args.why.trim() : '';
    if (!why) return err('why is required');
    if (args.cwd != null && typeof args.cwd !== 'string') return err('cwd must be a string');
    if (args.timeout != null && (typeof args.timeout !== 'number' || !Number.isFinite(args.timeout))) {
      return err('timeout must be a number');
    }

    const commands = (args.commands as string[]).map((c) => c.trim()).filter((c) => c.length > 0);
    const requestId = generateId();
    writeMessageOut({
      id: requestId,
      kind: 'system',
      content: JSON.stringify({
        action: 'run_on_host',
        requestId,
        commands,
        why,
        cwd: typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined,
        timeout: typeof args.timeout === 'number' ? args.timeout : undefined,
      }),
    });

    log(`run_on_host: ${requestId} → ${commands.length} command(s)`);
    return ok(
      `Asked Scott to approve ${commands.length} command(s). You will be told the output or the refusal.`,
    );
  },
};

registerTools([runOnHost]);
