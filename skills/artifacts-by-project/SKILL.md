---
name: artifacts-by-project
description: List the Claude artifacts created in bb threads, grouped by bb project, with `bb artifacts-by-project`. Use when the user asks which artifacts exist, wants a link to an earlier artifact, or asks what was published in a project.
---

# Artifacts by project

The plugin indexes the artifacts Claude Code sessions publish (read from each
thread's `session_metadata` events) and files them under the thread's bb project.

- `bb artifacts-by-project list [--project <id>] [--json]` — artifacts grouped by project, newest first.
- `bb artifacts-by-project sync [--full] [--json]` — rescan threads now. The index also refreshes every five minutes; `--full` rereads every thread from the start.

Only artifacts from Claude Code threads on this bb are included. Run `sync` before
`list` if an artifact was published in the last few minutes.
