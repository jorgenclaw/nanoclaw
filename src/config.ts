import os from 'os';
import path from 'path';

import { readEnvFile } from './env.js';
import { getContainerImageBase, getDefaultContainerImage, getInstallSlug } from './install-slug.js';
import { isValidTimezone } from './timezone.js';

// Read config values from .env (falls back to process.env).
const envConfig = readEnvFile([
  'ASSISTANT_NAME',
  'ASSISTANT_HAS_OWN_NUMBER',
  'ONECLI_URL',
  'ONECLI_API_KEY',
  'TZ',
  'DEFAULT_AGENT_PROVIDER',
  'CONTAINER_CPU_LIMIT',
  'CONTAINER_MEMORY_LIMIT',
  'NANOCLAW_EGRESS_LOCKDOWN',
  'NANOCLAW_EGRESS_NETWORK',
  'ONECLI_GATEWAY_CONTAINER',
  'ONECLI_GATEWAY_URL',
  'PASSPORT_TIER2_ENFORCE',
  'PASSPORT_GATED_HOSTS',
  'SIGNAL_PHONE_NUMBER',
  'SIGNAL_CLI_TCP_HOST',
  'SIGNAL_CLI_TCP_PORT',
  'WATCH_AUTH_TOKEN',
  'WATCH_HTTP_PORT',
  'WATCH_HTTP_BIND',
  'WATCH_JID',
  'WATCH_GROUP_FOLDER',
  'WATCH_SYNC_TIMEOUT_MS',
  'WATCH_SIGNAL_MIRROR_JID',
  'WN_BINARY_PATH',
  'WN_SOCKET_PATH',
  'WN_ACCOUNT_PUBKEY',
  'NOSTR_SIGNER_SOCKET',
  'NOSTR_DM_RELAYS',
  'NOSTR_DM_ALLOWLIST',
  'CREDENTIAL_PROXY_PORT',
  'SECURITY_POLICY_PATH',
  'MCP_SERVER_ENABLED',
  'WHISPER_BIN',
  'WHISPER_MODEL',
  'A2A_MAX_HOPS',
]);

/**
 * @deprecated WhatsApp adapter copies now read the ASSISTANT_NAME .env key
 * directly. Re-export retained one release for stale adapter copies
 * (origin/channels whatsapp.ts:42 imports it); scheduled for deletion.
 */
export const ASSISTANT_NAME = process.env.ASSISTANT_NAME || envConfig.ASSISTANT_NAME || 'Andy';

// Instance-wide default agent provider for newly created groups. `claude` (the
// built-in provider) when unset, so existing installs are unaffected on upgrade.
// Applied only at group-creation time (stamped onto the config row) — never in
// provider resolution — so existing groups are never retroactively flipped.
// Per-group `ncl groups config update --provider` still overrides it.
export const DEFAULT_AGENT_PROVIDER = (
  process.env.DEFAULT_AGENT_PROVIDER ||
  envConfig.DEFAULT_AGENT_PROVIDER ||
  'claude'
).toLowerCase();

/**
 * @deprecated WhatsApp adapter copies now read the ASSISTANT_HAS_OWN_NUMBER
 * .env key directly. Re-export retained one release for stale adapter copies
 * (origin/channels whatsapp.ts:42 imports it); scheduled for deletion.
 */
export const ASSISTANT_HAS_OWN_NUMBER =
  (process.env.ASSISTANT_HAS_OWN_NUMBER || envConfig.ASSISTANT_HAS_OWN_NUMBER) === 'true';

// Absolute paths needed for container mounts
export const PROJECT_ROOT = process.cwd();
export const HOME_DIR = process.env.HOME || os.homedir();

// Mount security: allowlist stored OUTSIDE project root, never mounted into containers
export const MOUNT_ALLOWLIST_PATH = path.join(HOME_DIR, '.config', 'nanoclaw', 'mount-allowlist.json');
export const SENDER_ALLOWLIST_PATH = path.join(HOME_DIR, '.config', 'nanoclaw', 'sender-allowlist.json');
export const STORE_DIR = path.resolve(PROJECT_ROOT, 'store');
export const GROUPS_DIR = path.resolve(PROJECT_ROOT, 'groups');
export const DATA_DIR = path.resolve(PROJECT_ROOT, 'data');
// Local agent-template library. Committed but ships empty (+ README). Resolved
// once at load. Override to another LOCAL path via NANOCLAW_TEMPLATES_DIR; never
// a remote URL, never an ncl flag, never runtime-mutable.
export const TEMPLATES_DIR = process.env.NANOCLAW_TEMPLATES_DIR
  ? path.resolve(process.env.NANOCLAW_TEMPLATES_DIR)
  : path.resolve(PROJECT_ROOT, 'templates');

// Per-checkout image tag so two installs on the same host don't share
// `nanoclaw-agent:latest` and clobber each other on rebuild.
export const CONTAINER_IMAGE_BASE = process.env.CONTAINER_IMAGE_BASE || getContainerImageBase(PROJECT_ROOT);
export const CONTAINER_IMAGE = process.env.CONTAINER_IMAGE || getDefaultContainerImage(PROJECT_ROOT);
// Install slug — stamped onto every spawned container via --label so
// cleanupOrphans only reaps containers from this install, not peers.
export const INSTALL_SLUG = getInstallSlug(PROJECT_ROOT);
export const CONTAINER_INSTALL_LABEL = `nanoclaw-install=${INSTALL_SLUG}`;
export const ONECLI_URL = process.env.ONECLI_URL || envConfig.ONECLI_URL;
export const ONECLI_API_KEY = process.env.ONECLI_API_KEY || envConfig.ONECLI_API_KEY;
// Per-container resource caps, passed through to `docker run`. Default empty =
// no flag added = today's unbounded behavior (don't OOM existing OSS workloads).
// Operators opt in: CONTAINER_CPU_LIMIT=2, CONTAINER_MEMORY_LIMIT=8g.
// Agent-to-agent hop limit. An agent may send to another agent only while it
// has received fewer than this many consecutive agent messages since the last
// non-agent input (a human/channel message or a scheduled task). Stops two
// agents that each reply to every message from ping-ponging forever and
// pinning the model. 0 disables the limit.
export const A2A_MAX_HOPS = (() => {
  const raw = process.env.A2A_MAX_HOPS || envConfig.A2A_MAX_HOPS;
  const n = raw === undefined || raw === '' ? 10 : Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 10;
})();

export const CONTAINER_CPU_LIMIT = process.env.CONTAINER_CPU_LIMIT || envConfig.CONTAINER_CPU_LIMIT || '';
export const CONTAINER_MEMORY_LIMIT = process.env.CONTAINER_MEMORY_LIMIT || envConfig.CONTAINER_MEMORY_LIMIT || '';

// The OneCLI SDK auto-resolves the gateway via GET /api/gateway-url, which returns
// "http://localhost:10255". That bind is unreachable from the host process — the proxy listens only
// on the docker-bridge IP (172.17.0.1:10255), so the approval long-poll silently connection-refuses
// forever and manual-approval never fires. We override with the same host we already reach the OneCLI
// control plane on, port 10255. Override explicitly via ONECLI_GATEWAY_URL if the gateway moves.
function deriveGatewayUrl(controlUrl: string | undefined): string | undefined {
  if (!controlUrl) return undefined;
  try {
    const u = new URL(controlUrl);
    u.port = '10255';
    return u.origin;
  } catch {
    return undefined;
  }
}
export const ONECLI_GATEWAY_URL =
  process.env.ONECLI_GATEWAY_URL || envConfig.ONECLI_GATEWAY_URL || deriveGatewayUrl(ONECLI_URL);

// Passport Tier-2 backstop (see src/modules/approvals/passport/). Default OFF = shadow mode: log what
// the gate WOULD decide, deny nothing. Flip to 'true' only after the shadow logs look right — that's
// when a credentialed call to a gated host without a redeemable token actually gets denied.
export const PASSPORT_TIER2_ENFORCE =
  (process.env.PASSPORT_TIER2_ENFORCE || envConfig.PASSPORT_TIER2_ENFORCE) === 'true';
// Comma-separated hosts that REQUIRE a valid Passport action-id token (e.g. 'api.github.com'). A held
// call to one of these with no/invalid token is the deny target under enforcement. Empty = no host is
// token-required (Tier-2 still handles any token-bearing call, but denies nothing on absence).
export const PASSPORT_GATED_HOSTS = (process.env.PASSPORT_GATED_HOSTS || envConfig.PASSPORT_GATED_HOSTS || '')
  .split(',')
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);
// NOTE: MAX_MESSAGES_PER_PROMPT / IDLE_TIMEOUT / MAX_CONCURRENT_CONTAINERS / buildTriggerPattern /
// DEFAULT_TRIGGER / getTriggerPattern existed in the pre-upgrade fork's config.ts but are dropped here —
// confirmed unused by any file in this port (grep across src/ turned up nothing referencing them by
// name). maxMessagesPerPrompt is now a per-group container_configs DB field (see container-config.ts);
// trigger matching moved to the channel-defaults / engage_mode system (see channels/channel-defaults.ts);
// idle detection is now inline sweep logic in host-sweep.ts.

// Egress lockdown — force all agent traffic through the OneCLI gateway on a
// no-internet Docker network. Off by default; consumed by src/egress-lockdown.ts.
export const EGRESS_LOCKDOWN = (process.env.NANOCLAW_EGRESS_LOCKDOWN || envConfig.NANOCLAW_EGRESS_LOCKDOWN) === 'true';
export const EGRESS_NETWORK =
  process.env.NANOCLAW_EGRESS_NETWORK || envConfig.NANOCLAW_EGRESS_NETWORK || 'nanoclaw-egress';
export const ONECLI_GATEWAY_CONTAINER =
  process.env.ONECLI_GATEWAY_CONTAINER || envConfig.ONECLI_GATEWAY_CONTAINER || 'onecli';

// Timezone for scheduled tasks, message formatting, etc.
// Validates each candidate is a real IANA identifier before accepting.
function resolveConfigTimezone(): string {
  const candidates = [process.env.TZ, envConfig.TZ, Intl.DateTimeFormat().resolvedOptions().timeZone];
  for (const tz of candidates) {
    if (tz && isValidTimezone(tz)) return tz;
  }
  return 'UTC';
}
export const TIMEZONE = resolveConfigTimezone();

// --- Custom channel config ---

// Signal (TCP JSON-RPC to signal-cli daemon)
export const SIGNAL_PHONE_NUMBER = process.env.SIGNAL_PHONE_NUMBER || envConfig.SIGNAL_PHONE_NUMBER || '';
export const SIGNAL_CLI_TCP_HOST = process.env.SIGNAL_CLI_TCP_HOST || envConfig.SIGNAL_CLI_TCP_HOST || '127.0.0.1';
export const SIGNAL_CLI_TCP_PORT = parseInt(
  process.env.SIGNAL_CLI_TCP_PORT || envConfig.SIGNAL_CLI_TCP_PORT || '7583',
  10,
);

// Watch (T-Watch S3 HTTP server)
export const WATCH_AUTH_TOKEN = process.env.WATCH_AUTH_TOKEN || envConfig.WATCH_AUTH_TOKEN || '';
export const WATCH_HTTP_PORT = parseInt(process.env.WATCH_HTTP_PORT || envConfig.WATCH_HTTP_PORT || '3000', 10);
export const WATCH_HTTP_BIND = process.env.WATCH_HTTP_BIND || envConfig.WATCH_HTTP_BIND || '0.0.0.0';
export const WATCH_JID = process.env.WATCH_JID || envConfig.WATCH_JID || 'watch:device';
export const WATCH_GROUP_FOLDER = process.env.WATCH_GROUP_FOLDER || envConfig.WATCH_GROUP_FOLDER || 'watch';
export const WATCH_SYNC_TIMEOUT_MS = parseInt(
  process.env.WATCH_SYNC_TIMEOUT_MS || envConfig.WATCH_SYNC_TIMEOUT_MS || '45000',
  10,
);
export const WATCH_SIGNAL_MIRROR_JID = process.env.WATCH_SIGNAL_MIRROR_JID || envConfig.WATCH_SIGNAL_MIRROR_JID || '';
export const WATCH_FIRMWARE_DIR =
  process.env.WATCH_FIRMWARE_DIR || envConfig.WATCH_FIRMWARE_DIR || path.join(DATA_DIR, 'watch-firmware');

// White Noise (Nostr/MLS encrypted messaging)
export const WN_BINARY_PATH =
  process.env.WN_BINARY_PATH || envConfig.WN_BINARY_PATH || path.join(HOME_DIR, '.local', 'bin', 'wn');
export const WN_SOCKET_PATH =
  process.env.WN_SOCKET_PATH ||
  envConfig.WN_SOCKET_PATH ||
  path.join(HOME_DIR, '.local', 'share', 'whitenoise-cli', 'release', 'wnd.sock');
export const WN_ACCOUNT_PUBKEY = process.env.WN_ACCOUNT_PUBKEY || envConfig.WN_ACCOUNT_PUBKEY || '';

// Nostr DM (NIP-17)
export const NOSTR_SIGNER_SOCKET =
  process.env.NOSTR_SIGNER_SOCKET || envConfig.NOSTR_SIGNER_SOCKET || '/run/nostr/signer.sock';
export const NOSTR_DM_RELAYS = (
  process.env.NOSTR_DM_RELAYS ||
  envConfig.NOSTR_DM_RELAYS ||
  'wss://relay.damus.io,wss://nos.lol,wss://relay.primal.net'
).split(',');
export const NOSTR_DM_ALLOWLIST = new Set(
  (process.env.NOSTR_DM_ALLOWLIST || envConfig.NOSTR_DM_ALLOWLIST || '').split(',').filter(Boolean),
);

// MCP Server
export const MCP_SERVER_ENABLED = (process.env.MCP_SERVER_ENABLED || envConfig.MCP_SERVER_ENABLED) === 'true';

// Security Policy
export const SECURITY_POLICY_PATH =
  process.env.SECURITY_POLICY_PATH ||
  envConfig.SECURITY_POLICY_PATH ||
  path.join(HOME_DIR, '.config', 'nanoclaw', 'security-policy.json');

// Credential Proxy
export const CREDENTIAL_PROXY_PORT = parseInt(
  process.env.CREDENTIAL_PROXY_PORT || envConfig.CREDENTIAL_PROXY_PORT || '3001',
  10,
);

// Local Whisper transcription
export const WHISPER_BIN =
  process.env.WHISPER_BIN ?? envConfig.WHISPER_BIN ?? path.join(HOME_DIR, '.local', 'bin', 'whisper-cli');
export const WHISPER_MODEL =
  process.env.WHISPER_MODEL ??
  envConfig.WHISPER_MODEL ??
  path.join(HOME_DIR, '.local', 'share', 'whisper', 'models', 'ggml-base.en.bin');
