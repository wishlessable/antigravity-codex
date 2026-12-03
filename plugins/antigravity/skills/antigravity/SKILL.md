---
name: antigravity
description: Delegate coding, investigation, or independent review to Google Antigravity (agy). Use when the user explicitly asks to involve Antigravity as a subagent or to follow up on an existing Antigravity task.
---

Use the Antigravity MCP tools to delegate. Pass the absolute path to the current project or the intended worktree as `cwd`. Give Antigravity a bounded task, relevant paths, and acceptance criteria. Include only the context needed for the task.

- Use `delegate` with `mode: "review"` for investigation, review, and second opinions. Use `mode: "edit"` only when the user authorizes Antigravity to modify files. Coordinate changes so Codex and Antigravity do not edit the same files concurrently.
- Keep the returned `job_id`. Call `wait` in up to 25-second intervals until the task finishes. Codex may work on independent parts while it runs.
- To continue the conversation, call `delegate` again with `follow_up_to` set to the latest successful job ID for that conversation and use the same directory. Set the new turn's mode based on the user's authorization.
- To stop a task, call `cancel` and check its terminal state with `wait` if it is still stopping.
- Review the response and any diagnostics. For edits, inspect the actual diff and run relevant checks in Codex before reporting completion.
