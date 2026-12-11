"""
JnAI 云端本地 ASR 微服务（ SenseVoice / sherpa-onnx ）
监听 127.0.0.1:9797，仅供同容器的 Node 代理内部调用，不对外暴露。
Node 代理启动本进程；模型首次运行从 hf-mirror 下载并缓存到 /tmp。
"""
import os, sys, io, wave, json, urllib.request, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import sherpa_onnx

PORT = int(os.environ.get('ASR_PORT', '9797'))
MODEL_DIR = os.environ.get('ASR_MODEL_DIR', '/tmp/jnai-asr-model')
MODEL_URL = 'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx'
TOKENS_URL = 'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt'

MODEL = os.path.join(MODEL_DIR, 'model.int8.onnx')
TOKENS = os.path.join(MODEL_DIR, 'tokens.txt')

_rec = None
_embed_extractor = None
_speaker_managers = {}   # session_id -> SpeakerEmbeddingManager
_init_err = None
_init_stage = 'idle'  # idle/downloading/loading/ready/error
_dl_progress = ''

EMBED_MODEL = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'model', 'embedding.onnx')


def download(url, path):
    if os.path.exists(path) and os.path.getsize(path) > 1000:
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.part'
    req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
    global _dl_progress
    with urllib.request.urlopen(req, timeout=300) as r, open(tmp, 'wb') as f:
        total = 0
        while True:
            chunk = r.read(1024 * 1024)
            if not chunk:
                break
            f.write(chunk)
            total += len(chunk)
            _dl_progress = os.path.basename(path) + ' ' + str(round(total / 1024 / 1024)) + 'MB'
    os.replace(tmp, path)


def init():
    global _rec, _embed_extractor, _init_err, _init_stage
    try:
        _init_stage = 'import'
        import numpy as np
        import sherpa_onnx
        _init_stage = 'download'
        download(TOKENS_URL, TOKENS)
        download(MODEL_URL, MODEL)
        _init_stage = 'loading'
        _rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=MODEL, tokens=TOKENS, language='zh', use_itn=True,
            num_threads=2, provider='cpu')
        # 声纹提取器：用于流式分角色（每个语音段提 embedding 与已见说话人比对）
        if os.path.exists(EMBED_MODEL):
            ec = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
                model=EMBED_MODEL, num_threads=2, provider='cpu')
            _embed_extractor = sherpa_onnx.SpeakerEmbeddingExtractor(ec)
            print('speaker embedding ready dim=' + str(_embed_extractor.dim), flush=True)
        else:
            print('speaker embedding model missing: ' + EMBED_MODEL, flush=True)
        _init_stage = 'ready'
        print('ASR ready', flush=True)
    except Exception as e:
        _init_stage = 'error'
        _init_err = str(e)
        print('ASR init failed: ' + _init_err, flush=True)


def speaker_of(session, pcm_bytes):
    """从一段 PCM 提取声纹，与 session 内已见说话人比对；返回 0-based speaker 编号。"""
    if _embed_extractor is None or len(pcm_bytes) < 16000:  # 至少 0.5 秒
        return 0
    import numpy as np
    audio = np.frombuffer(pcm_bytes, dtype='<i2').astype(np.float32) / 32768.0
    try:
        st = _embed_extractor.create_stream()
        st.accept_waveform(16000, audio.tolist())
        if not _embed_extractor.is_ready(st):
            return 0
        emb = _embed_extractor.compute(st)
        mgr = _speaker_managers.get(session)
        if mgr is None:
            mgr = sherpa_onnx.SpeakerEmbeddingManager(_embed_extractor.dim)
            _speaker_managers[session] = mgr
        name = mgr.search(emb, 0.5)
        if not name:
            idx = mgr.num_speakers
            mgr.add('spk' + str(idx), emb)
            return idx
        return int(name.replace('spk', '')) if name.startswith('spk') else 0
    except Exception as e:
        print('speaker_of error: ' + str(e), flush=True)
        return 0


def transcribe(pcm_bytes):
    """pcm_bytes: 16kHz mono PCM16LE（不带 wav 头）"""
    import numpy as np
    audio = np.frombuffer(pcm_bytes, dtype='<i2').astype(np.float32) / 32768.0
    s = _rec.create_stream()
    s.accept_waveform(16000, audio.tolist())
    _rec.decode_stream(s)
    return (s.result.text or '').strip()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        ok = _rec is not None
        body = json.dumps({'ok': ok, 'stage': _init_stage, 'dl': _dl_progress, 'error': _init_err or ''}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        try:
            n = int(self.headers.get('Content-Length', '0'))
            raw = self.rfile.read(n)
            if _rec is None:
                self.send_response(503)
                self.end_headers()
                self.wfile.write(b'{"ok":false,"error":"asr not ready"}')
                return
            import urllib.parse
            params = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            if self.path.startswith('/asr_stream'):
                # 流式：识别 + 分角色 + 时间戳。
                # session 用 query 传；start_ms 为本段音频在整个会话中的起始毫秒偏移。
                sess = (params.get('session', ['default'])[0])[:64]
                try:
                    start_ms = int(params.get('start_ms', ['0'])[0])
                except Exception:
                    start_ms = 0
                text = transcribe(raw)
                sp = speaker_of(sess, raw)
                dur_ms = int(len(raw) / 2 / 16000 * 1000)  # PCM16 16k mono
                obj = {'ok': True, 'text': text, 'speaker': sp,
                       'start_ms': start_ms, 'end_ms': start_ms + dur_ms}
            else:
                text = transcribe(raw)
                obj = {'ok': True, 'text': text}
            code = 200
        except Exception as e:
            obj = {'ok': False, 'error': str(e)[:100]}
            code = 500
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == '__main__':
    threading.Thread(target=init, daemon=True).start()
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    print('asr_server listening 127.0.0.1:' + str(PORT), flush=True)
    srv.serve_forever()
