# Bluetooth Glasses Recorder (JnAI)

面向蓝牙眼镜/耳机的录音与转写 Android APP。

## 界面预览

<table>
  <tr>
    <td align="center"><b>首页 · 设备与录音场景</b></td>
    <td align="center"><b>智能工具箱 · AI 摘要与工具</b></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/home.png" alt="首页" width="300"></td>
    <td><img src="docs/screenshots/toolbox.png" alt="智能工具箱" width="300"></td>
  </tr>
</table>

首页可管理蓝牙眼镜连接、选择录音用途；手记里的智能工具箱提供本地/在线摘要、润色、待办、纪要与问答。录音页支持实时转写、说话人标注与音量声波显示。


## 云端服务分支（可选）

本分支在纯本地版基础上增加了**可配置的云端代理**支持，源码中不含任何私有地址或密钥：

- 在「我的 → 云端服务（可选）」里填写你自己的代理地址与访问码
- 未配置时完全本地运行；在线 AI 自动回退到公共免费接口
- 配置后可启用：云端大模型 AI（总结/润色/问答/翻译）、云端转写、实时流式转写（带说话人区分与时间戳）

配套的云端代理开源仓库见同账号下的 `JnAI-AI-Cloud-Proxy`，按其中说明自行部署（需要先开通 WorkBuddy 云服务拿到 endpoint/publishableKey）。

## 核心特性：

- 蓝牙 SCO 通话音频采集（可选手机麦克风），支持实时声波电平显示
- 本地实时语音转写与说话人区分（SenseVoice，sherpa-onnx）,保障隐私
- 说话人分离（diarization）与自定义发言人名称，无需联网
- 手记管理：搜索、播放、波形、标题、云/本地二次转写
- 在线 AI 工具：摘要、润色、待办、纪要、问答（多免费接口自动轮换 + 冷却退避），完全免费
- 离线地图与出行播报、本地 LLM 摘要（可选）

## 架构

```
MainActivity.java        WebView 容器 + JS Bridge
NativeBridge.java        录音/ASR/蓝牙/AI/存储等原生能力
assets/index.html + js   前端 UI 与业务逻辑
build.py                 构建脚本（javac -> d8 -> aapt -> 注入引擎资产 -> 签名）
```

WebView 加载 `file:///android_asset/index.html`，JS 通过 `window.Native` 调用原生方法。

## 构建

构建依赖较多第三方资产（Android SDK/JDK、sherpa-onnx AAR、语音模型、可选本地 LLM），这些二进制不随仓库分发。请按如下方式准备：

1. 安装 Android SDK（build-tools 34.0.0、platform android-34）与 JDK 8
2. 准备 `engine/` 目录，包含：
   - `aar/sherpa-onnx-static.aar`
   - `service/dexout/classes.dex`
   - `libsherpa-arm64.so`
   - `model_sensevoice/model.int8.onnx` 与 `tokens.txt`（SenseVoice int8，来自 `csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17`）
   - 如需说话人分离：`model_diarize/`（segmentation.onnx、embedding.onnx）
3. 用环境变量指向本机路径：

```bash
export ANDROID_SDK_ROOT=/path/to/Android/Sdk
export JNAI_JDK=/path/to/jdk8
export JNAI_ENGINE=/path/to/engine
# 可选：本地 LLM 资产
export JNAI_LLM_DIR=/path/to/llm
# 签名（构建 release 必需；不要把密码写进仓库）
export JNAI_KEYSTORE=/path/to/release.jks
export JNAI_KS_ALIAS=your_alias
export JNAI_KS_PASS=your_password
python build.py
```

`--no-llm` 可跳过本地 LLM 注入，`--no-asr` 可跳过 ASR 引擎。

## 在线接口说明

仓库**不包含任何私有/自建云端接口**。在线 AI 使用源码中列出的公共免费接口（Kilo、OVH 端点、Pollinations），语音云端转写使用公共免费 STT 服务（notetakers.vipresearch.ca）。这些服务有各自的限额与可用性，程序会自动做冷却与故障转移。

实时云端流式识别：配置了自建代理时走代理（带说话人区分与时间戳）；未配置或未开启时完全依赖本地识别，不联网。

## 许可证

本项目代码采用 MIT 许可证（见 LICENSE）。第三方依赖与模型的许可证见 THIRD_PARTY_NOTICES.md，请在使用/分发前自行确认合规。
