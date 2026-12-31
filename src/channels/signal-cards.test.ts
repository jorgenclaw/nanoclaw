import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NormalizedOption } from './ask-question.js';
import type { ChannelAdapter, ChannelSetup } from './adapter.js';
import { getChannelAdapterExact, initChannelAdapters, teardownChannelAdapters } from './channel-registry.js';
import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createPendingQuestion,
  createSession,
  getDb,
  initDb,
  initTestDb,
  runMigrations,
} from '../db/index.js';
import {
  buildCardText,
  extractPollVote,
  findPollCard,
  handlePollVote,
  markPollCardAnswered,
  normalizeCardPayload,
  pendingPollCardsFor,
  pollCreateRequest,
  pollOptions,
  recordPollCard,
  recordTextCard,
  truncateForPoll,
  tryTypedAnswer,
  type CardAnswerDeps,
  type PollVote,
} from './signal-cards.js';

function now() {
  return new Date().toISOString();
}

// config.ts reads SIGNAL_PHONE_NUMBER / SIGNAL_CLI_TCP_PORT at import time, and
// it lands in the module graph via the static db import above — so the values
// must exist before any import evaluates. vi.hoisted runs above all static
// imports. The port is fixed (not ephemeral) for the same reason: config.ts
// freezes it at evaluation, before the fake server could listen on a random one.
const savedSignalEnv = vi.hoisted(() => {
  const saved = { phone: process.env.SIGNAL_PHONE_NUMBER, port: process.env.SIGNAL_CLI_TCP_PORT };
  process.env.SIGNAL_PHONE_NUMBER = '+15550000001';
  process.env.SIGNAL_CLI_TCP_PORT = '39873';
  return saved;
});

function opt(label: string, value?: string): NormalizedOption {
  return { label, selectedLabel: label, value: value ?? label };
}

/** Capture every side effect a card dispatch would produce. */
function makeDeps(sink: {
  actions: Array<[string, string, string]>;
  texts: string[];
  terminated: string[];
}): CardAnswerDeps {
  return {
    onAction(questionId, selectedOption, userId) {
      sink.actions.push([questionId, selectedOption, userId]);
    },
    sendText(_platformId, text) {
      sink.texts.push(text);
    },
    terminatePoll(pollTimestamp) {
      sink.terminated.push(pollTimestamp);
    },
  };
}

function newSink() {
  return { actions: [] as Array<[string, string, string]>, texts: [] as string[], terminated: [] as string[] };
}

// ── Pure helpers ──

describe('normalizeCardPayload', () => {
  it('accepts the parsed object form and normalizes options', async () => {
    const card = normalizeCardPayload({
      type: 'ask_question',
      questionId: 'q1',
      title: 'Approve?',
      question: 'Deploy to prod?',
      options: ['Yes', { label: 'No', value: 'no' }],
    });
    expect(card?.questionId).toBe('q1');
    expect(card?.options.map((o) => o.value)).toEqual(['Yes', 'no']);
  });

  it('accepts a JSON-string payload', async () => {
    const card = normalizeCardPayload(
      JSON.stringify({ type: 'ask_question', questionId: 'q2', title: 'T', question: 'Q', options: [] }),
    );
    expect(card?.questionId).toBe('q2');
    expect(card?.options).toEqual([]);
  });

  it('rejects non-question payloads, missing ids, and garbage', async () => {
    expect(normalizeCardPayload({ type: 'send_card', title: 'x' })).toBeNull();
    expect(normalizeCardPayload({ type: 'ask_question', title: 'x', question: 'Q', options: [] })).toBeNull();
    expect(normalizeCardPayload('not json')).toBeNull();
    expect(normalizeCardPayload(undefined)).toBeNull();
    expect(normalizeCardPayload(null)).toBeNull();
  });

  it('defaults missing title/question to empty strings', async () => {
    const card = normalizeCardPayload({ type: 'ask_question', questionId: 'q3', options: [] });
    expect(card?.title).toBe('');
    expect(card?.question).toBe('');
  });
});

describe('buildCardText', () => {
  it('renders title, question, and a two-space-joined fallback line in order', async () => {
    const card = normalizeCardPayload({
      type: 'ask_question',
      questionId: 'q1',
      title: 'Approve deploy',
      question: 'Ship v2 now?',
      options: [
        { label: 'Approve', value: 'approve' },
        { label: 'Reject', value: 'reject' },
      ],
    })!;
    expect(buildCardText(card)).toBe(
      ['Approve deploy', '', 'Ship v2 now?', '', 'Or reply with a number: 1. Approve  2. Reject'].join('\n'),
    );
  });

  it('omits the fallback line when there are no options', async () => {
    const card = normalizeCardPayload({
      type: 'ask_question',
      questionId: 'q1',
      title: 'T',
      question: 'Q',
      options: [],
    })!;
    expect(buildCardText(card)).toBe(['T', '', 'Q', ''].join('\n'));
  });

  it('uses option labels (not values) in the fallback line', async () => {
    const card = normalizeCardPayload({
      type: 'ask_question',
      questionId: 'q1',
      title: '',
      question: '',
      options: [
        { label: 'Yes', selectedLabel: 'Yep', value: 'y' },
        { label: 'No', selectedLabel: 'Nah', value: 'n' },
      ],
    })!;
    expect(buildCardText(card)).toContain('1. Yes  2. No');
  });

  it('passes shell-special characters through byte-identical (no textStyle, no escaping)', async () => {
    // A run_on_host card carries an exact shell command. Every character that
    // Signal or a markdown renderer might interpret (*, _, ~, backticks) must
    // arrive exactly as typed — buildCardText never transforms the question.
    const question = 'Run `ls -la *.log` in _tmp_ then rm ~/x ?';
    const card = normalizeCardPayload({
      type: 'ask_question',
      questionId: 'q1',
      title: 'Approve command',
      question,
      options: [
        { label: 'Approve', value: 'approve' },
        { label: 'Reject', value: 'reject' },
      ],
    })!;
    const text = buildCardText(card);
    // The question substring is present, unmodified and unescaped.
    expect(text).toContain(question);
    expect(text.split(question).length - 1).toBe(1);
    // No textStyle structure anywhere — the result is a plain string.
    expect(typeof text).toBe('string');
    expect(text).not.toContain('textStyle');
  });
});

describe('truncateForPoll', () => {
  it('passes short text through untouched', async () => {
    expect(truncateForPoll('hello')).toBe('hello');
  });

  it('truncates to 99 chars + ellipsis past 100', async () => {
    const long = 'a'.repeat(150);
    const out = truncateForPoll(long);
    expect(out.length).toBe(100); // 99 + 1 ellipsis char
    expect(out.endsWith('…')).toBe(true);
    expect(out.slice(0, 99)).toBe('a'.repeat(99));
  });

  it('leaves exactly-100-char text alone', async () => {
    const exact = 'a'.repeat(100);
    expect(truncateForPoll(exact)).toBe(exact);
  });
});

describe('pollOptions', () => {
  it('returns truncated labels for 2–10 options', async () => {
    const card = normalizeCardPayload({
      type: 'ask_question',
      questionId: 'q1',
      title: 'T',
      question: 'Q',
      options: ['a', 'b', 'c'],
    })!;
    expect(pollOptions(card)).toEqual(['a', 'b', 'c']);
  });

  it('returns null for fewer than 2 options', async () => {
    expect(
      pollOptions(
        normalizeCardPayload({ type: 'ask_question', questionId: 'q', title: '', question: '', options: [] })!,
      ),
    ).toBeNull();
    expect(
      pollOptions(
        normalizeCardPayload({ type: 'ask_question', questionId: 'q', title: '', question: '', options: ['only'] })!,
      ),
    ).toBeNull();
  });

  it('returns null for more than 10 options', async () => {
    const card = normalizeCardPayload({
      type: 'ask_question',
      questionId: 'q',
      title: '',
      question: '',
      options: Array.from({ length: 11 }, (_, i) => `o${i}`),
    })!;
    expect(pollOptions(card)).toBeNull();
  });

  it('returns null when any label is empty after truncation', async () => {
    const card = normalizeCardPayload({
      type: 'ask_question',
      questionId: 'q',
      title: '',
      question: '',
      options: ['', 'b'],
    })!;
    expect(pollOptions(card)).toBeNull();
  });
});

describe('pollCreateRequest', () => {
  const card = normalizeCardPayload({
    type: 'ask_question',
    questionId: 'q1',
    title: 'My Title',
    question: 'Q',
    options: ['a', 'b'],
  })!;

  it('builds a DM request with the raw recipient id', async () => {
    const req = pollCreateRequest(card, 'uuid-123');
    expect(req).toEqual({ question: 'My Title', option: ['a', 'b'], noMulti: true, recipient: ['uuid-123'] });
  });

  it('strips the group. prefix for group requests', async () => {
    const req = pollCreateRequest(card, 'group.abc;123');
    expect(req).toEqual({ question: 'My Title', option: ['a', 'b'], noMulti: true, groupId: 'abc;123' });
  });

  it('returns null when the poll is not sendable', async () => {
    const single = normalizeCardPayload({
      type: 'ask_question',
      questionId: 'q',
      title: 'T',
      question: 'Q',
      options: ['only'],
    })!;
    expect(pollCreateRequest(single, 'uuid')).toBeNull();
  });
});

describe('extractPollVote', () => {
  it('accepts a well-formed vote', async () => {
    const vote = extractPollVote({ targetSentTimestamp: 12345, optionIndexes: [0] });
    expect(vote).toEqual({ targetSentTimestamp: 12345, optionIndexes: [0] });
  });

  it('rejects a missing or non-finite timestamp', async () => {
    expect(extractPollVote({ optionIndexes: [0] })).toBeNull();
    expect(extractPollVote({ targetSentTimestamp: NaN, optionIndexes: [0] })).toBeNull();
    expect(extractPollVote({ targetSentTimestamp: '123', optionIndexes: [0] })).toBeNull();
  });

  it('rejects an empty optionIndexes (removed vote)', async () => {
    expect(extractPollVote({ targetSentTimestamp: 1, optionIndexes: [] })).toBeNull();
  });

  it('filters out non-integer and negative indexes', async () => {
    const vote = extractPollVote({ targetSentTimestamp: 1, optionIndexes: [0, -1, 1.5, 2] });
    expect(vote?.optionIndexes).toEqual([0, 2]);
  });

  it('rejects null / non-object input', async () => {
    expect(extractPollVote(null)).toBeNull();
    expect(extractPollVote(undefined)).toBeNull();
    expect(extractPollVote('nope')).toBeNull();
  });
});

// ── DB-backed ──

describe('signal_poll_cards CRUD', () => {
  beforeEach(async () => {
    const db = await initTestDb();
    await runMigrations(db);
  });
  afterEach(() => closeDb());

  it('records, finds, and guards a card', async () => {
    await recordPollCard('111', 'uuid-1', 'q1');
    const row = await findPollCard('111');
    expect(row?.question_id).toBe('q1');
    expect(row?.platform_id).toBe('uuid-1');
    expect(row?.answered_at).toBeNull();

    expect(await markPollCardAnswered('111')).toBe(true);
    expect(await markPollCardAnswered('111')).toBe(false); // once-only guard
    expect((await findPollCard('111'))?.answered_at).not.toBeNull();
  });

  it('is idempotent on duplicate poll timestamps', async () => {
    await recordPollCard('222', 'uuid-1', 'q1');
    await recordPollCard('222', 'uuid-1', 'q1');
    expect(await findPollCard('222')).toBeDefined();
  });

  it('lists pending cards newest-first for a platform', async () => {
    await recordPollCard('100', 'uuid-1', 'q1');
    await recordPollCard('200', 'uuid-1', 'q2');
    await recordPollCard('300', 'uuid-2', 'q3');
    const pending = await pendingPollCardsFor('uuid-1');
    expect(pending).toEqual(['200', '100']);
    expect(await pendingPollCardsFor('uuid-2')).toEqual(['300']);
  });

  it('drops answered cards from the pending list', async () => {
    await recordPollCard('100', 'uuid-1', 'q1');
    await markPollCardAnswered('100');
    expect(await pendingPollCardsFor('uuid-1')).toEqual([]);
  });
});

describe('handlePollVote', () => {
  let sink: ReturnType<typeof newSink>;
  beforeEach(async () => {
    const db = await initTestDb();
    await runMigrations(db);
    await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });
    await createMessagingGroup({
      id: 'mg-1',
      channel_type: 'signal',
      platform_id: 'chan-1',
      name: 'Gen',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    await createSession({
      id: 'sess-1',
      agent_group_id: 'ag-1',
      messaging_group_id: 'mg-1',
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    });
    sink = newSink();
  });
  afterEach(() => closeDb());

  async function seedQuestion(questionId: string, options: NormalizedOption[]) {
    await createPendingQuestion({
      question_id: questionId,
      session_id: 'sess-1',
      message_out_id: 'mo-1',
      platform_id: 'uuid-1',
      channel_type: 'signal',
      thread_id: null,
      title: 'T',
      options,
      created_at: now(),
    });
  }

  it('silently ignores an unknown poll (never reaches the agent)', async () => {
    await handlePollVote({
      vote: { targetSentTimestamp: 999, optionIndexes: [0] },
      userId: 'signal:u1',
      deps: makeDeps(sink),
    });
    expect(sink.actions).toEqual([]);
    expect(sink.texts).toEqual([]);
  });

  it('silently ignores a null vote', async () => {
    await handlePollVote({ vote: null, userId: 'signal:u1', deps: makeDeps(sink) });
    expect(sink.actions).toEqual([]);
  });

  it('dispatches exactly one action for a valid vote', async () => {
    await seedQuestion('q1', [opt('Approve', 'approve'), opt('Reject', 'reject')]);
    await recordPollCard('111', 'uuid-1', 'q1');
    const vote: PollVote = { targetSentTimestamp: 111, optionIndexes: [0] };
    await handlePollVote({ vote, userId: 'signal:u1', deps: makeDeps(sink) });
    expect(sink.actions).toEqual([['q1', 'approve', 'signal:u1']]);
    expect(sink.terminated).toEqual(['111']);
    expect(sink.texts).toEqual(['Answer sent: Approve']);
  });

  it('routes a vote on the older poll to the older card (two pending cards, one chat)', async () => {
    await seedQuestion('q-old', [opt('Approve', 'approve-old'), opt('Reject', 'reject-old')]);
    await seedQuestion('q-new', [opt('Approve', 'approve-new'), opt('Reject', 'reject-new')]);
    await recordPollCard('100', 'uuid-1', 'q-old'); // older poll
    await recordPollCard('200', 'uuid-1', 'q-new'); // newer poll
    // A vote naming the older poll's timestamp must answer the older card,
    // matched by poll timestamp — not by "newest pending card".
    await handlePollVote({
      vote: { targetSentTimestamp: 100, optionIndexes: [0] },
      userId: 'signal:u1',
      deps: makeDeps(sink),
    });
    expect(sink.actions).toEqual([['q-old', 'approve-old', 'signal:u1']]);
    expect(sink.terminated).toEqual(['100']);
    // The newer card is untouched and still open.
    expect((await findPollCard('200'))?.answered_at).toBeNull();
  });

  it('once-only guard: a double tap dispatches one action and replies "Already answered."', async () => {
    await seedQuestion('q1', [opt('Approve'), opt('Reject')]);
    await recordPollCard('111', 'uuid-1', 'q1');
    const vote: PollVote = { targetSentTimestamp: 111, optionIndexes: [0] };
    await handlePollVote({ vote, userId: 'signal:u1', deps: makeDeps(sink) });
    await handlePollVote({ vote, userId: 'signal:u1', deps: makeDeps(sink) });
    expect(sink.actions.length).toBe(1);
    expect(sink.texts).toEqual(['Answer sent: Approve', 'Already answered.']);
  });

  it('replies "That one was already answered." when the card is gone from pending', async () => {
    // No pending_questions row → getAskQuestionRender returns undefined.
    await recordPollCard('222', 'uuid-1', 'gone');
    await handlePollVote({
      vote: { targetSentTimestamp: 222, optionIndexes: [0] },
      userId: 'signal:u1',
      deps: makeDeps(sink),
    });
    expect(sink.actions).toEqual([]);
    expect(sink.texts).toEqual(['That one was already answered.']);
  });

  it('ignores a vote whose every index is out of range (card stays open)', async () => {
    await seedQuestion('q1', [opt('Approve'), opt('Reject')]);
    await recordPollCard('111', 'uuid-1', 'q1');
    await handlePollVote({
      vote: { targetSentTimestamp: 111, optionIndexes: [5] },
      userId: 'signal:u1',
      deps: makeDeps(sink),
    });
    expect(sink.actions).toEqual([]);
    expect((await findPollCard('111'))?.answered_at).toBeNull();
  });

  it('never matches a text-only card — a vote can only answer a real poll', async () => {
    await seedQuestion('q1', [opt('Approve'), opt('Reject')]);
    await recordTextCard('123', 'uuid-1', 'q1');
    await handlePollVote({
      vote: { targetSentTimestamp: 123, optionIndexes: [0] },
      userId: 'signal:u1',
      deps: makeDeps(sink),
    });
    expect(sink.actions).toEqual([]);
    expect(sink.texts).toEqual([]);
    // The text-only card stays open — a stray vote must not consume it.
    expect((await findPollCard('123'))?.answered_at).toBeNull();
  });
});

describe('tryTypedAnswer', () => {
  let sink: ReturnType<typeof newSink>;
  beforeEach(async () => {
    const db = await initTestDb();
    await runMigrations(db);
    await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });
    await createMessagingGroup({
      id: 'mg-1',
      channel_type: 'signal',
      platform_id: 'chan-1',
      name: 'Gen',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    await createSession({
      id: 'sess-1',
      agent_group_id: 'ag-1',
      messaging_group_id: 'mg-1',
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    });
    sink = newSink();
  });
  afterEach(() => closeDb());

  async function seedQuestion(questionId: string, options: NormalizedOption[]) {
    await createPendingQuestion({
      question_id: questionId,
      session_id: 'sess-1',
      message_out_id: 'mo-1',
      platform_id: 'uuid-1',
      channel_type: 'signal',
      thread_id: null,
      title: 'T',
      options,
      created_at: now(),
    });
  }

  it('answers a matching typed reply and dispatches once', async () => {
    await seedQuestion('q1', [opt('Approve'), opt('Reject')]);
    await recordPollCard('111', 'uuid-1', 'q1');
    const consumed = await tryTypedAnswer({
      platformId: 'uuid-1',
      text: '1',
      userId: 'signal:u1',
      deps: makeDeps(sink),
    });
    expect(consumed).toBe(true);
    expect(sink.actions).toEqual([['q1', 'Approve', 'signal:u1']]);
    expect(sink.texts).toEqual(['Answer sent: Approve']);
  });

  it('does not swallow ordinary chat (returns false, no action)', async () => {
    await seedQuestion('q1', [opt('Approve'), opt('Reject')]);
    await recordPollCard('111', 'uuid-1', 'q1');
    const consumed = await tryTypedAnswer({
      platformId: 'uuid-1',
      text: 'what is the weather',
      userId: 'signal:u1',
      deps: makeDeps(sink),
    });
    expect(consumed).toBe(false);
    expect(sink.actions).toEqual([]);
  });

  it('returns false when no card is pending', async () => {
    expect(await tryTypedAnswer({ platformId: 'uuid-1', text: '1', userId: 'signal:u1', deps: makeDeps(sink) })).toBe(
      false,
    );
    expect(sink.actions).toEqual([]);
  });

  it('skips a card whose question is no longer resolvable and keeps looking', async () => {
    // Two cards for the same platform: newest has a dead question, older is live.
    await seedQuestion('q-live', [opt('Approve'), opt('Reject')]);
    await recordPollCard('200', 'uuid-1', 'q-live'); // newest
    await recordPollCard('100', 'uuid-1', 'q-dead'); // older, no pending_questions row
    const consumed = await tryTypedAnswer({
      platformId: 'uuid-1',
      text: '1',
      userId: 'signal:u1',
      deps: makeDeps(sink),
    });
    expect(consumed).toBe(true);
    expect(sink.actions).toEqual([['q-live', 'Approve', 'signal:u1']]);
  });
});

// ── deliver() end-to-end: the real adapter over a fake signal-cli JSON-RPC socket ──

describe('deliver() card fallback (real adapter, fake signal-cli)', () => {
  let server: net.Server;
  const sockets = new Set<net.Socket>();
  let calls: Array<{ method: string; params?: Record<string, unknown>; response?: unknown }>;
  let sendTs: number;
  let pollCreateFails: boolean;
  let adapter: ChannelAdapter;
  let sink: ReturnType<typeof newSink>;

  /** Minimal stand-in for signal-cli's JSON-RPC-over-TCP socket. */
  function startFakeSignalCli(): Promise<number> {
    return new Promise((resolve, reject) => {
      server = net.createServer((sock) => {
        sockets.add(sock);
        sock.on('close', () => {
          sockets.delete(sock);
        });
        sock.on('error', () => {});
        let buf = '';
        sock.on('data', (chunk) => {
          buf += chunk.toString();
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const msg = JSON.parse(trimmed) as { method?: string; params?: Record<string, unknown>; id?: number };
            const entry: { method: string; params?: Record<string, unknown>; response?: unknown } = {
              method: msg.method ?? '',
              params: msg.params,
            };
            calls.push(entry);
            if (msg.id == null) continue; // fire-and-forget — no response expected
            let response: Record<string, unknown>;
            if (msg.method === 'sendPollCreate' && pollCreateFails) {
              response = { jsonrpc: '2.0', id: msg.id, error: { code: -1, message: 'poll create failed' } };
              entry.response = response.error;
            } else if (msg.method === 'send') {
              sendTs += 1;
              response = { jsonrpc: '2.0', id: msg.id, result: { timestamp: sendTs } };
              entry.response = { timestamp: sendTs };
            } else {
              response = { jsonrpc: '2.0', id: msg.id, result: {} };
              entry.response = {};
            }
            sock.write(JSON.stringify(response) + '\n');
          }
        });
      });
      server.listen(Number(process.env.SIGNAL_CLI_TCP_PORT), '127.0.0.1', () =>
        resolve((server.address() as net.AddressInfo).port),
      );
      server.on('error', reject); // EADDRINUSE etc. — fail fast, don't hang
    });
  }

  /** Push a `receive` notification at the adapter, as signal-cli would. */
  function pushReceive(envelope: Record<string, unknown>): void {
    const line = JSON.stringify({ jsonrpc: '2.0', method: 'receive', params: { envelope } }) + '\n';
    for (const sock of sockets) sock.write(line);
  }

  function callsFor(method: string) {
    return calls.filter((c) => c.method === method);
  }

  async function seedQuestion(questionId: string, options: NormalizedOption[]) {
    await createPendingQuestion({
      question_id: questionId,
      session_id: 'sess-1',
      message_out_id: 'mo-1',
      platform_id: 'uuid-1',
      channel_type: 'signal',
      thread_id: null,
      title: 'T',
      options,
      created_at: now(),
    });
  }

  beforeAll(async () => {
    calls = [];
    sendTs = 1000;
    pollCreateFails = false;
    await startFakeSignalCli();
    // Env vars (phone, TCP port) were set by vi.hoisted above, before config.ts
    // evaluated — the signal adapter's factory reads them at import time.
    await import('./signal.js');
    await initChannelAdapters((): ChannelSetup => ({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: (questionId, selectedOption, userId) => {
        sink.actions.push([questionId, selectedOption, userId]);
      },
    }));
    adapter = getChannelAdapterExact('signal')!;
  });

  afterAll(async () => {
    await teardownChannelAdapters();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (savedSignalEnv.phone === undefined) delete process.env.SIGNAL_PHONE_NUMBER;
    else process.env.SIGNAL_PHONE_NUMBER = savedSignalEnv.phone;
    if (savedSignalEnv.port === undefined) delete process.env.SIGNAL_CLI_TCP_PORT;
    else process.env.SIGNAL_CLI_TCP_PORT = savedSignalEnv.port;
  });

  beforeEach(async () => {
    const db = await initTestDb();
    await runMigrations(db);
    await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });
    await createMessagingGroup({
      id: 'mg-1',
      channel_type: 'signal',
      platform_id: 'chan-1',
      name: 'Gen',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    await createSession({
      id: 'sess-1',
      agent_group_id: 'ag-1',
      messaging_group_id: 'mg-1',
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    });
    calls.length = 0;
    sink = newSink();
    pollCreateFails = false;
  });
  afterEach(() => closeDb());

  it('(a) sendPollCreate failure degrades to a recorded text card; a typed "1" answers it, no poll terminated', async () => {
    pollCreateFails = true;
    await seedQuestion('q1', [opt('Approve', 'approve'), opt('Reject', 'reject')]);
    const ret = await adapter.deliver('uuid-1', null, {
      kind: 'chat',
      content: { type: 'ask_question', questionId: 'q1', title: 'T', question: 'Q', options: ['Approve', 'Reject'] },
    });
    // The card text went out, the poll was attempted and failed...
    expect(callsFor('send').length).toBe(1);
    expect(callsFor('sendPollCreate').length).toBe(1);
    // ...and the card is recorded as text-only, keyed by the text timestamp.
    const row = await findPollCard(String(ret));
    expect(row?.kind).toBe('text');
    expect(row?.question_id).toBe('q1');
    expect(row?.platform_id).toBe('uuid-1');
    // A typed "1" arrives as a receive event and dispatches exactly once.
    // Envelope carries the top-level timestamp + source the adapter's dedupe
    // key reads — a real signal-cli envelope always has them.
    pushReceive({
      sourceUuid: 'uuid-1',
      source: '+15550000011',
      timestamp: Date.now(),
      dataMessage: { message: '1', timestamp: Date.now() },
    });
    await vi.waitFor(() => expect(sink.actions.length).toBe(1), { timeout: 5000 });
    expect(sink.actions).toEqual([['q1', 'approve', 'signal:uuid-1']]);
    // No poll was ever terminated — there was none to terminate.
    expect(callsFor('sendPollTerminate')).toEqual([]);
    expect((await findPollCard(String(ret)))?.answered_at).not.toBeNull();
  });

  it('(b) 11 options → no poll attempted; the text-only card still answers a typed "1"', async () => {
    await seedQuestion(
      'q1',
      Array.from({ length: 11 }, (_, i) => opt(`o${i}`, `v${i}`)),
    );
    const ret = await adapter.deliver('uuid-2', null, {
      kind: 'chat',
      content: {
        type: 'ask_question',
        questionId: 'q1',
        title: 'T',
        question: 'Q',
        options: Array.from({ length: 11 }, (_, i) => `o${i}`),
      },
    });
    // sendPollCreate is never attempted for an unsendable option count.
    expect(callsFor('sendPollCreate')).toEqual([]);
    expect(callsFor('send').length).toBe(1);
    const row = await findPollCard(String(ret));
    expect(row?.kind).toBe('text');
    expect(row?.platform_id).toBe('uuid-2');
    pushReceive({
      sourceUuid: 'uuid-2',
      source: '+15550000012',
      timestamp: Date.now(),
      dataMessage: { message: '1', timestamp: Date.now() },
    });
    await vi.waitFor(() => expect(sink.actions.length).toBe(1), { timeout: 5000 });
    expect(sink.actions).toEqual([['q1', 'v0', 'signal:uuid-2']]);
    expect((await findPollCard(String(ret)))?.answered_at).not.toBeNull();
  });
});

describe('signal_poll_cards restart persistence', () => {
  let dir: string;
  let dbPath: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signal-cards-restart-'));
    dbPath = path.join(dir, 'v2.db');
  });
  afterEach(async () => {
    await closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a card written before a restart is found after a fresh init', async () => {
    await initDb(dbPath);
    await runMigrations(getDb());
    await recordPollCard('555', 'uuid-1', 'q1');
    await closeDb(); // simulate process exit

    await initDb(dbPath); // simulate restart
    await runMigrations(getDb()); // idempotent — already-applied migrations are skipped
    const row = await findPollCard('555');
    expect(row?.question_id).toBe('q1');
    expect(row?.platform_id).toBe('uuid-1');
    expect(row?.answered_at).toBeNull();
  });
});
