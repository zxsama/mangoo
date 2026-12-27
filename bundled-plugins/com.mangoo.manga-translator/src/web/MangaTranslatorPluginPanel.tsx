import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  MangaTranslatorBackend,
  MangaTranslatorConfig,
  MangaTranslatorExternalServerKind,
  MangaTranslatorModelListResponse,
  MangaTranslatorModelStatus,
  UpdateMangaTranslatorConfigRequest
} from "@mangoo/core-client";
import {
  CoreApiError,
  LiquidGlassButton,
  QuietButton,
  SettingRow,
  SettingsSection,
  SettingsSegmented,
  SettingsSwitch,
  createCoreClient,
  icons
} from "@mangoo/web/plugin-host";
import "./mangaTranslator.css";

const BACKEND_OPTIONS: ReadonlyArray<{ value: MangaTranslatorBackend; label: string }> = [
  { value: "vision-llm", label: "视觉大模型" },
  { value: "local-onnx", label: "本地 ONNX + 翻译" },
  { value: "external-server", label: "外部服务" }
];

const SOURCE_LANGUAGE_OPTIONS = [
  { value: "ja", label: "日语" },
  { value: "ko", label: "韩语" },
  { value: "en", label: "英语" },
  { value: "auto", label: "自动检测" }
] as const;

const TARGET_LANGUAGE_OPTIONS = [
  { value: "zh-CN", label: "简体中文" },
  { value: "zh-TW", label: "繁體中文" },
  { value: "en", label: "English" }
] as const;

const EXTERNAL_SERVER_OPTIONS: ReadonlyArray<{
  value: MangaTranslatorExternalServerKind;
  label: string;
}> = [
  { value: "manga-translator-ui", label: "manga-translator-ui" },
  { value: "koharu", label: "Koharu" }
];

const LOOKAHEAD_OPTIONS = [
  { value: 0, label: "关闭" },
  { value: 1, label: "1 页" },
  { value: 2, label: "2 页" },
  { value: 3, label: "3 页" },
  { value: 4, label: "4 页" }
] as const;

const CONCURRENCY_OPTIONS = [
  { value: 1, label: "1" },
  { value: 2, label: "2" },
  { value: 3, label: "3" },
  { value: 4, label: "4" }
] as const;

const API_PRESETS: ReadonlyArray<{
  label: string;
  apiBaseUrl: string;
  visionModel: string;
  textModel: string;
}> = [
  {
    label: "OpenAI",
    apiBaseUrl: "https://api.openai.com/v1",
    visionModel: "gpt-4o-mini",
    textModel: "gpt-4o-mini"
  },
  {
    label: "DeepSeek",
    apiBaseUrl: "https://api.deepseek.com/v1",
    visionModel: "deepseek-chat",
    textModel: "deepseek-chat"
  },
  {
    label: "Ollama 本地",
    apiBaseUrl: "http://127.0.0.1:11434/v1",
    visionModel: "qwen2.5vl:7b",
    textModel: "qwen2.5:7b"
  },
  {
    label: "SakuraLLM",
    apiBaseUrl: "http://127.0.0.1:8080/v1",
    visionModel: "sakura-14b-qwen2.5",
    textModel: "sakura-14b-qwen2.5"
  }
];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function errorMessage(error: unknown): string {
  if (error instanceof CoreApiError) {
    const body = error.body as { error?: { message?: string } | string; message?: string } | null;
    if (body && typeof body === "object") {
      if (typeof body.error === "object" && body.error && typeof body.error.message === "string" && body.error.message.trim()) {
        return body.error.message;
      }
      if (typeof body.message === "string" && body.message.trim()) {
        return body.message;
      }
      if (typeof body.error === "string" && body.error.trim()) {
        return body.error;
      }
    }
    return error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

function backendDescription(backend: MangaTranslatorBackend): string {
  switch (backend) {
    case "vision-llm":
      return "无需下载大型本地模型，直接调用兼容 OpenAI 的视觉大模型完成识图与气泡翻译，开箱即用。";
    case "local-onnx":
      return "参考 Koharu 管线：使用本地 ONNX (DirectML GPU / CPU) 检测气泡与 Manga-OCR 识字，可选 LaMa 擦除原字，再由兼容 API / Ollama / SakuraLLM 批量翻译。";
    case "external-server":
      return "对接本机或局域网运行的 manga-translator-ui 或 Koharu HTTP 服务，复用现有 GPU 推理环境。";
  }
}

function modelStateLabel(model: MangaTranslatorModelStatus): { label: string; tone?: "ready" | "error" | "accent" } {
  switch (model.state) {
    case "ready":
      return { label: "已就绪", tone: "ready" };
    case "downloading": {
      const percent =
        model.totalBytes > 0
          ? Math.min(100, Math.round((model.downloadedBytes / model.totalBytes) * 100))
          : 0;
      return { label: `下载中 ${percent}%`, tone: "accent" };
    }
    case "error":
      return { label: "下载失败", tone: "error" };
    default:
      return { label: "未下载" };
  }
}

/** Rendered in the plugin manager detail pane for com.mangoo.manga-translator. */
export function MangaTranslatorPluginPanel({
  enabled,
  refreshKey
}: {
  enabled: boolean;
  refreshKey?: unknown;
}) {
  const client = useMemo(() => createCoreClient(), []);
  const [config, setConfig] = useState<MangaTranslatorConfig | null>(null);
  const [models, setModels] = useState<MangaTranslatorModelListResponse | null>(null);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [clearApiKeyPending, setClearApiKeyPending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busyModelId, setBusyModelId] = useState<string | null>(null);
  const [clearingCache, setClearingCache] = useState(false);
  const [banner, setBanner] = useState<{ tone: "info" | "success" | "error"; text: string } | null>(
    null
  );
  const savedConfigRef = useRef<MangaTranslatorConfig | null>(null);

  const loadAll = useCallback(async () => {
    if (!enabled) return;
    setLoading(true);
    try {
      const [nextConfig, nextModels] = await Promise.all([
        client.getMangaTranslatorConfig(),
        client.listMangaTranslatorModels()
      ]);
      setConfig(nextConfig);
      savedConfigRef.current = nextConfig;
      setModels(nextModels);
      setApiKeyInput("");
      setClearApiKeyPending(false);
    } catch (error) {
      setBanner({ tone: "error", text: `加载插件配置失败：${errorMessage(error)}` });
    } finally {
      setLoading(false);
    }
  }, [client, enabled]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshKey]);

  const anyDownloading = Boolean(models?.items.some((item) => item.state === "downloading"));

  useEffect(() => {
    if (!enabled || !anyDownloading) return undefined;
    const timer = window.setInterval(() => {
      void client
        .listMangaTranslatorModels()
        .then((nextModels) => setModels(nextModels))
        .catch(() => {});
    }, 700);
    return () => window.clearInterval(timer);
  }, [anyDownloading, client, enabled]);

  const handleSaveConfig = useCallback(async () => {
    if (!config) return;
    setSaving(true);
    setBanner(null);
    try {
      const payload: UpdateMangaTranslatorConfigRequest = {
        backend: config.backend,
        sourceLanguage: config.sourceLanguage,
        targetLanguage: config.targetLanguage,
        apiBaseUrl: config.apiBaseUrl,
        apiModel: config.apiModel,
        externalServerUrl: config.externalServerUrl,
        externalServerKind: config.externalServerKind,
        huggingfaceMirror: config.huggingfaceMirror,
        useGpu: config.useGpu,
        useInpainting: config.useInpainting,
        autoLookahead: config.autoLookahead,
        folderConcurrency: config.folderConcurrency,
        fontScale: config.fontScale,
        customPrompt: config.customPrompt
      };
      if (apiKeyInput.trim()) {
        payload.apiKey = apiKeyInput.trim();
      } else if (clearApiKeyPending) {
        payload.apiKey = null;
      }
      const updated = await client.updateMangaTranslatorConfig(payload);
      setConfig(updated);
      savedConfigRef.current = updated;
      setApiKeyInput("");
      setClearApiKeyPending(false);
      setBanner({ tone: "success", text: "配置已保存（新设置立即生效）。" });
    } catch (error) {
      setBanner({ tone: "error", text: `保存配置失败：${errorMessage(error)}` });
    } finally {
      setSaving(false);
    }
  }, [apiKeyInput, clearApiKeyPending, client, config]);

  const handleDownloadModel = useCallback(
    async (modelId: string) => {
      setBusyModelId(modelId);
      setBanner(null);
      try {
        if (config && savedConfigRef.current?.huggingfaceMirror !== config.huggingfaceMirror) {
          const updated = await client.updateMangaTranslatorConfig({
            huggingfaceMirror: config.huggingfaceMirror
          });
          setConfig(updated);
          savedConfigRef.current = updated;
        }
        await client.downloadMangaTranslatorModel(modelId);
        const nextModels = await client.listMangaTranslatorModels();
        setModels(nextModels);
      } catch (error) {
        setBanner({ tone: "error", text: `启动模型下载失败：${errorMessage(error)}` });
      } finally {
        setBusyModelId(null);
      }
    },
    [client, config]
  );

  const handleDeleteOrCancelModel = useCallback(
    async (modelId: string) => {
      setBusyModelId(modelId);
      setBanner(null);
      try {
        await client.deleteMangaTranslatorModel(modelId);
        const nextModels = await client.listMangaTranslatorModels();
        setModels(nextModels);
      } catch (error) {
        setBanner({ tone: "error", text: `操作模型失败：${errorMessage(error)}` });
      } finally {
        setBusyModelId(null);
      }
    },
    [client]
  );

  const handleClearCache = useCallback(async () => {
    setClearingCache(true);
    setBanner(null);
    try {
      const result = await client.clearMangaTranslatorCache();
      setBanner({
        tone: "success",
        text: `已清理 ${result.deletedEntries} 页翻译缓存，释放 ${formatBytes(result.freedBytes)}。`
      });
    } catch (error) {
      setBanner({ tone: "error", text: `清理缓存失败：${errorMessage(error)}` });
    } finally {
      setClearingCache(false);
    }
  }, [client]);

  if (!enabled) {
    return (
      <div className="plugin-detail-section mt-plugin-panel">
        <div className="mt-plugin-intro">
          <icons.Translate aria-hidden="true" className="mt-plugin-intro-icon" size={28} weight="light" />
          <div>
            <strong>浏览专用漫画翻译插件</strong>
            <p className="mt-plugin-description">
              启用后，可在图片预览顶部工具栏或预览右键菜单中实时翻译当前漫画页、预翻译当前文件夹，并以非破坏性图层覆盖显示译文，绝不修改原始图片文件。
            </p>
            <p className="mt-plugin-description">
              支持视觉大模型、本地 ONNX (DirectML GPU / CPU) + 翻译模型、以及对接 manga-translator-ui / Koharu 外部服务。所有本地模型均需在插件设置中手动点击下载。
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (loading && !config) {
    return (
      <div className="plugin-detail-section mt-plugin-panel">
        <div className="mt-inline-banner">正在加载漫画翻译插件配置…</div>
      </div>
    );
  }

  if (!config) {
    return (
      <div className="plugin-detail-section mt-plugin-panel">
        {banner ? (
          <div className="mt-inline-banner" data-tone={banner.tone}>
            <span>{banner.text}</span>
            <QuietButton onClick={() => void loadAll()}>重试</QuietButton>
          </div>
        ) : null}
      </div>
    );
  }

  const showApiSection = config.backend === "vision-llm" || config.backend === "local-onnx";

  return (
    <div className="plugin-detail-section mt-plugin-panel">
      {banner ? (
        <div className="mt-inline-banner" data-tone={banner.tone} role="status">
          <span>{banner.text}</span>
        </div>
      ) : null}

      <SettingsSection icon={<icons.Translate aria-hidden="true" size={14} />} id="mt-engine" title="翻译引擎与语言">
        <SettingRow
          description={backendDescription(config.backend)}
          stacked
          title="翻译后端"
        >
          <SettingsSegmented
            label="翻译后端"
            onChange={(backend) => setConfig((current) => (current ? { ...current, backend } : current))}
            options={BACKEND_OPTIONS}
            value={config.backend}
          />
        </SettingRow>

        <SettingRow htmlFor="mt-source-lang" title="原文语言">
          <select
            className="mt-select"
            id="mt-source-lang"
            onChange={(event) =>
              setConfig((current) => (current ? { ...current, sourceLanguage: event.target.value } : current))
            }
            value={config.sourceLanguage}
          >
            {SOURCE_LANGUAGE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </SettingRow>

        <SettingRow htmlFor="mt-target-lang" title="目标语言">
          <select
            className="mt-select"
            id="mt-target-lang"
            onChange={(event) =>
              setConfig((current) => (current ? { ...current, targetLanguage: event.target.value } : current))
            }
            value={config.targetLanguage}
          >
            {TARGET_LANGUAGE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </SettingRow>
      </SettingsSection>

      {showApiSection ? (
        <SettingsSection
          icon={<icons.Plug aria-hidden="true" size={14} />}
          id="mt-api"
          title={config.backend === "vision-llm" ? "视觉大模型接口" : "文本翻译模型接口 (OpenAI 兼容 / Ollama / SakuraLLM)"}
        >
          <SettingRow stacked title="快捷预设">
            <div className="mt-preset-row">
              {API_PRESETS.map((preset) => (
                <QuietButton
                  className="mt-preset-chip"
                  key={preset.label}
                  onClick={() =>
                    setConfig((current) =>
                      current
                        ? {
                            ...current,
                            apiBaseUrl: preset.apiBaseUrl,
                            apiModel:
                              current.backend === "vision-llm" ? preset.visionModel : preset.textModel
                          }
                        : current
                    )
                  }
                >
                  {preset.label}
                </QuietButton>
              ))}
            </div>
          </SettingRow>

          <SettingRow htmlFor="mt-api-base" stacked title="API Base URL">
            <input
              className="mt-text-input"
              id="mt-api-base"
              onChange={(event) =>
                setConfig((current) => (current ? { ...current, apiBaseUrl: event.target.value } : current))
              }
              placeholder="https://api.openai.com/v1"
              type="url"
              value={config.apiBaseUrl}
            />
          </SettingRow>

          <SettingRow htmlFor="mt-api-model" stacked title="模型名称">
            <input
              className="mt-text-input"
              id="mt-api-model"
              onChange={(event) =>
                setConfig((current) => (current ? { ...current, apiModel: event.target.value } : current))
              }
              placeholder={config.backend === "vision-llm" ? "gpt-4o-mini / qwen2.5vl:7b" : "qwen2.5:7b / sakura-14b"}
              type="text"
              value={config.apiModel}
            />
          </SettingRow>

          <SettingRow
            description="密钥仅保存在系统凭据存储中，不会以明文写入磁盘配置文件。本地 Ollama / SakuraLLM 可留空。"
            htmlFor="mt-api-key"
            stacked
            title="API Key"
          >
            <div className="mt-key-row">
              <input
                autoComplete="off"
                className="mt-text-input"
                id="mt-api-key"
                onChange={(event) => {
                  setApiKeyInput(event.target.value);
                  if (event.target.value) setClearApiKeyPending(false);
                }}
                placeholder={
                  config.hasApiKey && !clearApiKeyPending
                    ? "已保存密钥（输入新密钥可覆盖）"
                    : "输入 API Key（可选）"
                }
                type="password"
                value={apiKeyInput}
              />
              {config.hasApiKey && !clearApiKeyPending ? (
                <QuietButton onClick={() => setClearApiKeyPending(true)}>清除密钥</QuietButton>
              ) : null}
            </div>
            <div className="mt-key-status">
              <span>
                状态：
                {clearApiKeyPending
                  ? "保存后清除已存密钥"
                  : apiKeyInput.trim()
                    ? "保存后更新密钥"
                    : config.hasApiKey
                      ? "已保存在凭据库"
                      : "未配置"}
              </span>
            </div>
          </SettingRow>

          <SettingRow
            description="可补充作品人名表、称呼或翻译风格偏好。"
            htmlFor="mt-custom-prompt"
            stacked
            title="自定义提示词（可选）"
          >
            <textarea
              className="mt-textarea"
              id="mt-custom-prompt"
              onChange={(event) =>
                setConfig((current) => (current ? { ...current, customPrompt: event.target.value } : current))
              }
              placeholder="例如：保持口语自然简洁，专有名词保留片假名音译…"
              value={config.customPrompt}
            />
          </SettingRow>
        </SettingsSection>
      ) : (
        <SettingsSection icon={<icons.Plug aria-hidden="true" size={14} />} id="mt-external" title="外部翻译服务">
          <SettingRow title="服务协议">
            <SettingsSegmented
              label="服务协议"
              onChange={(externalServerKind) =>
                setConfig((current) => (current ? { ...current, externalServerKind } : current))
              }
              options={EXTERNAL_SERVER_OPTIONS}
              value={config.externalServerKind}
            />
          </SettingRow>

          <SettingRow
            description="manga-translator-ui 默认 http://127.0.0.1:5003，Koharu 默认 http://127.0.0.1:8000。"
            htmlFor="mt-ext-url"
            stacked
            title="服务地址"
          >
            <input
              className="mt-text-input"
              id="mt-ext-url"
              onChange={(event) =>
                setConfig((current) =>
                  current ? { ...current, externalServerUrl: event.target.value } : current
                )
              }
              placeholder="http://127.0.0.1:5003"
              type="url"
              value={config.externalServerUrl}
            />
          </SettingRow>
        </SettingsSection>
      )}

      <SettingsSection icon={<icons.Settings2 aria-hidden="true" size={14} />} id="mt-behavior" title="浏览与性能">
        <SettingRow
          description="开启实时自动翻译时，后台提前预取后续页，翻页接近零等待。"
          title="实时预取页数"
        >
          <SettingsSegmented
            label="实时预取页数"
            onChange={(autoLookahead) =>
              setConfig((current) => (current ? { ...current, autoLookahead } : current))
            }
            options={LOOKAHEAD_OPTIONS}
            value={config.autoLookahead}
          />
        </SettingRow>

        <SettingRow
          description="预翻译整个文件夹时的后台并发任务数；交互翻页始终优先抢占。"
          title="文件夹预翻译并发"
        >
          <SettingsSegmented
            label="文件夹预翻译并发"
            onChange={(folderConcurrency) =>
              setConfig((current) => (current ? { ...current, folderConcurrency } : current))
            }
            options={CONCURRENCY_OPTIONS}
            value={config.folderConcurrency}
          />
        </SettingRow>

        <SettingRow htmlFor="mt-font-scale" title="译文字号缩放">
          <div className="mt-slider-row">
            <input
              id="mt-font-scale"
              max={1.6}
              min={0.7}
              onChange={(event) =>
                setConfig((current) =>
                  current ? { ...current, fontScale: Number(event.target.value) } : current
                )
              }
              step={0.05}
              type="range"
              value={config.fontScale}
            />
            <span className="mt-slider-value">{Math.round(config.fontScale * 100)}%</span>
          </div>
        </SettingRow>

        {config.backend === "local-onnx" ? (
          <>
            <SettingRow
              description="使用 Windows DirectML 在独显 / 核显上加速 ONNX 检测与 OCR，不可用时自动回退 CPU。"
              htmlFor="mt-use-gpu"
              title="GPU 加速 (DirectML)"
            >
              <SettingsSwitch
                checked={config.useGpu}
                id="mt-use-gpu"
                label="GPU 加速 (DirectML)"
                onChange={(useGpu) =>
                  setConfig((current) => (current ? { ...current, useGpu } : current))
                }
              />
            </SettingRow>

            <SettingRow
              description="启用后在下载了 LaMa 模型时生成干净的无字图层，否则使用气泡背景采样覆盖。"
              htmlFor="mt-use-inpainting"
              title="LaMa 气泡擦除修复"
            >
              <SettingsSwitch
                checked={config.useInpainting}
                id="mt-use-inpainting"
                label="LaMa 气泡擦除修复"
                onChange={(useInpainting) =>
                  setConfig((current) => (current ? { ...current, useInpainting } : current))
                }
              />
            </SettingRow>
          </>
        ) : null}

        <div className="mt-action-bar">
          <QuietButton disabled={clearingCache} onClick={() => void handleClearCache()}>
            {clearingCache ? "正在清理缓存…" : "清空翻译缓存"}
          </QuietButton>
          <div className="mt-action-group">
            <LiquidGlassButton
              disabled={saving}
              onClick={() => void handleSaveConfig()}
              tone="primary"
              type="button"
            >
              {saving ? "保存中…" : "保存配置"}
            </LiquidGlassButton>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection icon={<icons.Download aria-hidden="true" size={14} />} id="mt-models" title="本地模型下载管理">
        <div className="mt-inline-banner">
          <span>
            为避免自动占用磁盘与带宽，大型推理运行时与 ONNX 模型均不会自动下载；如需使用「本地 ONNX + 翻译」，请在此手动点击下载。
          </span>
        </div>

        <SettingRow
          description="下载 HuggingFace 模型时使用的镜像源；网络较慢时可切换到国内镜像。"
          htmlFor="mt-hf-mirror"
          stacked
          title="模型下载源"
        >
          <div className="mt-preset-row" style={{ marginBottom: 6 }}>
            <QuietButton
              active={config.huggingfaceMirror === "https://huggingface.co"}
              className="mt-preset-chip"
              onClick={() =>
                setConfig((current) =>
                  current ? { ...current, huggingfaceMirror: "https://huggingface.co" } : current
                )
              }
            >
              HuggingFace 官方
            </QuietButton>
            <QuietButton
              active={config.huggingfaceMirror === "https://hf-mirror.com"}
              className="mt-preset-chip"
              onClick={() =>
                setConfig((current) =>
                  current ? { ...current, huggingfaceMirror: "https://hf-mirror.com" } : current
                )
              }
            >
              HF-Mirror 国内镜像
            </QuietButton>
          </div>
          <input
            className="mt-text-input"
            id="mt-hf-mirror"
            onChange={(event) =>
              setConfig((current) =>
                current ? { ...current, huggingfaceMirror: event.target.value } : current
              )
            }
            placeholder="https://huggingface.co"
            type="url"
            value={config.huggingfaceMirror}
          />
        </SettingRow>

        <div className="mt-models-list">
          {models?.items.map((model) => {
            const status = modelStateLabel(model);
            const busy = busyModelId === model.id;
            const percent =
              model.totalBytes > 0
                ? Math.min(100, Math.round((model.downloadedBytes / model.totalBytes) * 100))
                : 0;
            return (
              <div className="mt-model-card" key={model.id}>
                <div className="mt-model-header">
                  <div className="mt-model-info">
                    <div className="mt-model-title-row">
                      <span className="mt-model-name">{model.name}</span>
                      <span className="mt-badge" data-tone={model.requiredForLocal ? "accent" : undefined}>
                        {model.requiredForLocal ? "本地必需" : "可选增强"}
                      </span>
                      <span className="mt-badge" data-tone={status.tone}>
                        {status.label}
                      </span>
                    </div>
                    <p className="mt-model-desc">{model.description}</p>
                    <div className="mt-model-meta">
                      <span>体积约 {formatBytes(model.sizeBytes)}</span>
                      {model.state === "downloading" && model.totalBytes > 0 ? (
                        <span>
                          已下载 {formatBytes(model.downloadedBytes)} / {formatBytes(model.totalBytes)}
                        </span>
                      ) : null}
                    </div>
                    {model.error ? (
                      <p className="mt-folder-job-error" style={{ margin: "4px 0 0" }}>
                        {model.error}
                      </p>
                    ) : null}
                  </div>
                  <div className="mt-model-actions">
                    {model.state === "downloading" ? (
                      <QuietButton
                        disabled={busy}
                        onClick={() => void handleDeleteOrCancelModel(model.id)}
                      >
                        取消下载
                      </QuietButton>
                    ) : model.state === "ready" ? (
                      <QuietButton
                        disabled={busy}
                        onClick={() => void handleDeleteOrCancelModel(model.id)}
                      >
                        删除
                      </QuietButton>
                    ) : (
                      <LiquidGlassButton
                        disabled={busy}
                        onClick={() => void handleDownloadModel(model.id)}
                        tone="primary"
                        type="button"
                      >
                        {model.state === "error" ? "重新下载" : "下载"}
                      </LiquidGlassButton>
                    )}
                  </div>
                </div>
                {model.state === "downloading" ? (
                  <div
                    aria-label={`${model.name} 下载进度 ${percent}%`}
                    aria-valuemax={100}
                    aria-valuemin={0}
                    aria-valuenow={percent}
                    className="mt-progress-track"
                    role="progressbar"
                  >
                    <div className="mt-progress-fill" style={{ width: `${percent}%` }} />
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        {models?.modelsDir ? (
          <div className="mt-models-dir">存储目录：{models.modelsDir}</div>
        ) : null}
      </SettingsSection>
    </div>
  );
}
