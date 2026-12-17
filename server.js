#!/usr/bin/env node
// Proxy compatible OpenAI -> Claude Code CLI (claude -p). Aucune dépendance.
const http = require('http');
const { spawn } = require('child_process');
const crypto = require('crypto');

const PORT = +(process.env.PORT || 8082);
const HOST = process.env.HOST || '127.0.0.1';
const API_KEY = process.env.API_KEY || ''; // vide = pas d'auth
const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';
const CWD = process.env.CLAUDE_CWD || process.cwd();
// Modèle unique : toute requête est servie par ce modèle, quel que soit le champ "model" envoyé.
const MODEL = process.env.MODEL || 'sonnet';
// Outils de Claude Code : "" = aucun (chat pur). Ex: "Read,Edit,Bash" ou "default" pour tous.
const TOOLS = process.env.CLAUDE_TOOLS ?? '';

const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};
const err = (res, code, msg) => send(res, code, { error: { message: msg, type: 'invalid_request_error' } });

const textOf = (c) =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.text || '').join('') : '';

function buildPrompt(messages) {
  const system = messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => textOf(m.content)).join('\n\n');
  const convo = messages.filter((m) => m.role !== 'system' && m.role !== 'developer');
  const prompt = convo.length === 1 && convo[0].role === 'user'
    ? textOf(convo[0].content)
    : convo.map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${textOf(m.content)}`).join('\n\n') + '\n\nAssistant:';
  return { system, prompt };
}

function runClaude(body, { stream }) {
  const { system, prompt } = buildPrompt(body.messages);
  const args = ['-p', '--output-format', stream ? 'stream-json' : 'json', '--model', MODEL, '--no-session-persistence'];
  if (stream) args.push('--verbose', '--include-partial-messages');
  if (TOOLS !== 'default') args.push('--tools', TOOLS);
  if (TOOLS === 'default') {
    if (system) args.push('--append-system-prompt', system);
  } else {
    // Chat pur : on remplace le prompt "agent de code" par celui du client.
    args.push('--system-prompt', system || 'You are a helpful assistant. Answer directly and concisely in the language of the user.',
      '--setting-sources', '', '--disable-slash-commands', '--strict-mcp-config');
  }
  const child = spawn(CLAUDE_BIN, args, { cwd: CWD, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' } });
  child.stdin.end(prompt);
  return child;
}

async function chat(req, res, body) {
  if (!Array.isArray(body.messages) || !body.messages.length) return err(res, 400, 'messages requis');
  const id = 'chatcmpl-' + crypto.randomUUID();
  const created = Math.floor(Date.now() / 1000);
  const model = MODEL;
  console.log(`[${id}] stream=${!!body.stream} messages=${body.messages.length} keys=${Object.keys(body).join(',')}`);
  const child = runClaude(body, { stream: !!body.stream });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  child.on('error', (e) => console.error(`[${id}] spawn error:`, e.message));
  child.on('close', (code) => console.log(`[${id}] claude exit=${code}${stderr ? ' stderr=' + stderr.trim().slice(0, 500) : ''}`));
  res.on('close', () => child.exitCode === null && child.kill());

  if (!body.stream) {
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('close', (code) => {
      let j;
      try { j = JSON.parse(out); } catch { return send(res, 500, { error: { message: `claude a échoué (code ${code}): ${stderr || out}` } }); }
      if (j.is_error) return send(res, 500, { error: { message: String(j.result) } });
      const u = j.usage || {};
      const pt = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      send(res, 200, {
        id, object: 'chat.completion', created, model,
        choices: [{ index: 0, message: { role: 'assistant', content: j.result }, finish_reason: 'stop' }],
        usage: { prompt_tokens: pt, completion_tokens: u.output_tokens || 0, total_tokens: pt + (u.output_tokens || 0) },
      });
    });
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const chunk = (delta, finish = null) =>
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  chunk({ role: 'assistant', content: '' });
  let buf = '', sawDelta = false;
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      const e = ev.event;
      if (ev.type === 'stream_event' && e?.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
        sawDelta = true; chunk({ content: e.delta.text });
      } else if (ev.type === 'result' && !sawDelta && ev.result) { sawDelta = true; chunk({ content: ev.is_error ? `[erreur claude: ${ev.result}]` : ev.result }); }
    }
  });
  child.on('close', (code) => {
    if (code !== 0 && !sawDelta) chunk({ content: `[erreur claude: ${stderr.trim()}]` });
    chunk({}, 'stop');
    res.end('data: [DONE]\n\n');
  });
}

http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.writeHead(204).end();
  if (API_KEY && req.headers.authorization !== `Bearer ${API_KEY}`) return err(res, 401, 'clé API invalide');
  const path = req.url.split('?')[0].replace(/\/+$/, '');
  if (req.method === 'GET' && path === '/v1/models')
    return send(res, 200, { object: 'list', data: [MODEL].map((id) => ({ id, object: 'model', created: 0, owned_by: 'anthropic' })) });
  if (req.method === 'GET' && (path === '' || path === '/health')) return send(res, 200, { status: 'ok' });
  if (req.method === 'POST' && path === '/v1/chat/completions') {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      let body; try { body = JSON.parse(raw); } catch { return err(res, 400, 'JSON invalide'); }
      chat(req, res, body).catch((e) => !res.headersSent && err(res, 500, String(e)));
    });
    return;
  }
  err(res, 404, 'route inconnue');
}).listen(PORT, HOST, () => console.log(`Claude Code proxy: http://${HOST}:${PORT}/v1`));
