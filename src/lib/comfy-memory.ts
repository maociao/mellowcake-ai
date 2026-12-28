import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';
import { fetchWithTimeout } from '@/lib/timeout';

/**
 * ComfyUI keeps the last checkpoint in VRAM indefinitely (about 2-3 GB for an SD model, far more
 * for video models). On a single GPU that pushes the chat model partly onto the CPU, so once a
 * generation has finished and nothing else is queued, ask ComfyUI to unload. The next generation
 * reloads the model, which costs a few seconds.
 */
export async function releaseComfyMemory(baseUrl: string = CONFIG.COMFY_URL): Promise<void> {
    if (!CONFIG.COMFY_FREE_AFTER_GENERATION) return;
    try {
        const queue = await (await fetchWithTimeout(`${baseUrl}/queue`)).json();
        if (queue.queue_running?.length || queue.queue_pending?.length) return;
        await fetchWithTimeout(`${baseUrl}/free`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ unload_models: true, free_memory: true }),
        });
    } catch (error) {
        Logger.warn('[ComfyUI] Could not release VRAM after generation', error);
    }
}
