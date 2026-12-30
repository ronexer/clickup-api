# ClickUp API plugin for Claude Code

Lets Claude Code use the ClickUp public API with your own token, instead of the ClickUp MCP connector and its 24-hour call limit.

## Install

Needs [Node.js](https://nodejs.org) 18 or later. In Claude Code:

```text
/plugin marketplace add ronexertemp/clickup-api
/plugin install clickup-api@ronexer
```

## Add your token

1. In [ClickUp Settings → Apps](https://app.clickup.com/settings/apps), create an API token. It starts with `pk_`.
2. In Claude Code, run `/plugin configure clickup-api@ronexer` and paste the token there.
3. Run `/reload-plugins`, then ask: "Test my ClickUp connection."

A token already saved in `~/.config/clickup/token` is used if you leave the option empty.

The token gives the same access as your ClickUp account. Never paste it into a Claude chat, a message or a repo.

## What it adds

- `clickup_get`: reads from ClickUp
- `clickup_write`: creates, changes or deletes. Claude is told to get your approval first
- Instructions that make Claude prefer these tools in every project, so there is nothing to save to memory

Claude Code keeps the token in its credential store and passes it only to the plugin's local server, which sends it only to `api.clickup.com`. It does not appear in the chat.

## Limits

- Works where Claude Code runs on your computer. Chat on claude.ai cannot run the local server.
- Cannot upload files to ClickUp.

## Test

```bash
node --test
```
