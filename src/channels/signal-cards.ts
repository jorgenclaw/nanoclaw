/**
 * Approval cards for Signal.
 *
 * Signal has no button cards, so an `ask_question` approval is delivered as a
 * plain-text card (title, full question, one typed-answer fallback line)
 * followed by a native poll (sendPollCreate) when the option count allows.
 * Votes arrive as `dataMessage.pollVote` envelopes — they carry no text, so
 * the adapter must handle them before the textless-message drop. A typed
 * reply ("1", "approve") is the fallback answer path.
 *
 * Every delivered card gets exactly one `signal_poll_cards` row (migration
 * `signal-polls`), keyed by a Signal message timestamp: kind='poll' rows hold
 * the sendPollCreate response's `timestamp` (every incoming vote names that
 * same value as `targetSentTimestamp`); kind='text' rows — cards delivered
 * without a native poll — hold the last text chunk's timestamp as a stable
 * idempotency key. The row maps key → (platform_id, question_id) so an answer
 * reaches exactly one card — across a host restart too. `answered_at` is the
 * once-only guard: it is stamped BEFORE `onAction` fires, so a double tap or
 * a changed vote dispatches at most one answer. Only kind='poll' rows have a
 * poll to terminate on answer; text-only cards are answered by typed reply
 * alone (a poll vote can never name one — there is no poll).
 *
 * Wire shapes are verified against signal-cli v0.14.5 source:
 *   sendPollCreate    {question, option[], noMulti, recipient|groupId}
 *   sendPollTerminate {pollTimestamp, recipient|groupId}
 *   received vote      {author?, authorNumber?, authorUuid?,
 *                       targetSentTimestamp, optionIndexes, voteCount}
 */

import { getDb } from '../db/connection.js';
import { getAskQuestionRender } from '../db/sessions.js';
import { log } from '../log.js';
import type { AskQuestionPayload, NormalizedOption } from './ask-question.js';
import { normalizeOptions } from './ask-question.js';
import { matchAnswer } from './matrix-cards.js';

/** The `dataMessage.pollVote` shape signal-cli emits for a poll vote. */
export interface SignalPollVote {
  /** Deprecated legacy id (phone number); prefer authorUuid/authorNumber. */
  author?: string;
  authorNumber?: string;
  authorUuid?: string;
  /** Local timestamp of the poll message — the join key into signal_poll_cards. */
  targetSentTimestamp?: number;
  /** Indices the voter selected; empty when the voter removed their vote. */
  optionIndexes?: number[];
  /** The voter's own vote counter — informational, not used for the guard. */
  voteCount?: number;
}

/** A validated incoming vote. */
export interface PollVote {
  targetSentTimestamp: number;
  optionIndexes: number[];
}

/** How a delivered card was sent: native poll, or plain text only. */
export type CardKind = 'poll' | 'text';

/** One row of `signal_poll_cards`. `poll_timestamp` is the kind-specific key:
 *  the poll's Signal timestamp for kind='poll', the last text chunk's
 *  timestamp for kind='text'. */
export interface PollCardRow {
  poll_timestamp: string;
  kind: CardKind;
  platform_id: string;
  question_id: string;
  created_at: string;
  answered_at: string | null;
}

/**
 * Normalize an outbound `ask_question` payload for Signal. Accepts the parsed
 * object or its JSON-string form; returns null for anything that is not a
 * question card with a usable id. Options run through the shared normalizer,
 * so bare-string options become full {label, selectedLabel, value} records.
 */
export function normalizeCardPayload(raw: unknown): AskQuestionPayload | null {
  let obj: unknown = raw;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
      // eslint-disable-next-line no-catch-all/no-catch-all -- a non-JSON string is not a card; null is the contract
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object') return null;
  const c = obj as Record<string, unknown>;
  if (c.type !== 'ask_question') return null;
  if (typeof c.questionId !== 'string' || !c.questionId) return null;
  const options = Array.isArray(c.options) ? normalizeOptions(c.options as never) : [];
  return {
    type: 'ask_question',
    questionId: c.questionId,
    title: typeof c.title === 'string' ? c.title : '',
    question: typeof c.question === 'string' ? c.question : '',
    options,
  };
}

/**
 * The plain-text card: title, full question, then ONE fallback line listing
 * every option in order (entries joined by two spaces). No Signal textStyle
 * markup — plain text only. The fallback line is omitted when there are no
 * options; the question itself is always sent in full (unlike the poll).
 */
export function buildCardText(card: AskQuestionPayload): string {
  const lines: string[] = [];
  if (card.title) lines.push(card.title, '');
  if (card.question) lines.push(card.question, '');
  if (card.options.length > 0) {
    const entries = card.options.map((o, i) => `${i + 1}. ${o.label}`).join('  ');
    lines.push(`Or reply with a number: ${entries}`);
  }
  return lines.join('\n');
}

/**
 * signal-cli caps poll option length at 100 chars (SendPollCreateCommand);
 * there is no client-enforced poll-question limit, so the question is capped
 * the same way as a conservative, documented choice.
 */
export function truncateForPoll(text: string): string {
  return text.length > 100 ? `${text.slice(0, 99)}…` : text;
}

/**
 * Poll option labels, or null when a poll is not sendable: signal-cli requires
 * 2–10 options, each 1–100 chars and non-empty. The text card still carries
 * the full option list either way (typed fallback keeps working).
 */
export function pollOptions(card: AskQuestionPayload): string[] | null {
  if (card.options.length < 2 || card.options.length > 10) return null;
  const labels = card.options.map((o) => truncateForPoll(o.label));
  if (labels.some((l) => !l)) return null;
  return labels;
}

export interface PollCreateRequest {
  question: string;
  option: string[];
  noMulti: true;
  /** DM: raw sender id (uuid or phone number). */
  recipient?: [string];
  /** Group: bare group id (the `group.` prefix is stripped). */
  groupId?: string;
}

/**
 * sendPollCreate params minus `account` (the adapter adds it). DM platformIds
 * are raw uuid/number; group platformIds are `group.<id>`.
 */
export function pollCreateRequest(card: AskQuestionPayload, platformId: string): PollCreateRequest | null {
  const option = pollOptions(card);
  if (!option) return null;
  const question = truncateForPoll(card.title);
  if (platformId.startsWith('group.')) {
    return { question, option, noMulti: true, groupId: platformId.slice('group.'.length) };
  }
  return { question, option, noMulti: true, recipient: [platformId] };
}

/**
 * Validate an incoming poll vote. Returns null for anything unusable: a missing
 * or non-finite `targetSentTimestamp`, or an empty `optionIndexes` (the voter
 * removed their vote). Unknown polls are filtered downstream, silently.
 */
export function extractPollVote(vote: unknown): PollVote | null {
  if (!vote || typeof vote !== 'object') return null;
  const v = vote as { targetSentTimestamp?: unknown; optionIndexes?: unknown };
  const ts = v.targetSentTimestamp;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return null;
  const optionIndexes = Array.isArray(v.optionIndexes)
    ? v.optionIndexes.filter((i): i is number => typeof i === 'number' && Number.isInteger(i) && i >= 0)
    : [];
  if (optionIndexes.length === 0) return null;
  return { targetSentTimestamp: ts, optionIndexes };
}

async function insertCard(kind: CardKind, key: string, platformId: string, questionId: string): Promise<void> {
  await getDb().run(
    `INSERT OR IGNORE INTO signal_poll_cards (poll_timestamp, kind, platform_id, question_id, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    key,
    kind,
    platformId,
    questionId,
    new Date().toISOString(),
  );
}

/** Record that the adapter delivered a card as a native poll. Idempotent. */
export async function recordPollCard(pollTimestamp: string, platformId: string, questionId: string): Promise<void> {
  await insertCard('poll', pollTimestamp, platformId, questionId);
}

/** Record that a card was delivered as plain text only — the poll was not
 *  sendable (option count outside 2–10) or sendPollCreate failed. Keyed by the
 *  last delivered text chunk's Signal timestamp: a stable idempotency key, so
 *  a delivery retry that re-sends the same chunk collapses via INSERT OR
 *  IGNORE instead of duplicating the pending row. */
export async function recordTextCard(textTimestamp: string, platformId: string, questionId: string): Promise<void> {
  await insertCard('text', textTimestamp, platformId, questionId);
}

export async function findPollCard(pollTimestamp: string): Promise<PollCardRow | undefined> {
  return getDb().get<PollCardRow>('SELECT * FROM signal_poll_cards WHERE poll_timestamp = ?', pollTimestamp);
}

/**
 * The once-only guard: stamp `answered_at` iff the card is still unanswered.
 * Returns true for the single caller that won the race; every later caller
 * (double tap, changed vote) gets false and must not dispatch.
 */
export async function markPollCardAnswered(pollTimestamp: string): Promise<boolean> {
  const result = await getDb().run(
    'UPDATE signal_poll_cards SET answered_at = ? WHERE poll_timestamp = ? AND answered_at IS NULL',
    new Date().toISOString(),
    pollTimestamp,
  );
  return result.changes > 0;
}

/** Unanswered card timestamps for one chat, newest first. */
export async function pendingPollCardsFor(platformId: string): Promise<string[]> {
  const rows = await getDb().all<{ poll_timestamp: string }>(
    `SELECT poll_timestamp FROM signal_poll_cards
     WHERE platform_id = ? AND answered_at IS NULL
     ORDER BY created_at DESC, poll_timestamp DESC`,
    platformId,
  );
  return rows.map((r) => r.poll_timestamp);
}

/** Side effects the dispatch paths need; the adapter supplies them. */
export interface CardAnswerDeps {
  onAction(questionId: string, selectedOption: string, userId: string): void;
  sendText(platformId: string, text: string): void;
  terminatePoll(pollTimestamp: string, platformId: string): void;
}

async function answerCard(
  row: PollCardRow,
  option: NormalizedOption,
  userId: string,
  deps: CardAnswerDeps,
): Promise<void> {
  // The guard fires BEFORE onAction: at most one answer is ever dispatched,
  // even if two votes race or a changed vote arrives after the first.
  if (!(await markPollCardAnswered(row.poll_timestamp))) {
    deps.sendText(row.platform_id, 'Already answered.');
    return;
  }
  log.info('Signal: question answered', { questionId: row.question_id, answer: option.selectedLabel, userId });
  deps.onAction(row.question_id, option.value, userId);
  if (row.kind === 'poll') deps.terminatePoll(row.poll_timestamp, row.platform_id);
  deps.sendText(row.platform_id, `Answer sent: ${option.selectedLabel}`);
}

function mapVoteOption(indexes: number[], options: NormalizedOption[]): NormalizedOption | null {
  for (const i of indexes) {
    if (i >= 0 && i < options.length) return options[i]!;
  }
  return null;
}

/**
 * Dispatch an incoming poll vote. Unknown polls (timestamp not in
 * signal_poll_cards) are ignored silently and NEVER routed to the agent; a
 * text-only card can never match a vote (there is no poll to vote on), so
 * kind='text' rows are ignored here too; a card whose question was resolved
 * elsewhere gets a terminal reply; a valid first vote dispatches exactly one
 * answer.
 */
export async function handlePollVote(input: {
  vote: PollVote | null;
  userId: string;
  deps: CardAnswerDeps;
}): Promise<void> {
  const { vote, userId, deps } = input;
  if (!vote) return;
  const row = await findPollCard(String(vote.targetSentTimestamp));
  if (!row || row.kind !== 'poll') return;
  const render = await getAskQuestionRender(row.question_id);
  if (!render) {
    deps.sendText(row.platform_id, 'That one was already answered.');
    return;
  }
  const option = mapVoteOption(vote.optionIndexes, render.options);
  if (!option) return; // every selected index out of range — ignore, card stays open
  await answerCard(row, option, userId, deps);
}

/**
 * Typed-answer fallback: a short reply that matches an option of the newest
 * still-pending card in this chat answers it through the same dispatch a poll
 * vote takes. Mirrors the Matrix behavior — only the newest card with a live
 * render decides; a non-match is ordinary chat (returns false, routes normally).
 */
export async function tryTypedAnswer(input: {
  platformId: string;
  text: string;
  userId: string;
  deps: CardAnswerDeps;
}): Promise<boolean> {
  const tsList = await pendingPollCardsFor(input.platformId);
  for (const ts of tsList) {
    const row = await findPollCard(ts);
    if (!row) continue;
    const render = await getAskQuestionRender(row.question_id);
    if (!render) continue; // question resolved elsewhere — skip, like Matrix's pending filter
    const option = matchAnswer(input.text, render.options);
    if (!option) return false; // a card is open, but this is just chat
    await answerCard(row, option, input.userId, input.deps);
    return true;
  }
  return false;
}
