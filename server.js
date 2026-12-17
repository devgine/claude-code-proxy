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

const toolsOf = (body) => (Array.isArray(body.tools) ? body.tools.map((t) => t.function || t).filter((f) => f && f.name) : []);

function toolInstructions(tools) {
  const list = tools.map((f) => `- ${f.name}: ${f.description || ''}\n  parameters: ${JSON.stringify(f.parameters || {})}`).join('\n');
  return `\n\nYou can call tools. Available tools:\n${list}\n\n` +
    'To call one or more tools, reply with ONLY a JSON object, no prose and no code fence, exactly in this shape: ' +
    '{"tool_calls":[{"name":"<tool name>","arguments":{...}}]}\n' +
    'Only call tools from the list above; everything else (skills, memory, files) is not available to you except through those tools.\n' +
    'If no tool is needed, or once you have the tool results you need, reply with the final answer as plain text. Never invent tool results.';
}

function buildPrompt(messages, tools) {
  let system = messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => textOf(m.content)).join('\n\n');
  if (tools.length) system += toolInstructions(tools);
  const convo = messages.filter((m) => m.role !== 'system' && m.role !== 'developer');
  const names = {};
  for (const m of convo) for (const c of m.tool_calls || []) names[c.id] = c.function?.name;
  const line = (m) => {
    if (m.role === 'tool') return `Tool result (${names[m.tool_call_id] || m.name || 'tool'}): ${textOf(m.content)}`;
    if (m.role === 'assistant') {
      const calls = (m.tool_calls || []).map((c) => `[called tool ${c.function?.name} with arguments ${c.function?.arguments}]`).join('\n');
      return `Assistant: ${[textOf(m.content), calls].filter(Boolean).join('\n')}`;
    }
    return `User: ${textOf(m.content)}`;
  };
  const prompt = convo.length === 1 && convo[0].role === 'user'
    ? textOf(convo[0].content)
    : convo.map(line).join('\n\n') + '\n\nAssistant:';
  return { system, prompt };
}

const mkCall = (index, name, args) => ({ index, id: 'call_' + crypto.randomBytes(8).toString('hex'), type: 'function',
  function: { name, arguments: JSON.stringify(args || {}) } });

// Extrait les tool_calls d'une réponse de Claude. Deux formats acceptés :
//  - JSON : {"tool_calls":[{"name":..,"arguments":{..}}]}
//  - XML natif : <invoke name="x"><parameter name="k">v</parameter></invoke> (avec éventuel texte avant)
// Retourne { content, calls } ; calls vide = réponse normale.
function parseToolCalls(text, tools) {
  const known = (n) => tools.find((f) => f.name === n);
  text = String(text);
  // 1) XML
  const calls = [];
  const re = /<invoke\s+name="([^"]+)"\s*>([\s\S]*?)<\/invoke>/g;
  let m;
  while ((m = re.exec(text))) {
    const f = known(m[1]); if (!f) continue;
    const props = f.parameters?.properties || {};
    const args = {};
    for (const p of m[2].matchAll(/<parameter\s+name="([^"]+)"\s*>([\s\S]*?)<\/parameter>/g)) {
      let v = p[2].replace(/^\n|\n$/g, '');
      if (props[p[1]]?.type && props[p[1]].type !== 'string') { try { v = JSON.parse(v); } catch {} }
      args[p[1]] = v;
    }
    calls.push(mkCall(calls.length, f.name, args));
  }
  if (calls.length) {
    const before = text.slice(0, text.indexOf('<invoke')).replace(/<\/?[\w:-]*(function_calls|tool_calls)[^>]*>/g, '').trim();
    return { content: before || null, calls };
  }
  // 2) JSON
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  if (t.startsWith('{')) {
    let j; try { j = JSON.parse(t); } catch { j = null; }
    const js = (j?.tool_calls || []).filter((c) => known(c.name)).map((c, i) => mkCall(i, c.name, c.arguments));
    if (js.length) return { content: null, calls: js };
  }
  return { content: text, calls: [] };
}

function runClaude(body, { stream }) {
  const { system, prompt } = buildPrompt(body.messages, toolsOf(body));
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
  const tools = toolsOf(body);
  const stream = !!body.stream, buffered = tools.length > 0; // avec des outils, on doit lire toute la réponse avant d'émettre
  const child = runClaude(body, { stream: stream && !buffered });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  child.on('error', (e) => console.error(`[${id}] spawn error:`, e.message));
  child.on('close', (code) => console.log(`[${id}] claude exit=${code}${stderr ? ' stderr=' + stderr.trim().slice(0, 500) : ''}`));
  res.on('close', () => child.exitCode === null && child.kill());

  let ping;
  if (stream && buffered) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
    ping = setInterval(() => res.write(': keep-alive\n\n'), 5000);
    res.on('close', () => clearInterval(ping));
  }
  if (!stream || buffered) {
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('close', (code) => {
      clearInterval(ping);
      const ck = (delta, finish = null, extra = {}) =>
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
      const fail = (m) => {
        if (!stream) return send(res, 500, { error: { message: m } });
        ck({ content: `[erreur claude: ${m}]` }); ck({}, 'stop'); res.end('data: [DONE]\n\n');
      };
      let j;
      try { j = JSON.parse(out); } catch { return fail(`code ${code}: ${stderr || out}`); }
      if (j.is_error) return fail(String(j.result));
      const u = j.usage || {};
      const pt = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      const usage = { prompt_tokens: pt, completion_tokens: u.output_tokens || 0, total_tokens: pt + (u.output_tokens || 0) };
      const parsed = tools.length ? parseToolCalls(j.result, tools) : { content: j.result, calls: [] };
      const toolCalls = parsed.calls.length ? parsed.calls : null;
      console.log(`[${id}] reply: ${toolCalls ? 'tool_calls=' + toolCalls.map((c) => c.function.name) : 'text ' + String(j.result).length + ' chars: ' + JSON.stringify(String(j.result).slice(0, 300))}`);
      if (!stream) {
        const message = toolCalls ? { role: 'assistant', content: parsed.content, tool_calls: toolCalls.map(({ index, ...c }) => c) } : { role: 'assistant', content: j.result };
        return send(res, 200, { id, object: 'chat.completion', created, model, choices: [{ index: 0, message, finish_reason: toolCalls ? 'tool_calls' : 'stop' }], usage });
      }
      if (toolCalls && parsed.content) ck({ content: parsed.content });
      ck(toolCalls ? { tool_calls: toolCalls } : { content: j.result });
      ck({}, toolCalls ? 'tool_calls' : 'stop');
      if (body.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage })}\n\n`);
      res.end('data: [DONE]\n\n');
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
