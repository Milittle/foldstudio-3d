# FoldStudio 3D

全自动 3D 纸飞机教学视频工坊：输入任意 `https://www.foldableflight.com/planes/<slug>` 链接或目录序号，自动完成 **目录抓取 → 多模态视频折法解析 → 3D 几何自检与修复 → 中文教学脚本生成 → 高质量语音合成 → 混音字幕 → 1080p 成片 MP4 + 交互式离线 3D 网页**。

## 环境依赖

- **Node.js** `>= 22`
- **Python 3**（用于混音、纸声 Foley 与字幕/章节合成，依赖 `numpy`、`scipy`）
- **FFmpeg**（用于音频编码与视频帧合成，需在 `PATH` 中可用）
- **yt-dlp**（使用 `VIDEO_PROVIDER=stepfun` 或 Gemini 遇到 Unlisted 视频兜底时需要）
- **curl**（仅在使用 `HTTP_PROXY` / `HTTPS_PROXY` 代理或上传视频时需要）

## 安装与配置

```bash
# 1. 安装 Node 依赖与 Python 依赖
npm install
pip install -r requirements.txt

# 2. 配置密钥（复制 .env.example 为 .env 并填入）
cp .env.example .env

# 3. 运行几何引擎自检测试
npm test
```

## 模型与语音选型说明

- **视频多模态解析（`VIDEO_PROVIDER=stepfun | gemini`）**：
  - **`stepfun`（推荐）**：通过 `yt-dlp` 拉取紧凑视频片段并调用阶跃星辰 Step Plan 的 `step-3.7-flash` / `step-5` 多模态模型，免消耗 Gemini 视频 token；
  - **`gemini`**：直传 YouTube URL 给 Gemini（遇到 Unlisted 视频 403 时自动回退 `yt-dlp + Gemini Files API`）。
- **文本推理（几何自修复 + 中文教学脚本，`TEXT_PROVIDER=stepfun | openai | gemini | auto`）**：支持直接复用 StepFun `step-3.7-flash` / `step-5`、OpenAI 兼容接口或 Gemini。
- **语音合成（`--voice auto` 默认优先 StepFun，未配置时自动回退 Gemini）**：
  1. **首选：阶跃星辰 StepFun TTS**
     - 支持 `instruction` 自然语言语气指导与增强文本规范化；
     - 在 `.env` 中填入 `STEPFUN_API_KEY`（`STEPFUN_USE_STEP_PLAN=1` 时默认使用 `stepaudio-2.5-tts` 与 Step Plan 端点，设为 `0` 时默认使用 `stepaudio-3-tts` 标准端点）；
     - 常用中文音色：`wenrounvsheng`（默认）、`linjiajiejie`、`qinhenvsheng`、`wenrounansheng`。
  2. **备选 / 零配置直出：Google `gemini-3.8-flash-tts`**
     - 直接复用 `GEMINI_API_KEY`，稳定输出 24kHz WAV。

## 快速开始

```bash
# 交互模式：列出全部 109 架飞机，输入序号（或 1,3,5 / 1-5 / URL）直接构建
npm start

# 更新或查看 Foldable Flight 飞机目录
node ff.js catalog
node ff.js list --type Glider --limit 10

# 一键构建（支持序号、批量范围、slug 或完整 URL）
node ff.js build https://www.foldableflight.com/planes/dagger
node ff.js build 1-3 --width 1280

# 指定语音引擎或仅生成交互式 3D 网页
node ff.js build dagger --voice stepfun --speaker linjiajiejie
node ff.js build dagger --voice gemini --html-only

# 也可分阶段执行
node ff.js analyze dagger   # Stage 1: 视频解析 -> plane.json
node ff.js script dagger    # Stage 2: 中文脚本 -> lesson.json
node ff.js voice dagger     # Stage 3: 语音合成 -> clips/*.wav
node ff.js render dagger    # Stage 4-5: 混音 + 渲染 MP4 + HTML
node ff.js verify dagger    # 校验 plane.json 几何等距性
```

## 目录结构

- `ff.js`：统一命令行入口
- `data/catalog.json`：从 foldableflight.com 抓取的 109 架飞机元数据与 YouTube 教学链接
- `src/engine/fold.js` & `verify.js`：通用声明式 3D 折纸引擎与等距/面积守恒几何校验器
- `src/render/`：通用 3D Canvas 渲染器、混音/纸声/字幕合成器 (`score.py`) 与交互式 HTML 打包器
- `src/stages/`：目录抓取、Gemini 视频解析（带自修复循环）、中文脚本生成、双引擎语音合成
- `test/`：折纸几何引擎测试与固定测试样本 (`test/fixtures/`)
- `planes/<序号>-<slug>/`：运行期生成的各架飞机中间产物与成品（已被 `.gitignore` 忽略）

## License

MIT
