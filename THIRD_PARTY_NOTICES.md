# 第三方依赖与模型

本项目在构建/运行时依赖以下第三方组件。它们的二进制与模型文件未随本仓库分发，请自行获取并遵守各自许可证。

| 组件 | 用途 | 许可证 | 获取 |
|---|---|---|---|
| sherpa-onnx | 本地 ASR / 说话人分离推理引擎 | Apache-2.0 | https://github.com/k2-fsa/sherpa-onnx |
| SenseVoice (sherpa-onnx int8) | 本地中文语音识别模型 | Apache-2.0 | https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17 |
| Android SDK / build-tools | 构建APK | 见 Google 条款 | https://developer.android.com/sdk |

在线 AI 与云端 STT 通过公共 HTTP API 调用，其服务条款由各服务提供方规定；本项目不托管也不保证其可用性。
