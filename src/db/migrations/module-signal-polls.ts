import type { Migration } from './index.js';

/**
 * `signal_poll_cards` — one row per approval card the Signal adapter delivered.
 * Every delivered card gets exactly one row, so a text-only card (poll not
 * sendable, or sendPollCreate failed) stays answerable by typed reply:
 *
 *   kind='poll' — the card went out as a native poll (`sendPollCreate`).
 *     `poll_timestamp` holds the poll's Signal timestamp; a returning vote
 *     names that same value as `targetSentTimestamp`.
 *   kind='text' — the card is plain text only. `poll_timestamp` holds the
 *     last delivered text chunk's Signal timestamp, used purely as a stable
 *     idempotency key (a delivery retry re-delivers the same chunk timestamp,
 *     and INSERT OR IGNORE collapses the duplicate).
 *
 * The row maps the key back to the questionId so an answer reaches exactly one
 * card — after a host restart too. `answered_at` is the once-only guard: it is
 * stamped BEFORE `onAction` fires, so a double tap or a changed vote can
 * dispatch at most one answer. Only kind='poll' rows terminate a poll on
 * answer; text rows have nothing to terminate.
 *
 * Owned by the Signal adapter (src/channels/signal-cards.ts). The table is
 * only read/written when the signal channel is wired; the migration is
 * registered unconditionally so it exists for any install.
 */
export const moduleSignalPolls: Migration = {
  version: 4,
  name: 'signal-polls',
  up: async (db) => {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS signal_poll_cards (
        poll_timestamp TEXT PRIMARY KEY,
        kind            TEXT NOT NULL,
        platform_id     TEXT NOT NULL,
        question_id     TEXT NOT NULL,
        created_at      TEXT NOT NULL,
        answered_at     TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_signal_poll_cards_platform
        ON signal_poll_cards(platform_id, answered_at);
    `);
  },
};
