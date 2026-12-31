const int = (value: string | undefined, fallback: number) => {
    const n = parseInt(value || '', 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
};

const CHAT_MODEL = process.env.OLLAMA_CHAT_MODEL || 'fluffy/l3-8b-stheno-v3.2';

export const CONFIG = {
    OLLAMA_URL: process.env.OLLAMA_URL || 'http://127.0.0.1:11434',
    OLLAMA_CHAT_MODEL: CHAT_MODEL,
    // Model for background jobs (summaries, relationship profile, diary, keywords).
    // A plain instruct model follows these instructions better than a roleplay finetune.
    OLLAMA_UTILITY_MODEL: process.env.OLLAMA_UTILITY_MODEL || CHAT_MODEL,
    // Context window actually requested from Ollama. Without this Ollama silently truncates at its default.
    OLLAMA_NUM_CTX: int(process.env.OLLAMA_NUM_CTX, 12288),
    // Every 13 turns, write a Hindsight reflection into the character's lorebook. Off by default:
    // the diary and relationship profile cover this, and the generic keywords of those entries
    // crowded out hand-written lore. Reflections can still be triggered manually.
    PERIODIC_REFLECTION: process.env.PERIODIC_REFLECTION === 'true',
    // Memory capture, profile and diary updates wait until no chat request has arrived for this
    // many seconds, so the helper model never evicts the chat model mid-conversation. 0 = run at once.
    MAINTENANCE_IDLE_SECONDS: Math.max(0, parseInt(process.env.MAINTENANCE_IDLE_SECONDS || '120', 10) || 0),
    OLLAMA_KEEP_ALIVE: process.env.OLLAMA_KEEP_ALIVE || '30m',
    // Off by default: a memory-mapped load needs the whole model file to fit in free RAM and
    // becomes many times slower when it does not, enough to hit Ollama's load timeout.
    OLLAMA_USE_MMAP: process.env.OLLAMA_USE_MMAP === 'true',
    // When the chat model has been pushed off the graphics card, unload it and load it again once
    // the chat is quiet. 'false' for a machine where the model is meant to run partly on the CPU.
    OLLAMA_KEEP_ON_GPU: process.env.OLLAMA_KEEP_ON_GPU !== 'false',
    TTS_URL: process.env.TTS_URL || 'http://localhost:8000',
    // Speech to text for call mode; served by the TTS service unless pointed elsewhere.
    STT_URL: process.env.STT_URL || process.env.TTS_URL || 'http://localhost:8000',
    // Voice sampling steps during a call (normal playback uses 32). Fewer is faster.
    CALL_TTS_STEPS: Math.max(4, parseInt(process.env.CALL_TTS_STEPS || '16', 10) || 16),
    COMFY_URL: process.env.COMFY_URL || 'http://127.0.0.1:8188',
    // Video generation can run on a second machine's ComfyUI; defaults to the same one as images.
    COMFY_VIDEO_URL: process.env.COMFY_VIDEO_URL || process.env.COMFY_URL || 'http://127.0.0.1:8188',
    // Unload ComfyUI's models from VRAM after each generation so the chat model keeps the GPU.
    COMFY_FREE_AFTER_GENERATION: process.env.COMFY_FREE_AFTER_GENERATION !== 'false',
    COMFYUI_ROOT: process.env.COMFYUI_ROOT || '../ComfyUI',
    COMFY_IMAGE_MODEL: process.env.COMFY_IMAGE_MODEL || 'realcartoonRealistic_v17.safetensors',
    // How strongly the avatar steers the face in chat pictures (0 switches it off, about 1 is the useful maximum).
    COMFY_FACE_WEIGHT: Number(process.env.COMFY_FACE_WEIGHT ?? 0.75),
    // Internet search for characters. Needs the SearXNG service from scripts/setup-searxng.sh.
    WEB_SEARCH: process.env.WEB_SEARCH === 'true',
    // Reminders: characters that are allowed to may write to the user on a schedule.
    REMINDERS: process.env.REMINDERS !== 'false',
    // Contact given to the push services (Google, Mozilla) with each notification, as the
    // standard requires. A mailto: or https: address; it is never shown to anyone.
    PUSH_CONTACT: process.env.PUSH_CONTACT || 'mailto:admin@example.com',
    // Pictures sent in a chat are described by this vision model; empty switches the feature off.
    OLLAMA_VISION_MODEL: (process.env.OLLAMA_VISION_MODEL || '').trim(),
    // The vision model runs on the CPU by default, so it does not push the chat model off the GPU.
    VISION_ON_CPU: process.env.VISION_ON_CPU !== 'false',
    // With a Brave Search API key, Brave is asked first and SearXNG only when Brave fails.
    BRAVE_API_KEY: (process.env.BRAVE_API_KEY || '').trim(),
    SEARCH_URL: (process.env.SEARCH_URL || 'http://127.0.0.1:8890').replace(/\/+$/, ''),
    // How many result pages are opened and read, how many results are listed in all, and how
    // much text (in characters, about 3.5 per token) the findings may take up in the prompt.
    SEARCH_PAGES: Math.max(0, Number(process.env.SEARCH_PAGES ?? 3)),
    SEARCH_RESULTS: Math.max(1, Number(process.env.SEARCH_RESULTS ?? 5)),
    SEARCH_CONTEXT_CHARS: Math.max(500, Number(process.env.SEARCH_CONTEXT_CHARS ?? 4000)),
    SEARCH_TIMEOUT_MS: 15_000,
    SEARCH_PAGE_TIMEOUT_MS: 8_000,
    // Generated recordings and pictures that no message or character uses are deleted once they
    // are this many days old. 0 keeps everything.
    CLEANUP_AFTER_DAYS: Number(process.env.CLEANUP_AFTER_DAYS ?? 7),
    COMFY_VIDEO_UNET_HIGH: process.env.COMFY_VIDEO_UNET_HIGH || 'Wan2.2-I2V-A14B-HighNoise-Q4_K_M.gguf',
    COMFY_VIDEO_UNET_LOW: process.env.COMFY_VIDEO_UNET_LOW || 'Wan2.2-I2V-A14B-LowNoise-Q4_K_M.gguf',
    COMFY_VIDEO_VAE: process.env.COMFY_VIDEO_VAE || 'wan_2.1_vae.safetensors',
    COMFY_VIDEO_CLIP: process.env.COMFY_VIDEO_CLIP || 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
    // Full-body pictures for idle loops (Qwen-Image-Edit), made on the image ComfyUI.
    COMFY_LOOK_UNET: process.env.COMFY_LOOK_UNET || 'qwen-image-edit-2511-Q4_K_M.gguf',
    COMFY_LOOK_CLIP: process.env.COMFY_LOOK_CLIP || 'Qwen2.5-VL-7B-Instruct-UD-Q4_K_XL.gguf',
    COMFY_LOOK_VAE: process.env.COMFY_LOOK_VAE || 'qwen_image_vae.safetensors',
    LOG_LEVEL: process.env.LOG_LEVEL || 'info',
    LOG_LLM_PROMPTS: process.env.LOG_LLM_PROMPTS === 'true',
    LOG_COMFY_WORKFLOWS: process.env.LOG_COMFY_WORKFLOWS === 'true',
    SANITIZE_QUOTES: process.env.SANITIZE_QUOTES === 'true',
    // Memory tuning
    MEMORY_MAX_RESULTS: int(process.env.MEMORY_MAX_RESULTS, 10),
    MEMORY_RECALL_BUDGET: (process.env.MEMORY_RECALL_BUDGET || 'low') as 'low' | 'mid' | 'high',
    RELATIONSHIP_PROFILE: process.env.RELATIONSHIP_PROFILE !== 'false',
    DIARY: process.env.DIARY !== 'false',
    // Long-term memory is fed notes on each stretch of conversation, written by the chat model,
    // instead of the raw transcript. 'false' sends the transcript as before.
    MEMORY_DIGEST: process.env.MEMORY_DIGEST !== 'false',
    PAST_EXCERPTS: process.env.PAST_EXCERPTS !== 'false',
};
