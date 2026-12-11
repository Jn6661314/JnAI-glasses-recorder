/**
 * JnAI 云端 AI 代理
 * 部署在保留域名下，用 WorkBuddy 免密钥大模型 SDK + 免费 STT，提供语义化 AI 接口。
 * APK 原生层直接 HTTP 请求本服务，绕开本地 WebView 的 Origin 校验。
 *
 * 接口：
 *   POST /api/ai          { system, user }              通用文本生成
 *   POST /api/summarize   { text }                      总结
 *   POST /api/polish      { text }                      润色/精修
 *   POST /api/qa          { text, question }            基于转写问答
 *   POST /api/transcribe  { url | b64, engine?, key? }  云端语音转写（带缓存）
 *   GET  /api/transcribe?key=...                        查转写缓存
 *   GET  /api/health
 */
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { createWorkBuddyCloud } = require('@tencent-ai/workbuddy-cloud-sdk');

// ---------- 本地 ASR 子进程（Python + sherpa-onnx SenseVoice，纯 CPU，不耗免费额度）----------
const ASR_PORT = parseInt(process.env.ASR_PORT || '9797', 10);
let asrProc = null;
function findPython() {
  if (process.env.PYTHON_BIN) return process.env.PYTHON_BIN;
  const { execSync } = require('child_process');
  for (const c of ['python3', 'python', '/usr/bin/python3', '/usr/local/bin/python3']) {
    try { execSync(c + ' -c "print(1)"', { stdio: 'ignore', timeout: 5000 }); return c; }
    catch (e) {}
  }
  return 'python3';
}
function startAsr() {
  try {
    const py = findPython();
    asrProc = spawn(py, [require('path').join(__dirname, 'asr_server.py')], {
      env: { ...process.env, ASR_PORT: String(ASR_PORT) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    asrProc.stdout.on('data', d => process.stdout.write('[asr] ' + d));
    asrProc.stderr.on('data', d => process.stdout.write('[asr-err] ' + d));
    asrProc.on('exit', () => { asrProc = null; });
    console.log('ASR subprocess started');
  } catch (e) { console.log('ASR subprocess failed: ' + e); }
}
startAsr();

/** 调用本地 ASR：pcm16le 裸数据，返回文字；失败返回 null */
function localAsr(pcmBuf, timeoutMs = 180000) {
  return new Promise((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1', port: ASR_PORT, path: '/',
      method: 'POST',
      headers: { 'Content-Type': 'audio/pcm', 'Content-Length': pcmBuf.length },
      timeout: timeoutMs,
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const o = JSON.parse(data);
          resolve(o && o.ok && o.text ? o.text.trim() : null);
        } catch (e) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(pcmBuf);
    req.end();
  });
}

/** 调用本地 ASR 的流式接口：识别 + 分角色，返回 {text, speaker}；失败返回 null */
function localAsrStream(pcmBuf, session, startMs, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1', port: ASR_PORT,
      path: '/asr_stream?session=' + encodeURIComponent(session || 'default')
            + '&start_ms=' + Math.round(startMs || 0),
      method: 'POST',
      headers: { 'Content-Type': 'audio/pcm', 'Content-Length': pcmBuf.length },
      timeout: timeoutMs,
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const o = JSON.parse(data);
          resolve(o && o.ok ? {
            text: (o.text || '').trim(), speaker: Number(o.speaker) || 0,
            start_ms: Number(o.start_ms) || 0, end_ms: Number(o.end_ms) || 0
          } : null);
        } catch (e) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(pcmBuf);
    req.end();
  });
}

/** WAV -> 裸 PCM16LE（去掉 RIFF 头，取 data 块） */
function wavToPcm(buf) {
  try {
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return null;
    let pos = 12;
    while (pos + 8 <= buf.length) {
      const id = buf.toString('ascii', pos, pos + 4);
      const len = buf.readUInt32LE(pos + 4);
      const body = pos + 8;
      if (body + len > buf.length) break;
      if (id === 'data') return buf.slice(body, body + len);
      pos = body + len + (len & 1);
    }
  } catch (e) {}
  return null;
}

const ENDPOINT = process.env.CLOUD_ENDPOINT || '';  // 必填：你的云服务 endpoint
const PUBLISHABLE_KEY = process.env.CLOUD_PUBLISHABLE_KEY || '';  // 必填：你的 publishableKey

if (!ENDPOINT || !PUBLISHABLE_KEY) {
  console.error('缺少环境变量 CLOUD_ENDPOINT / CLOUD_PUBLISHABLE_KEY。请先开通 WorkBuddy 云服务并在管理面板获取 publicConfig。');
  process.exit(1);
}
const cloud = createWorkBuddyCloud({
  endpoint: ENDPOINT,
  publishableKey: PUBLISHABLE_KEY,
});

const PORT = process.env.PORT || 3000;

// ---------- LLM ----------
let cachedModels = null;
let modelsFetchedAt = 0;
async function getModel() {
  const now = Date.now();
  if (cachedModels && now - modelsFetchedAt < 5 * 60 * 1000) {
    const m = cachedModels.find(x => x.disabled !== true);
    if (m) return m;
  }
  const models = await cloud.llm.models.list();
  cachedModels = Array.isArray(models) ? models : [];
  modelsFetchedAt = now;
  const model = cachedModels.find(x => x.disabled !== true);
  if (!model) throw new Error('no available model');
  return model;
}

async function generate(systemPrompt, userText) {
  const model = await getModel();
  let answer = '';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);
  try {
    const stream = cloud.llm.chat.completions.create({
      model: model.id,
      messages: [
        { role: 'system', content: systemPrompt || 'You are a helpful assistant. Be concise and helpful.' },
        { role: 'user', content: userText || '' },
      ],
      stream: true,
      signal: controller.signal,
    });
    for await (const chunk of stream) {
      const delta = chunk && chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
      if (delta && delta.content) answer += delta.content;
    }
  } finally {
    clearTimeout(timeout);
  }
  return answer.trim();
}

// ---------- 转写缓存（内存，避免同一段音频重复消耗免费额度）----------
// key: hash -> { text, ts }；上限 200 条，超出淘汰最旧
const transcriptCache = new Map();
const CACHE_MAX = 200;
function cacheKey(buf, engine) {
  return crypto.createHash('sha1').update(buf).update('|' + (engine || 'whisper')).digest('hex');
}
function getCached(key) {
  const v = transcriptCache.get(key);
  return v ? v.text : null;
}
function putCached(key, text) {
  if (transcriptCache.size >= CACHE_MAX) {
    const oldest = transcriptCache.keys().next().value;
    transcriptCache.delete(oldest);
  }
  transcriptCache.set(key, { text, ts: Date.now() });
}

// ---------- 工具 ----------
function readBody(req, maxBytes = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let chunks = [], total = 0;
    req.on('data', c => {
      total += c.length;
      if (total > maxBytes) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

/** 下载 URL 音频为 Buffer（仅 http/https，限制大小） */
function fetchAudio(url, maxBytes = 100 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(new Error('invalid url')); return; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') { reject(new Error('bad protocol')); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(url, { timeout: 20000 }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        fetchAudio(res.headers.location, maxBytes).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error('audio http ' + res.statusCode)); return; }
      let chunks = [], total = 0;
      res.on('data', c => {
        total += c.length;
        if (total > maxBytes) { reject(new Error('audio too large')); res.destroy(); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('audio timeout')); });
  });
}

/** 调免费 STT：POST multipart 到 notetakers，返回文字 */
function callStt(audioBuf, engine = 'whisper') {
  return new Promise((resolve, reject) => {
    const boundary = '----JnAI' + Date.now();
    const parts = [];
    const field = (name, val) => Buffer.from(
      '--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + val + '\r\n');
    parts.push(field('engine', engine));
    parts.push(field('language', 'zh'));
    parts.push(field('prompt', '以下是普通话的简体中文句子，请全部输出简体中文。'));
    parts.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="audio.wav"\r\nContent-Type: application/octet-stream\r\n\r\n'));
    parts.push(audioBuf);
    parts.push(Buffer.from('\r\n--' + boundary + '--\r\n'));
    const body = Buffer.concat(parts);
    const req = https.request({
      hostname: 'notetakers.vipresearch.ca',
      path: '/stt/v1/transcribe',
      method: 'POST',
      headers: {
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
        'Content-Length': body.length,
        'Accept': 'application/json',
      },
      timeout: 180000,
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        if (res.statusCode !== 200) { reject(new Error('stt http ' + res.statusCode + ' ' + data.slice(0, 80))); return; }
        try {
          const o = JSON.parse(data);
          if (o.success === false) { reject(new Error('stt: ' + (o.error || o.message || 'failed'))); return; }
          resolve(String(o.text || '').trim());
        } catch (e) { reject(new Error('stt bad json')); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('stt timeout')));
    req.write(body);
    req.end();
  });
}

// 繁体→简体映射（云端 STT 偶发繁体输出）
let t2s = null;
function toSimplified(s) {
  if (!s) return s;
  if (!t2s) {
    try { t2s = require('fs').readFileSync(require('path').join(__dirname, 't2s.txt'), 'utf8'); }
    catch (e) { t2s = ''; }
  }
  return s; // 简化映射表可选；核心在 prompt 要求简体，这里不强行改字
}

// ---------- 路由 ----------
const TRANSLATE_PROMPT = (from, to) =>
  '你是专业翻译助手。把用户内容从' + from + '翻译成' + to + '。只输出译文，不要解释、不要原文、不要引号。';

const PROMPTS = {
  summarize: {
    sys: '你是摘要助手。根据提供的录音转写，输出简体中文摘要：一句话概括 + 3-5 条关键要点。只使用原文信息，不编造，不扩写。'
  },
  polish: {
    sys: '你是中文文字编辑。请润色下面的录音转写：补标点、去口语赘词、修正明显错字，保持原意和说话人标记，不编造内容。只输出润色后的文本。'
  },
  qa: {
    sys: '你是问答助手。只根据提供的录音转写回答问题，不要编造。若转写中没有答案，明确说「转写中未提及」。用简体中文。'
  },
};

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { send(res, 204, {}); return; }
  const urlObj = new URL(req.url, 'http://localhost');
  const path = urlObj.pathname;

  if (path === '/api/health' && req.method === 'GET') {
    // 探测本地 ASR 真实状态
    let asrState = asrProc ? 'starting' : 'off';
    if (asrProc) {
      try {
        const r = await new Promise((resolve) => {
          const q = http.get('http://127.0.0.1:' + ASR_PORT + '/', res2 => {
            let d = ''; res2.on('data', c => d += c); res2.on('end', () => resolve(d));
          });
          q.on('error', () => resolve('')); q.setTimeout(3000, () => { q.destroy(); resolve(''); });
        });
        if (r) {
          const o = JSON.parse(r);
          asrState = o.ok ? 'ready' : ((o.stage || 'loading') + (o.dl ? ':' + o.dl : '') + (o.error ? ':' + o.error : ''));
        }
      } catch (e) { asrState = 'error'; }
    }
    send(res, 200, { ok: true, service: 'jnai-ai-proxy', cache: transcriptCache.size, asr: asrState });
    return;
  }

  // 查转写缓存
  if (path === '/api/transcribe' && req.method === 'GET') {
    const key = urlObj.searchParams.get('key') || '';
    const text = getCached(key);
    send(res, 200, { ok: true, hit: !!text, text: text || '' });
    return;
  }

  // 通用文本生成
  if (path === '/api/ai' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      let payload;
      try { payload = JSON.parse(raw.toString('utf8')); } catch (e) { send(res, 400, { ok: false, error: 'invalid json' }); return; }
      const system = typeof payload.system === 'string' ? payload.system : '';
      const user = typeof payload.user === 'string' ? payload.user : '';
      if (!user.trim()) { send(res, 400, { ok: false, error: 'empty user text' }); return; }
      const text = await generate(system, user);
      if (!text) { send(res, 502, { ok: false, error: 'empty result' }); return; }
      send(res, 200, { ok: true, text });
    } catch (err) { send(res, 502, { ok: false, error: classifyError(err) }); }
    return;
  }

  // 翻译：云服务 LLM，质量远高于公共免费翻译接口
  if (path === '/api/translate' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      let payload;
      try { payload = JSON.parse(raw.toString('utf8')); } catch (e) { send(res, 400, { ok: false, error: 'invalid json' }); return; }
      const text = String(payload.text || '').trim();
      if (!text) { send(res, 400, { ok: false, error: 'empty text' }); return; }
      const from = String(payload.from || 'auto');
      const to = String(payload.to || (/[一-龥]/.test(text) ? '英语' : '简体中文'));
      const result = await generate(TRANSLATE_PROMPT(from, to), text);
      if (!result) { send(res, 502, { ok: false, error: 'empty result' }); return; }
      send(res, 200, { ok: true, text: result.replace(/^["'"]|["'"]$/g, '').trim() });
    } catch (err) { send(res, 502, { ok: false, error: classifyError(err) }); }
    return;
  }

  // 总结 / 润色 / 问答：共享 LLM 调用，仅 system prompt + 用户内容不同
  if ((path === '/api/summarize' || path === '/api/polish' || path === '/api/qa') && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      let payload;
      try { payload = JSON.parse(raw.toString('utf8')); } catch (e) { send(res, 400, { ok: false, error: 'invalid json' }); return; }
      const kind = path.split('/').pop();
      const cfg = PROMPTS[kind];
      const text = String(payload.text || '').trim();
      if (!text) { send(res, 400, { ok: false, error: 'empty text' }); return; }
      let userText = text;
      if (kind === 'qa') {
        const q = String(payload.question || '').trim();
        if (!q) { send(res, 400, { ok: false, error: 'empty question' }); return; }
        userText = '录音转写内容：\n' + text + '\n\n问题：' + q;
      } else if (kind === 'summarize') {
        userText = '请根据以下录音转写生成摘要：\n\n' + text;
      } else if (kind === 'polish') {
        userText = text;
      }
      const result = await generate(cfg.sys, userText);
      if (!result) { send(res, 502, { ok: false, error: 'empty result' }); return; }
      send(res, 200, { ok: true, text: result });
    } catch (err) { send(res, 502, { ok: false, error: classifyError(err) }); }
    return;
  }

  // 云端转写（带缓存）
  if (path === '/api/transcribe' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      let payload;
      try { payload = JSON.parse(raw.toString('utf8')); } catch (e) { send(res, 400, { ok: false, error: 'invalid json' }); return; }
      const engine = ['whisper', 'nemotron', 'qwen3'].indexOf(payload.engine) >= 0 ? payload.engine : 'whisper';
      let audioBuf = null;
      if (payload.b64) {
        audioBuf = Buffer.from(String(payload.b64), 'base64');
      } else if (payload.url) {
        audioBuf = await fetchAudio(String(payload.url));
      } else {
        send(res, 400, { ok: false, error: 'need b64 or url' }); return;
      }
      if (!audioBuf || audioBuf.length < 44) { send(res, 400, { ok: false, error: 'empty audio' }); return; }

      // 优先查缓存：同一段音频不重复消耗免费额度
      const key = payload.key || cacheKey(audioBuf, engine);
      const cached = getCached(key);
      if (cached) { send(res, 200, { ok: true, text: cached, cached: true, key }); return; }

      // 优先本地 ASR（SenseVoice，不耗免费额度）；失败再走云端免费 STT
      let text = '', lastErr = '', local = false;
      if (payload.engine === 'local' || payload.local === true) {
        const pcm = wavToPcm(audioBuf);
        if (pcm) {
          text = await localAsr(pcm);
          if (text) local = true;
        }
      }
      if (!text) {
        const engines = [engine === 'local' ? 'whisper' : engine, 'whisper', 'nemotron']
          .filter((v, i, a) => a.indexOf(v) === i);
        for (const eng of engines) {
          try {
            text = await callStt(audioBuf, eng);
            if (text) break;
          } catch (e) {
            lastErr = e && e.message ? String(e.message) : String(e);
            if (lastErr.indexOf('daily_limit') >= 0 || lastErr.indexOf('stt http 429') >= 0) break;
          }
        }
      }
      if (!text) { send(res, 502, { ok: false, error: 'transcribe failed: ' + lastErr.slice(0, 60) }); return; }
      text = toSimplified(text);
      putCached(key, text);

      // 可选：转写后顺带生成标题（同一次请求完成，省一次联网往返）
      let title = '';
      if (payload.title === true || payload.title === '1') {
        try {
          title = (await generate(
            '你是标题助手。只根据录音转写生成一个不超过12字的简体中文标题，不要引号、不要解释。',
            String(text).slice(0, 4000))).replace(/[""'']/g, '').trim();
        } catch (e) { title = ''; }
      }
      send(res, 200, { ok: true, text, cached: false, key, local, title });
    } catch (err) { send(res, 502, { ok: false, error: classifyError(err) }); }
    return;
  }

  send(res, 404, { ok: false, error: 'not found' });
});

function classifyError(err) {
  const msg = err && err.message ? String(err.message) : String(err);
  if (msg.indexOf('auth') >= 0) return 'auth';
  if (msg.indexOf('quota') >= 0 || msg.indexOf('rate') >= 0 || msg.indexOf('daily_limit') >= 0) return 'quota';
  if (msg.indexOf('model') >= 0) return 'model';
  if (msg.indexOf('timeout') >= 0) return 'timeout';
  return 'internal';
}

// ---------- WebSocket 流式实时识别（自建，带分角色）----------
const { WebSocketServer } = require('ws');
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { socket.destroy(); return; }
  if (url.pathname !== '/api/stream') {
    // 第三方兼容路径也接受
    if (url.pathname !== '/stt/v1/stream') { socket.destroy(); return; }
  }
  // 校验 sharecode（缺失则拒绝，避免开放代理被滥用）
  const expected = process.env.API_SHARECODE || '';
  if (expected) {
    const sc = url.searchParams.get('sharecode');
    if (sc !== expected) { socket.destroy(); return; }
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, url));
});

wss.on('connection', (ws, url) => {
  const session = (url.searchParams.get('sid') || Math.random().toString(36).slice(2, 10)).slice(0, 64);
  let buf = [];          // 累积 PCM 字节
  let busy = false;      // 正在推理
  let closed = false;
  let lastFlush = Date.now();
  let bufStartMs = 0;    // 当前累积段的起始时间偏移（毫秒）
  let totalMs = 0;       // 会话已累计音频时长（毫秒）

  const send = (o) => { try { if (!closed) ws.send(JSON.stringify(o)); } catch (e) {} };

  console.log('[ws] connected session=' + session);
  send({ type: 'ready' });

  async function flush(final = false) {
    if (busy || buf.length === 0) return;
    // 至少 0.6 秒音频；final 时接受更短
    if (!final && buf.reduce((a, b) => a + b.length, 0) < 16000 * 2) return;
    busy = true;
    const pcm = Buffer.concat(buf); buf = []; lastFlush = Date.now();
    const segStart = bufStartMs;
    const segDur = Math.round(pcm.length / 2 / 16000 * 1000); // PCM16 16k mono
    bufStartMs = totalMs; // 下一段从当前累计时长开始
    try {
      const r = await localAsrStream(pcm, session, segStart);
      if (r && r.text) {
        send({ type: final ? 'final' : 'partial', text: r.text, speaker: r.speaker,
               start_ms: segStart, end_ms: segStart + segDur });
      } else if (final) {
        send({ type: 'final', text: '', speaker: 0, start_ms: segStart, end_ms: segStart + segDur });
      }
    } catch (e) { console.log('[ws] flush error: ' + e); }
    busy = false;
  }

  const timer = setInterval(() => { flush(false); }, 2000);

  ws.on('message', (data, isBinary) => {
    if (closed) return;
    if (!isBinary) {
      // 文本控制消息：start / final
      let msg; try { msg = JSON.parse(data.toString()); } catch (e) { return; }
      if (msg.type === 'final') {
        clearInterval(timer);
        flush(true).then(() => { try { ws.close(); } catch (e) {} });
      }
      return;
    }
    const chunk = Buffer.from(data);
    buf.push(chunk);
    totalMs += Math.round(chunk.length / 2 / 16000 * 1000); // 累计音频时长
    if (Date.now() - lastFlush > 2000) flush(false);
  });

  ws.on('close', () => { closed = true; clearInterval(timer); console.log('[ws] closed ' + session); });
  ws.on('error', () => { closed = true; clearInterval(timer); });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('jnai-ai-proxy listening on 0.0.0.0:' + PORT);
});
