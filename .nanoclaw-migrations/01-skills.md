# Skills — wholesale port + deprecation decisions

## How skills are sourced in NanoClaw v2

Most skills in `.claude/skills/` are *upstream-mirrored* — they live on `upstream/skill/<name>` branches and get installed via the appropriate install workflow (`/init`, `/setup`, the user-facing skill install commands). Scott's history shows **no formal skill-branch merges** (only one merge commit total, an upstream/main sync) — meaning these were either copied-without-merge or installed via an install-skill workflow that copies files.

For the migration's Upgrade phase: the worktree starts from clean `upstream/main`, which already contains the skill INFRASTRUCTURE (`.claude/skills/` directory + the standard install skills like `/setup`, `/init-first-agent`, etc.). What we need to port is:
1. **Skills that don't exist in upstream** (custom user-authored)
2. **Modifications to upstream skills** (if any — none flagged in this audit)

## Custom user-authored skills (wholesale port)

These don't exist on `upstream/skill/*` branches — they live only in Scott's local `.claude/skills/`. Copy wholesale:

| Skill | Files | LOC | Active | Action |
|---|---|---|---|---|
| `x-integration` | 34 | 3,842 | YES | **Copy `.claude/skills/x-integration/` wholesale.** This is the v2 X integration with 24 Playwright-based tools. Includes lib/ (chrome-detect, config, extract, locators), scripts/ (24 action scripts), agent.ts, host.ts, SKILL.md. |
| `agent-inbox` (was `quad-inbox`) | 1 | 82 | YES | Copy `.claude/skills/agent-inbox/SKILL.md` |
| `agent-inbox-status` (was `quad-inbox-status`) | 1 | 41 | YES | Copy `.claude/skills/agent-inbox-status/SKILL.md` |
| `test-pr` | 1 | 180 | YES | Copy `.claude/skills/test-pr/SKILL.md` |
| `update` | 2 | 255 | YES | Copy `.claude/skills/update/` wholesale |

## Drop (deprecated, do NOT port)

| Skill | Reason |
|---|---|
| `get-qodo-rules` | Last touched Feb 28, 2026. Superseded by current tooling. Drop. |
| `qodo-pr-resolver` | v0.3.0 (incomplete), last touched Feb 28. Drop. |

## Corrections found during the 2026-07-22 upgrade

The audit above missed 3 skills that exist on SOURCE but not on bare `upstream/main`:
- `claw` — genuinely custom (upstream has no CLI-install skill of this name), wholesale-ported.
- `add-parallel` — active skill (Parallel AI integration), wholesale-ported.
- `convert-to-apple-container` — likely a leftover from before upstream moved Apple Container support to a skill branch; harmless to keep (just a skill file, no runtime cost), ported for optionality even though this install runs Docker on Linux, not Apple Container.

Also: the `update` skill this guide said to wholesale-port turned out to be **broken** — its `fetch-upstream.sh` depends on a `skills-engine/constants.ts` file that doesn't exist anywhere in this codebase (confirmed by attempting to run it during the 2026-07-22 `/update` invocation, before switching to `/update-nanoclaw`). **Not ported** — `update-nanoclaw` and `migrate-nanoclaw`, which upstream ships natively, cover the same need and actually work.

## Application steps in worktree

```bash
# From the upgrade-worktree
WORKTREE=/home/jorgenclaw/NanoClaw/.upgrade-worktree
SOURCE=/home/jorgenclaw/NanoClaw

mkdir -p "$WORKTREE/.claude/skills/"

# Custom skills wholesale
for skill in x-integration agent-inbox agent-inbox-status test-pr update; do
  cp -r "$SOURCE/.claude/skills/$skill" "$WORKTREE/.claude/skills/"
done

# (Skip get-qodo-rules and qodo-pr-resolver — deprecated)

# Verify
ls "$WORKTREE/.claude/skills/" | grep -E "x-integration|agent-inbox|test-pr|update"
```

## Inter-skill / install-time dependencies

- `x-integration` requires `pnpm` to spawn `tsx` for the Playwright scripts. Already in NanoClaw v2's standard tooling.
- `x-integration/scripts/setup.ts` runs interactive Playwright auth — Scott will need to re-run this once post-migration to refresh the browser profile (data lives in `data/x-browser-profile/`, which is preserved by the migration's data-dir-protection rule).
- `agent-inbox` and `agent-inbox-status` rely on the `groups/main/agent-inbox/` directory existing (renamed from `quad-inbox` 2026-12-17; `groups/main/quad-inbox` is a compatibility symlink). Already preserved.
- `test-pr` uses `git worktree` — no special setup needed.
- `update` is a wrapper around upstream-merge logic; verify the script paths after migration.

## What the upstream worktree should already have

Don't re-port these — they should be present from upstream/main:
- `add-*` skills (channel installs: discord, slack, telegram, signal, etc.)
- `init-*` skills (init, init-first-agent, init-onecli)
- `manage-channels`, `manage-mounts`
- `setup`, `customize`, `debug`
- `migrate-from-openclaw`, `migrate-nanoclaw`, `update-nanoclaw`
- `claw` (CLI tool install)

If any of these are missing from upstream/main after the worktree checkout, that's a sign of upstream divergence — flag for Scott.
