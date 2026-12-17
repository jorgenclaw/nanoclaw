/**
 * The host-command executor for `run_on_host`.
 *
 * Runs the approved commands ONE AT A TIME, in order, as the host process
 * user (no sudo). Each command runs inside a fresh, empty session keyring
 * (`keyctl session`) so it cannot read the user keyring where Jorgenclaw's
 * Nostr private key lives. Clean environment (the host process's env can
 * contain secrets), stdin is /dev/null, a per-command time limit kills the
 * whole process group, and output is combined and capped to the tail.
 *
 * One run at a time: a second approved run arriving while one is going is
 * queued, not run concurrently.
 */
import { spawn } from 'child_process';
import os from 'os';
import path from 'path';

export interface ExecCommandResult {
  command: string;
  /** Exit code, or null when the process could not be spawned or timed out. */
  exitCode: number | null;
  /** Wall-clock duration in milliseconds. */
  durationMs: number;
  /** Combined stdout+stderr, in order, trimmed to the tail cap. */
  output: string;
  /** How many characters were cut from the front to reach the cap. */
  outputCutChars: number;
  /** 'ok' | 'failed' | 'timed out' | 'spawn error'. */
  status: 'ok' | 'failed' | 'timed out' | 'spawn error';
}

export interface ExecRunResult {
  results: ExecCommandResult[];
  /** Index of the first command that failed/timed out; later commands are "not run". */
  stoppedAt: number | null;
}

/** Keep the LAST this many characters of combined output. */
export const OUTPUT_CAP_CHARS = 3500;

/**
 * keyctl prints its own "Joined session keyring: <id>" banner on every run
 * (no --quiet flag exists). It is noise, not command output — strip it so the
 * report and the audit log show only what the command itself produced.
 */
const KEYCTL_BANNER = /^Joined session keyring:.*\n?/gm;

/** Environment passed to each command — nothing from process.env. */
export function buildCommandEnv(): Record<string, string> {
  const home = process.env.HOME || os.homedir();
  return {
    HOME: home,
    PATH: `${path.join(home, '.local/bin')}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    LANG: process.env.LANG || 'C.UTF-8',
    TERM: 'dumb',
    USER: process.env.USER || os.userInfo().username,
    LOGNAME: process.env.LOGNAME || process.env.USER || os.userInfo().username,
  };
}

function combineAndCap(stdout: string, stderr: string): { output: string; cut: number } {
  const combined = `${stdout}${stderr}`.replace(KEYCTL_BANNER, '');
  if (combined.length <= OUTPUT_CAP_CHARS) return { output: combined, cut: 0 };
  return { output: combined.slice(-OUTPUT_CAP_CHARS), cut: combined.length - OUTPUT_CAP_CHARS };
}

function runOne(command: string, cwd: string, timeoutS: number): Promise<ExecCommandResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    // Fresh, empty session keyring per command: anything inside cannot reach
    // the user keyring (@u) where the Nostr key lives. If keyctl is missing,
    // the spawn fails and the command is reported as "could not be started" —
    // nothing runs. There is deliberately no fallback to plain bash: running
    // unisolated is worse than not running at all.
    const argv = ['session', '-', '/bin/bash', '-c', command];
    const child = spawn('keyctl', argv, {
      cwd,
      env: buildCommandEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let spawnError: Error | null = null;

    const finish = (exitCode: number | null, status: ExecCommandResult['status']) => {
      if (settled) return;
      settled = true;
      const { output, cut } = combineAndCap(stdout, stderr);
      resolve({
        command,
        exitCode,
        durationMs: Date.now() - started,
        output,
        outputCutChars: cut,
        status,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        // Kill the whole process group, not just the direct child.
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }
    }, timeoutS * 1000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      spawnError = err;
      clearTimeout(timer);
      finish(null, 'spawn error');
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        finish(null, 'timed out');
        return;
      }
      finish(code, code === 0 ? 'ok' : 'failed');
    });
  });
}

/**
 * Run the approved commands in order, one at a time. Stops at the first
 * non-zero exit or timeout; later commands are reported as "not run".
 */
export async function runApprovedCommands(commands: string[], cwd: string, timeoutS: number): Promise<ExecRunResult> {
  const results: ExecCommandResult[] = [];
  for (let i = 0; i < commands.length; i++) {
    const result = await runOne(commands[i], cwd, timeoutS);
    results.push(result);
    if (result.status !== 'ok') {
      return { results, stoppedAt: i };
    }
  }
  return { results, stoppedAt: null };
}
