# Manga Translator (`com.mangoo.manga-translator`)

Built-in Host-engine plugin providing non-destructive, browsing-only manga translation across Single, Manga Scroll, and Double-Page Spread preview modes.

## Backends

- **Vision LLM (`vision-llm`)**: Zero local model downloads; uses any OpenAI-compatible multimodal endpoint to locate and translate speech bubbles directly into structured overlay blocks.
- **Local ONNX + LLM (`local-onnx`)**: Koharu-inspired local pipeline using dynamically loaded ONNX Runtime (DirectML GPU or CPU) for `comic-text-detector`, `manga-ocr`, and optional `lama-manga` inpainting, paired with an OpenAI-compatible/Ollama/SakuraLLM text translator. All runtime and model weights are manually downloaded by the user from Plugin Settings.
- **External Server (`external-server`)**: Bridges to an already-running local `manga-translator-ui` or `koharu` HTTP server.

## Browsing Guarantees

- User image files are never modified; translated results and optional inpainted layers are cached exclusively under Mangoo's plugin data directory.
- Interactive browsing pages always preempt background folder pre-translation jobs.
