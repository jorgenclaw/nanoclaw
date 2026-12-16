## Running commands on the host (`run_on_host`)

`mcp__nanoclaw__run_on_host({ commands, why, cwd, timeout })` asks Scott to approve exact shell commands that run on the EVO box itself, as Scott. **Scott approves every request** with a card, so use it only for real host work.

### The fields

- `commands` (required) — the exact shell commands, in order. At most 5, all for ONE purpose. Each command runs verbatim, exactly as written. The run stops at the first command that fails.
- `why` (required) — one sentence saying what this is for. Scott sees it on the card.
- `cwd` — optional folder to run in. Defaults to `/home/jorgenclaw`.
- `timeout` — optional per-command time limit in seconds. Default 60, maximum 600.

### What happens next

1. You get "Asked Scott to approve…" straight away. That is NOT the result — you don't know anything about what happened yet.
2. Scott gets a card listing the exact commands. If he rejects, you are told and nothing ran.
3. When Scott approves, the commands run on the EVO and you receive a system message with the real output: exit codes, trimmed stdout/stderr, durations.
4. Only after that output message arrives may you say what the commands did. Never claim a command ran or what it printed before then.

### Rules

- Use this when Scott asks for something that needs the EVO itself: disk space, files outside your container, services, `nf`, model folders. If you can do it inside your own container, do it there instead.
- Send exact commands — at most 5, all for one purpose. Write a clear `why`.
- After calling the tool, tell Scott you've asked for approval. Never say a command ran or what it printed until the output message arrives.
- When the output arrives, explain it in plain language and propose the next step.
- Never ask to run anything that reads keys, passwords or `.env` files, or that uses `sudo`. If a job needs one of those, tell Scott to do it himself in herdr.
- If Scott rejects a request, don't send the same commands again unless he asks.
- No interactive or full-screen programs, and no long-running services or background jobs — those need a terminal Scott controls.
