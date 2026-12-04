# session-id

A row above the prompt in Claude Code: `session 21c115c7 [ copy ]`.

- The text is the first 8 characters of the session id.
- **copy** puts the whole id on the clipboard and shows a toast with it. When the copy does not work, the toast says why and still shows the id.
- The id is read on every draw, so it follows a `/clear` or a resume.
- The row is hidden while Claude Code shows its survey there.

Use the id with `claude --resume <id>`, or to find the transcript: `~/.claude/projects/*/<id>.jsonl`.

## Install

```
/plugin install session-id@marek-plugins
```

## How it works

One hooks module, `hooks/register.tsx`: a `ui.render` hook on the `AbovePrompt` component. It needs no state, no commands and no settings.

## Tests

```bash
claude plugin test plugins/session-id
claude plugin validate plugins/session-id
```
