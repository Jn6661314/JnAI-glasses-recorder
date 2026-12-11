# JnAI AI Cloud Proxy

为 JnAI 智能眼镜 APP 提供云端能力的轻量代理服务：免密钥大模型（总结/润色/问答/翻译/标题）、云端语音转写、实时流式识别（带说话人区分与时间戳）。

一个 Node.js 进程 + 一个 Python 子进程（sherpa-onnx 本地 ASR），单端口对外。

## 能力

| 接口 | 说明 |
|---|---|
| `POST /api/ai` | 通用文本生成 `{system, user}` |
| `POST /api/summarize` | 总结 `{text}` |
| `POST /api/polish` | 润色 `{text}` |
| `POST /api/qa` | 问答 `{text, question}` |
| `POST /api/translate` | 翻译 `{text, from, to}` |
| `POST /api/transcribe` | 云端转写 `{b64/url, engine, title}`，`engine=local` 走本地模型不耗外部额度 |
| `WS /api/stream` | 实时流式识别：收 PCM16LE 二进制帧，回传 `partial`/`final`，含 `speaker` 与 `start_ms`/`end_ms` |
| `GET /api/health` | 健康检查（含本地 ASR 状态） |

## 前置条件

1. 在 WorkBuddy 中开通云服务，拿到 `publicConfig` 里的 `endpoint` 和 `publishableKey`（本代理用它们调免密钥大模型）。
2. 本地 ASR 需要模型文件：
   - `model/embedding.onnx`（说话人声纹，512 维，来自 sherpa-onnx 的 speaker embedding 模型）
   - SenseVoice int8 模型会在首次启动时从 hf-mirror 下载到临时目录（约 229MB）
   - Python 依赖：`sherpa-onnx>=2.0.4`、`numpy`

## 运行

```bash
npm install
sh setup.sh          # 同时装 Python 依赖（若 npm install 已装则只装 pip 部分）

export CLOUD_ENDPOINT=https://your-app.workbuddy.host
export CLOUD_PUBLISHABLE_KEY=wbpk_xxx
export API_SHARECODE=your_secret   # 可选：设置后，客户端需在 URL 带 ?sharecode=xxx

node server.js       # 默认监听 3000，可用 PORT 覆盖
```

- `API_SHARECODE` 不设置则不校验——**公网部署强烈建议设置一个**，避免代理被他人滥用消耗你的云额度。
- `ASR_PORT` 可指定内部 Python ASR 端口（默认 9797，仅监听 127.0.0.1）。

## 配套 APP

配套 Android 客户端见同账号下的 `JnAI-glasses-recorder`。客户端里的云端地址与 sharecode 为**运行时可配置**，不在源码中写死。

## 许可证

MIT，见 LICENSE。第三方依赖许可证见 THIRD_PARTY_NOTICES.md。
