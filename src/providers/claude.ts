/**
 * Host-side container config for the `claude` provider.
 *
 * Two jobs:
 *
 * 1. Pass CLAUDE_CODE_AUTO_COMPACT_WINDOW through — the agent-runner reads it
 *    from the container env, which the host builds from scratch. Operator's
 *    value from service env, else `.env` (which the host does not load into
 *    process.env).
 * 2. Fork-local: route Anthropic traffic through the native credential proxy
 *    (OAuth-aware). See the block below — it must live in the provider
 *    registration, not in global composition: ANTHROPIC_BASE_URL is a generic
 *    override that EVERY model SDK reads, so it may only ever be set for the
 *    claude provider.
 */
import { CREDENTIAL_PROXY_PORT } from '../config.js';
import { detectAuthMode } from '../credential-proxy.js';
import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import { registerProviderContainerConfig } from './provider-container-registry.js';

const KEY = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';

registerProviderContainerConfig('claude', (ctx) => {
  const env: Record<string, string> = {};

  const value = ctx.hostEnv[KEY]?.trim() || readEnvFile([KEY])[KEY]?.trim();
  if (value) {
    if (!/^[1-9]\d*$/.test(value)) {
      log.warn(`Ignoring ${KEY}: expected a positive integer token count`, { value });
    } else {
      env[KEY] = value;
    }
  }

  // Anthropic goes through the native credential proxy (OAuth-aware), not a
  // generic HTTPS proxy.
  //
  // IMPORTANT: Claude OAuth tokens (sk-ant-oat01-...) don't work through a
  // simple HTTPS CONNECT proxy — they require the Claude Agent SDK's specific
  // auth flow, which our native credential proxy implements. NO_PROXY excludes
  // api.anthropic.com so the Claude Agent SDK's requests go directly to our
  // proxy instead of any gateway/HTTPS_PROXY in the chain.
  // `host.docker.internal` resolves via the driver's default (non-lockdown)
  // bridge-networking --add-host mapping — no per-platform IP rewrite needed.
  //
  // `host.docker.internal` itself must ALSO be in NO_PROXY: ANTHROPIC_BASE_URL
  // points there (not at api.anthropic.com), so without this exclusion the
  // SDK's request still goes out via a gateway's HTTPS_PROXY instead of
  // bypassing it. A gateway container then tries to forward the request to
  // host.docker.internal from inside its own container, where that name
  // doesn't resolve (no host-gateway mapping there) — every Claude-provider
  // call fails with a DNS error, retried forever (found 2026-07-26 debugging
  // a stuck agent that could never produce a reply).
  //
  // Claude-provider only, and that is why this lives in the provider
  // registration: OpenCode (and any other non-Claude provider) reads
  // ANTHROPIC_BASE_URL itself as a generic override for ALL model calls when
  // present, regardless of the configured provider/baseURL — so injecting it
  // unconditionally silently breaks every non-Claude provider's requests by
  // routing them into this Claude-only proxy (confirmed 2026-07-23: OpenCode's
  // "ollama" provider calls were going to this proxy port instead of Ollama).
  //
  // The placeholder values pass validateSpec's credential-VALUE check: it is
  // the NAME that would trip the spec env lane (contributedEnv skips the name
  // check but refuses credential-shaped values — 'placeholder' is not one).
  // Real credential material never rides env lanes; the proxy reads it from
  // the host side by reference.
  env.ANTHROPIC_BASE_URL = `http://host.docker.internal:${CREDENTIAL_PROXY_PORT}`;
  env.NO_PROXY = 'api.anthropic.com,localhost,127.0.0.1,host.docker.internal';
  env.no_proxy = 'api.anthropic.com,localhost,127.0.0.1,host.docker.internal';
  if (detectAuthMode() === 'api-key') {
    env.ANTHROPIC_API_KEY = 'placeholder';
  } else {
    env.CLAUDE_CODE_OAUTH_TOKEN = 'placeholder-oauth-token';
  }

  return { env };
});
