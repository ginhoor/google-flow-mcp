# AGENTS

`google-flow-mcp` is a zero-dependency Node.js (>=22.5, built-in `WebSocket` + `node:sqlite`) local MCP server and isolated Chrome `--app` background worker for `https://flow.google.com/` (Google Flow).

## 1. Runtime Isolation & Safety Boundaries

1. **Out-of-repo runtime state**: All runtime state lives strictly in `~/Library/Application Support/Google Flow Worker/` (`chrome-profile/`, `downloads/`, `previews/`, `queue.sqlite`, `settings.json`, `chrome.log`). Never commit profiles, cookies, SQLite databases, logs, or generated media.
2. **Never touch the user's daily Chrome**: Manage only the dedicated `--user-data-dir` instance bound to loopback `127.0.0.1:9224`. Shutdown must use CDP `Browser.close` on that socket only; never use `killall` or fuzzy Chrome process matching.
3. **Never bypass authentication or anti-bot gates**: Never read cookies from daily Chrome, never attempt to bypass sign-in, 2FA, reCAPTCHA, or "unusual activity" prompts. On any verification state, return `blocked` and let the user handle it directly in the visible Flow window.
4. **Credit protection & conservative pacing**: Enforce `max_credits` before submission and keep serial cooldown pacing enabled.
5. **Privacy hygiene**: Never commit personal usernames, real emails, local absolute home paths, private project names, or internal hostnames anywhere in code, tests, scripts, or docs.

## 2. Local Verification

```sh
sh -n scripts/install.sh scripts/install-app-shortcut.sh scripts/launch-flow.sh
node --test tests/*.test.mjs
```
