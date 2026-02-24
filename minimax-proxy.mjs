#!/usr/bin/env node
/**
 * MiniMax OpenAI-Completions Proxy
 *
 * A lightweight HTTP proxy that sits between OpenAI-compatible gateways and MiniMax's API,
 * fixing compatibility issues that cause request failures and invisible thinking blocks.
 *
 * Request fixes:
 *  - "developer" role → "system" (MiniMax doesn't support OpenAI's developer role)
 *  - Strip leading assistant messages (MiniMax requires first non-system message to be "user")
 *  - Coalesce consecutive same-role messages
 *
 * Response transform:
 *  - Extract <think>...</think> from content → reasoning_content field
 *  - Works for both streaming (SSE) and non-streaming responses
 *  - Makes MiniMax M2.5 thinking compatible with OpenAI-style reasoning_content consumers
 *
 * Usage:
 *  node minimax-proxy.mjs                          # defaults: port 18800
 *  PORT=9000 node minimax-proxy.mjs                # custom port
 *  MINIMAX_PROXY_PORT=9000 node minimax-proxy.mjs  # explicit env var
 *
 * Then point your gateway's MiniMax baseUrl at http://127.0.0.1:18800/v1
 *
 * MIT License - https://github.com/openclaw/minimax-openclaw-proxy
 */

import http from 'node:http';
import https from 'node:https';

const LISTEN_PORT = parseInt(process.env.MINIMAX_PROXY_PORT || process.env.PORT || '18800', 10);
const MINIMAX_HOST = 'api.minimax.io';
const MINIMAX_BASE = 'https://api.minimax.io';

// ── Request Fixes ──────────────────────────────────────────────────────────

function fixRequestMessages(body) {
  if (!Array.isArray(body?.messages)) return;

  const fixes = [];

  // Fix 1: "developer" role → "system"
  // OpenAI introduced "developer" as a system message role for o1+. MiniMax rejects it.
  for (const msg of body.messages) {
    if (msg.role === 'developer') {
      msg.role = 'system';
      fixes.push('developer→system');
    }
  }

  // Fix 2: strip leading assistant messages (after any system messages)
  // Many gateways store a session-start acknowledgement as an assistant message.
  // MiniMax requires the first non-system message to be "user" role.
  let firstNonSystem = body.messages.findIndex(m => m.role !== 'system');
  while (firstNonSystem >= 0 && firstNonSystem < body.messages.length && body.messages[firstNonSystem].role === 'assistant') {
    body.messages.splice(firstNonSystem, 1);
    fixes.push('strip-leading-assistant');
    firstNonSystem = body.messages.findIndex(m => m.role !== 'system');
  }

  // Fix 3: coalesce consecutive same-role messages
  // MiniMax may reject conversations with consecutive messages from the same role.
  // SKIP tool messages (each has a unique tool_call_id that must be preserved)
  // SKIP assistant messages that carry tool_calls (merging destroys the tool_calls array)
  for (let i = body.messages.length - 1; i > 0; i--) {
    const cur = body.messages[i];
    const prev = body.messages[i - 1];
    if (cur.role !== prev.role) continue;
    if (cur.role === 'tool' || prev.role === 'tool') continue;
    if (cur.tool_calls || prev.tool_calls) continue;
    const content1 = typeof prev.content === 'string' ? prev.content : JSON.stringify(prev.content);
    const content2 = typeof cur.content === 'string' ? cur.content : JSON.stringify(cur.content);
    prev.content = content1 + '\n\n' + content2;
    body.messages.splice(i, 1);
    fixes.push('coalesce-' + prev.role);
  }

  if (fixes.length > 0) {
    console.error(`[proxy] Request fixes: [${fixes.join(', ')}]. Roles: [${body.messages.map(m => m.role).join(', ')}]`);
  }
}

// ── Response Transform: <think> → reasoning_content ────────────────────────

/**
 * Extract <think>...</think> from the beginning of text content.
 * Returns { thinking, content } where thinking is the extracted reasoning
 * and content is the remaining text.
 */
function extractThinking(text) {
  if (!text || typeof text !== 'string') return { thinking: null, content: text };
  const match = text.match(/^<think>([\s\S]*?)<\/think>\s*/);
  if (!match) return { thinking: null, content: text };
  const thinking = match[1].trim();
  const content = text.slice(match[0].length);
  return { thinking: thinking || null, content };
}

/**
 * Transform a non-streaming response: move <think> tags into reasoning_content.
 */
function transformResponse(body) {
  if (!body?.choices) return body;
  for (const choice of body.choices) {
    if (choice.message?.content) {
      const { thinking, content } = extractThinking(choice.message.content);
      if (thinking) {
        choice.message.reasoning_content = thinking;
        choice.message.content = content;
        console.error(`[proxy] Extracted thinking (${thinking.length} chars) into reasoning_content`);
      }
    }
  }
  return body;
}

/**
 * Create a stateful SSE stream transformer.
 *
 * MiniMax M2.5 sends thinking as inline <think>...</think> within the content
 * delta of SSE chunks. This transformer:
 *  1. Detects the <think> tag at the start of the stream
 *  2. Routes thinking content to delta.reasoning_content
 *  3. After </think>, routes remaining content to delta.content as normal
 */
function createStreamTransformer() {
  let phase = 'detect'; // 'detect' | 'thinking' | 'passthrough'
  let thinkBuf = '';

  return function transformChunk(sseData) {
    let parsed;
    try {
      parsed = JSON.parse(sseData);
    } catch {
      return sseData;
    }

    if (!parsed.choices?.[0]?.delta?.content && parsed.choices?.[0]?.delta?.content !== '') {
      return JSON.stringify(parsed);
    }

    const delta = parsed.choices[0].delta;
    const text = delta.content || '';

    if (phase === 'detect') {
      thinkBuf += text;
      if (thinkBuf.length < 7) {
        delta.content = '';
        return JSON.stringify(parsed);
      }
      if (thinkBuf.startsWith('<think>')) {
        phase = 'thinking';
        thinkBuf = thinkBuf.slice(7);
        const endIdx = thinkBuf.indexOf('</think>');
        if (endIdx >= 0) {
          const thinking = thinkBuf.slice(0, endIdx);
          const remaining = thinkBuf.slice(endIdx + 8).replace(/^\s+/, '');
          phase = 'passthrough';
          delta.reasoning_content = thinking;
          delta.content = remaining;
          console.error(`[proxy] Stream: extracted thinking (${thinking.length} chars)`);
          return JSON.stringify(parsed);
        }
        delta.reasoning_content = thinkBuf;
        delta.content = '';
        thinkBuf = '';
        return JSON.stringify(parsed);
      } else {
        phase = 'passthrough';
        delta.content = thinkBuf;
        thinkBuf = '';
        return JSON.stringify(parsed);
      }
    }

    if (phase === 'thinking') {
      const combined = thinkBuf + text;
      const endIdx = combined.indexOf('</think>');
      if (endIdx >= 0) {
        const thinking = combined.slice(0, endIdx);
        const remaining = combined.slice(endIdx + 8).replace(/^\s+/, '');
        phase = 'passthrough';
        delta.reasoning_content = thinking;
        delta.content = remaining;
        thinkBuf = '';
        console.error(`[proxy] Stream: thinking complete (${thinking.length} chars)`);
        return JSON.stringify(parsed);
      }
      delta.reasoning_content = text;
      delta.content = '';
      return JSON.stringify(parsed);
    }

    // passthrough
    return JSON.stringify(parsed);
  };
}

// ── HTTP Proxy Server ──────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const rawBody = Buffer.concat(chunks);

  let body;
  try {
    body = JSON.parse(rawBody.toString());
    fixRequestMessages(body);
  } catch {
    body = null;
  }

  const isStream = body?.stream === true;
  const outBody = body ? JSON.stringify(body) : rawBody;
  const targetUrl = new URL(req.url, MINIMAX_BASE);

  const headers = { ...req.headers };
  headers.host = MINIMAX_HOST;
  headers['content-length'] = Buffer.byteLength(outBody);
  delete headers['transfer-encoding'];

  const proxyReq = https.request(targetUrl, {
    method: req.method,
    headers,
  }, (proxyRes) => {

    if (proxyRes.statusCode !== 200) {
      res.writeHead(proxyRes.statusCode, proxyRes.headers);
      proxyRes.pipe(res);
      const errChunks = [];
      proxyRes.on('data', c => errChunks.push(c));
      proxyRes.on('end', () => {
        console.error(`[proxy] ${req.method} ${req.url} -> ${proxyRes.statusCode} ${Buffer.concat(errChunks).toString().substring(0, 200)}`);
      });
      return;
    }

    if (isStream) {
      res.writeHead(proxyRes.statusCode, proxyRes.headers);
      const transformer = createStreamTransformer();
      let lineBuf = '';

      proxyRes.on('data', (chunk) => {
        lineBuf += chunk.toString();
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop();

        for (const line of lines) {
          if (line.startsWith('data: ') && !line.includes('[DONE]')) {
            const transformed = transformer(line.slice(6));
            res.write(`data: ${transformed}\n`);
          } else {
            res.write(line + '\n');
          }
        }
      });

      proxyRes.on('end', () => {
        if (lineBuf) {
          if (lineBuf.startsWith('data: ') && !lineBuf.includes('[DONE]')) {
            res.write(`data: ${transformer(lineBuf.slice(6))}\n`);
          } else {
            res.write(lineBuf);
          }
        }
        res.end();
      });

    } else {
      const respChunks = [];
      proxyRes.on('data', c => respChunks.push(c));
      proxyRes.on('end', () => {
        const raw = Buffer.concat(respChunks).toString();
        let respBody;
        try {
          respBody = JSON.parse(raw);
          respBody = transformResponse(respBody);
        } catch {
          res.writeHead(proxyRes.statusCode, proxyRes.headers);
          res.end(raw);
          return;
        }
        const out = JSON.stringify(respBody);
        const respHeaders = { ...proxyRes.headers };
        respHeaders['content-length'] = Buffer.byteLength(out);
        res.writeHead(proxyRes.statusCode, respHeaders);
        res.end(out);
      });
    }
  });

  proxyReq.on('error', (err) => {
    console.error(`[proxy] Request error: ${err.message}`);
    res.writeHead(502);
    res.end(JSON.stringify({ error: { message: `Proxy error: ${err.message}` } }));
  });

  proxyReq.write(outBody);
  proxyReq.end();
});

server.listen(LISTEN_PORT, '127.0.0.1', () => {
  console.error(`[minimax-proxy] Listening on http://127.0.0.1:${LISTEN_PORT}`);
  console.error(`[minimax-proxy] Forwarding to ${MINIMAX_BASE}`);
  console.error(`[minimax-proxy] Response transform: <think> → reasoning_content`);
});
