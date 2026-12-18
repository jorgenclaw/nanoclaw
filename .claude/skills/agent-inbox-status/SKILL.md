---
name: agent-inbox-status
description: List and triage all pending files in the agent inbox (groups/main/agent-inbox/), including deferred tasks and reports, without executing anything.
user_invocable: true
---

# Agent Inbox Status

Show the full state of the agent inbox without executing anything.

## Steps

### 1. Active tasks

List all `.md` files in `groups/main/agent-inbox/` (excluding `responses/` and `deferred/`). For each file, show:
- File name
- First heading or first line as description
- If the file is `rework-<topic>-round-N.md`, mark it `REWORK round N` — these are the highest priority; group them by topic when presenting

If empty, say "No active tasks."

### 2. Deferred tasks

List all `.md` files in `groups/main/agent-inbox/deferred/`. For each file, show:
- File name
- First heading or first line as description

If empty, say "No deferred tasks."

### 3. Response reports

List all `.md` files directly in `groups/main/agent-inbox/responses/` (not `archive/`). For each file, show:
- File name
- First heading or first line as description
- Days since last modified, and its `**Status:**` line if it has one
- Whether it is `awaiting review` — a builder report (`report-<topic>.md` or any non-`review-*` report) is awaiting review until a matching `review-<topic>.md` exists for it in `responses/` or `responses/archive/`

Mark a report `stale` if it was last modified 14+ days ago and its Status does not start with Blocked, Deferred, or Open (the sweep rule from step 8 of `/agent-inbox`).

If empty, say "No pending reports."

### 4. Verdicts & rework

List all `review-*.md` files directly in `groups/main/agent-inbox/responses/` (not `archive/`). For each file, show:
- File name
- Its `**Verdict:**` line (first line under the title) — PASS or FAIL with the reason

Rework awareness: group `rework-<topic>-round-N.md` files in the active inbox by topic and count the rounds per topic. Flag any topic whose highest round is ≥ 3 with "reviewer looping — worth a human look."

If there are no reviews or rework files, say so.

### 5. Summary

Present the counts: "X active, Y deferred, Z reports (S stale, R awaiting review), V verdicts pending, W reworked topics (L looping), A archived." A = `.md` files in `responses/archive/` (0 if the folder doesn't exist).

If any reports are stale, offer to archive them. This skill is read-only, so only move them if the user agrees: `mkdir -p groups/main/agent-inbox/responses/archive`, then `mv` the stale reports into it.

If the user wants to move a task between active and deferred, do it with a simple `mv` command.
