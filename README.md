# minimax-openclaw-proxy

A lightweight HTTP proxy that makes MiniMax M2.5 fully compatible with OpenAI-compatible gateways (OpenClaw, LiteLLM, etc.) — including **thinking/reasoning blocks**.

## The Problem

MiniMax's OpenAI-compatible endpoint (`api.minimax.io/v1`) has three compatibility issues that break most gateways:

1. **Strict role ordering** — MiniMax requires the first non-system message to be `user`. Many gateways store session-start messages as `assistant`, causing `"incorrect role information"` errors.

2. **No `developer` role** — OpenAI introduced `developer` as an alias for `system` in the o1+ API. MiniMax rejects it with `"invalid role: developer"`.

3. **Inline thinking** — MiniMax M2.5 puts reasoning in `<think>...</think>` tags **inside the content field**, not in a separate `reasoning_content` field like OpenAI's o1/o3. Gateways expecting `reasoning_content` see empty thinking blocks.

## The Fix

This proxy sits between your gateway and MiniMax, transparently fixing all three issues:

```
Gateway ──→ minimax-proxy (localhost:18800) ──→ api.minimax.io
         fixes requests                    transforms responses
         on the way out                    on the way back
```

**Request fixes:**
- `developer` role → `system`
- Strips leading `assistant` messages after system prompt
- Coalesces consecutive same-role messages

**Response transform:**
- Extracts `<think>...</think>` from content
- Moves it to `reasoning_content` field (OpenAI-compatible)
- Works for both streaming (SSE) and non-streaming responses

## Quick Start

```bash
# Run directly
node minimax-proxy.mjs

# Custom port
PORT=9000 node minimax-proxy.mjs

# Then point your gateway at the proxy instead of MiniMax directly:
# Before: https://api.minimax.io/v1
# After:  http://127.0.0.1:18800/v1
```

## OpenClaw Setup

In your `openclaw.json`:

```json
{
  "models": {
    "providers": {
      "minimax": {
        "baseUrl": "http://127.0.0.1:18800/v1",
        "apiKey": "${MINIMAX_API_KEY}",
        "api": "openai-completions",
        "models": [{
          "id": "MiniMax-M2.5",
          "name": "MiniMax M2.5",
          "reasoning": true,
          "contextWindow": 200000,
          "maxTokens": 8192,
          "cost": {
            "input": 300,
            "output": 1200,
            "cacheRead": 30,
            "cacheWrite": 375
          }
        }]
      }
    }
  },
  "agents": {
    "defaults": {
      "thinkingDefault": "low"
    }
  }
}
```

Then in Telegram, use `/think low` to make thinking visible.

## Run as a Daemon (macOS)

```bash
# Install the launchd plist
cp com.minimax-proxy.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.minimax-proxy.plist

# Check logs
tail -f /tmp/minimax-proxy.log

# Restart after changes
launchctl kickstart -k gui/$(id -u)/com.minimax-proxy
```

## Run as a Systemd Service (Linux)

```bash
sudo cp minimax-proxy.service /etc/systemd/system/
sudo systemctl enable --now minimax-proxy

# Check logs
journalctl -u minimax-proxy -f
```

## How It Works

### Request Transform

```
Gateway sends:                    Proxy forwards:
┌─────────────────────────┐      ┌─────────────────────────┐
│ developer: "Be helpful" │  →   │ system: "Be helpful"    │
│ assistant: "Session ok" │      │ user: "What is 2+2?"    │
│ user: "What is 2+2?"   │      └─────────────────────────┘
└─────────────────────────┘
```

### Response Transform

```
MiniMax returns:                  Proxy delivers:
┌─────────────────────────┐      ┌──────────────────────────────┐
│ content: "<think>       │  →   │ reasoning_content: "Simple   │
│   Simple addition...    │      │   addition..."               │
│ </think>                │      │ content: "2 + 2 = 4"        │
│ 2 + 2 = 4"             │      └──────────────────────────────┘
└─────────────────────────┘
```

Works for both streaming (SSE) and non-streaming responses. The streaming transformer uses a state machine to detect `<think>` tags across chunk boundaries.

## Requirements

- Node.js 18+ (uses ES modules)
- No dependencies — stdlib only

## License

MIT
