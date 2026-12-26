import fs from 'fs';
import path from 'path';
import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';

/** Small helpers for sending work to a ComfyUI server and collecting the result. */

export function loadWorkflow(name: string): any {
    return JSON.parse(fs.readFileSync(path.join(process.cwd(), 'comfy_workflows', name), 'utf-8'));
}

/** Turns a stored path such as /characters/a.png or /api/avatars/a.png into a file on disk. */
export function publicFile(storedPath: string): string {
    if (storedPath.startsWith('/api/avatars/')) {
        return path.join(process.cwd(), 'public', 'characters', storedPath.replace('/api/avatars/', ''));
    }
    return storedPath.startsWith('/') ? path.join(process.cwd(), 'public', storedPath) : storedPath;
}

export async function uploadImage(baseUrl: string, imagePath: string, filename: string): Promise<void> {
    const formData = new FormData();
    formData.append('image', new Blob([fs.readFileSync(imagePath)], { type: 'image/png' }), filename);
    formData.append('overwrite', 'true');
    const res = await fetch(`${baseUrl}/upload/image`, { method: 'POST', body: formData });
    if (!res.ok) throw new Error(`Failed to upload image: ${res.statusText}`);
}

export async function queuePrompt(baseUrl: string, workflow: any): Promise<string> {
    const res = await fetch(`${baseUrl}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: workflow }),
    });
    if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`ComfyUI refused the job: ${res.statusText} ${detail.slice(0, 400)}`);
    }
    return (await res.json()).prompt_id;
}

export type JobState =
    | { state: 'processing' }
    | { state: 'unknown' }
    | { state: 'failed'; error: string }
    | { state: 'done'; outputs: Record<string, any> };

export async function jobState(baseUrl: string, promptId: string): Promise<JobState> {
    const history = await (await fetch(`${baseUrl}/history/${promptId}`)).json();
    const entry = history[promptId];
    if (!entry) {
        const queue = await (await fetch(`${baseUrl}/queue`)).json();
        const queued = [...(queue.queue_running || []), ...(queue.queue_pending || [])].some((x: any) => x[1] === promptId);
        return { state: queued ? 'processing' : 'unknown' };
    }
    if (entry.status?.status_str === 'error') {
        const last = (entry.status.messages || []).find((m: any) => m[0] === 'execution_error');
        return { state: 'failed', error: last?.[1]?.exception_message || 'ComfyUI reported an error' };
    }
    return { state: 'done', outputs: entry.outputs || {} };
}

/** Saves one ComfyUI output file under public/<dir>/ and returns its stored path. */
export async function downloadOutput(
    baseUrl: string,
    file: { filename: string; subfolder?: string; type?: string },
    dir: string,
    savedName: string,
): Promise<string> {
    const query = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder || '', type: file.type || 'output' });
    const res = await fetch(`${baseUrl}/view?${query}`);
    if (!res.ok) throw new Error('Failed to download the result from ComfyUI');
    const target = path.join(process.cwd(), 'public', dir);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, savedName), Buffer.from(await res.arrayBuffer()));
    return `/${dir}/${savedName}`;
}

/**
 * The video ComfyUI may be a different install (another OS, a newer version). Fit a Wan workflow
 * to what that server offers: LoRA paths as it lists them (Windows uses backslashes), and no
 * MagCache where the node is not installed or no longer loads.
 */
export async function adaptVideoWorkflow(workflow: any): Promise<void> {
    const info = async (node: string) => {
        const res = await fetch(`${CONFIG.COMFY_VIDEO_URL}/object_info/${encodeURIComponent(node)}`);
        return res.ok ? (await res.json())[node] : undefined;
    };
    try {
        const norm = (name: string) => name.replace(/\\/g, '/').toLowerCase();
        for (const id of ['11', '12']) {
            const node = workflow[id];
            if (!node) continue;
            const listed: string[] = (await info(node.class_type))?.input?.required?.lora_name?.[0] || [];
            const match = listed.find((name) => norm(name) === norm(node.inputs.lora_name));
            if (match) node.inputs.lora_name = match;
        }

        if (workflow['5']?.class_type === 'MagCache' && !(await info('MagCache'))) {
            // Without MagCache, run the four steps the Lightning LoRA is made for.
            if (workflow['11']) workflow['11'].inputs.model = workflow['5'].inputs.model;
            if (workflow['12'] && workflow['6']) workflow['12'].inputs.model = workflow['6'].inputs.model;
            delete workflow['5'];
            delete workflow['6'];
            if (workflow['15']) Object.assign(workflow['15'].inputs, { steps: 4, start_at_step: 0, end_at_step: 2 });
            if (workflow['16']) Object.assign(workflow['16'].inputs, { steps: 4, start_at_step: 2, end_at_step: 4 });
            Logger.info('[Video] MagCache is not available on the video ComfyUI; using the 4-step workflow');
        }
    } catch (error) {
        Logger.warn('[Video] Could not check the video ComfyUI node list; sending the workflow unchanged', error);
    }
}

export function applyVideoModels(workflow: any): void {
    if (workflow['1']) workflow['1'].inputs.unet_name = CONFIG.COMFY_VIDEO_UNET_HIGH;
    if (workflow['2']) workflow['2'].inputs.unet_name = CONFIG.COMFY_VIDEO_UNET_LOW;
    if (workflow['8']) workflow['8'].inputs.vae_name = CONFIG.COMFY_VIDEO_VAE;
    if (workflow['20']) workflow['20'].inputs.clip_name = CONFIG.COMFY_VIDEO_CLIP;
    const seed = () => Math.floor(Math.random() * 1000000000000000);
    if (workflow['15']) workflow['15'].inputs.noise_seed = seed();
    if (workflow['16']) workflow['16'].inputs.noise_seed = seed();
}
