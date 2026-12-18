Browse every Claude artifact created in your bb threads, grouped by bb project.

## What you get

- An **Artifacts** page in the left sidebar with one collapsible group per bb
  project, each listing its artifacts with title, date, source thread, and a
  link that opens the artifact.
- Search across artifact titles, thread titles, and project names.
- A `bb artifacts-by-project` command for the same list from a terminal.

## How it works

Claude Code reports each artifact a session publishes. The plugin reads that
record from your Claude Code threads' event history, files the artifact under
the thread's project, and keeps a small index in its own storage, refreshed
every five minutes. Nothing leaves your machine and no account or API key is
needed.

Only artifacts made in bb's Claude Code threads appear. Artifacts created in
claude.ai chats outside bb are not included.

## For agents

The bundled skill tells an agent to run `bb artifacts-by-project list` to find
an earlier artifact's link, and `bb artifacts-by-project sync` to pick up a
just-published one.
