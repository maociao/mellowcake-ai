import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';
import { fetchWithTimeout } from '@/lib/timeout';
import { generationsInFlight, warmModel } from '@/services/llm-service';
import { chatActive } from '@/services/chat-pipeline';

/**
 * Keeps the chat model on the graphics card.
 *
 * Ollama decides where a model goes at the moment it loads it, from the VRAM that is free right
 * then, and never revisits the decision. If something else holds the card at that moment (ComfyUI
 * with a checkpoint loaded, the utility model, or the chat model's own previous copy that has not
 * let go yet), the model lands on the CPU and stays there for as long as it keeps being used,
 * at a tenth of the speed, even after the card has emptied. The only cure is to unload it and
 * load it again, which is what this does while nobody is waiting for a reply.
 */

/** Below this share of the model in VRAM, it counts as pushed off the card. */
export const GPU_SHARE_WANTED = 0.9;
/** A reload has to gain at least this much, or it did not help. */
const SHARE_GAIN = 0.05;
/** Reloads that did not help before this gives up until the server restarts (a machine where the model cannot fit). */
export const MAX_USELESS_RELOADS = 3;
/** Wait between attempts once a reload did not help. */
export const RETRY_AFTER_MS = 30 * 60_000;
/** No reload while a chat request arrived this recently. */
const QUIET_MS = 90_000;

interface PlacementState {
    /** The check that is running now, shared by everyone who asks meanwhile. */
    running: Promise<PlacementResult> | null;
    /** The share of the model in VRAM after the last reload, or null when none was tried. */
    shareAfterReload: number | null;
    lastReloadAt: number;
    useless: number;
    timer: ReturnType<typeof setInterval> | null;
}

// On globalThis: route bundles each get their own copy of a module, and two copies must not reload at once.
const globalState = globalThis as unknown as { __mellowcakePlacement?: PlacementState };
const state: PlacementState = globalState.__mellowcakePlacement ??= { running: null, shareAfterReload: null, lastReloadAt: 0, useless: 0, timer: null };

export interface Placement {
    size: number;
    sizeVram: number;
}

/** Where Ollama has the model right now; null when it is not loaded or Ollama does not answer. */
export async function modelPlacement(model: string): Promise<Placement | null> {
    try {
        const response = await fetchWithTimeout(`${CONFIG.OLLAMA_URL}/api/ps`);
        if (!response.ok) return null;
        const models: { name?: string; model?: string; size?: number; size_vram?: number }[] = (await response.json())?.models || [];
        const bare = model.replace(/:latest$/, '');
        const found = models.find(m => [m.name, m.model].some(n => n && n.replace(/:latest$/, '') === bare));
        if (!found || !Number.isFinite(found.size) || !found.size || found.size <= 0) return null;
        return { size: found.size, sizeVram: Math.max(0, Number(found.size_vram) || 0) };
    } catch {
        return null;
    }
}

export const gpuShare = (placement: Placement) => Math.min(1, placement.sizeVram / placement.size);

/**
 * Whether a reload is worth trying for a model with this share in VRAM. `cardFreed`: the caller
 * knows memory has just been given back, so the wait after a reload that did not help is skipped.
 */
export function shouldReload(share: number, now: number = Date.now(), cardFreed: boolean = false): boolean {
    if (share >= GPU_SHARE_WANTED) return false;
    if (state.shareAfterReload === null) return true;
    // It was better after the last reload than it is now: something pushed it out since.
    if (share < state.shareAfterReload - SHARE_GAIN) return true;
    // The last reload left it like this. Try again later, a few times; the card may have been busy.
    return state.useless < MAX_USELESS_RELOADS && (cardFreed || now - state.lastReloadAt >= RETRY_AFTER_MS);
}

async function comfyBusyHere(): Promise<boolean> {
    // Only a ComfyUI on this machine competes for this card.
    for (const base of new Set([CONFIG.COMFY_URL, CONFIG.COMFY_VIDEO_URL])) {
        try {
            if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname)) continue;
            const queue = await (await fetchWithTimeout(`${base}/queue`)).json();
            if (queue.queue_running?.length || queue.queue_pending?.length) return true;
        } catch {
            // Not running: not in the way.
        }
    }
    return false;
}

/** 'gone' when the model has left memory, 'held' when Ollama keeps it (it is answering something), 'refused' on an error. */
async function unload(model: string): Promise<'gone' | 'held' | 'refused'> {
    const response = await fetchWithTimeout(`${CONFIG.OLLAMA_URL}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, prompt: '', keep_alive: 0 }),
    });
    await response.text();
    if (!response.ok) return 'refused';
    // Ollama answers before the memory is back. Loading into a card the old copy still holds is
    // exactly how a model ends up on the CPU, so wait until it is gone, and a moment longer.
    let gone = false;
    for (let i = 0; i < 20 && !gone; i++) {
        gone = !(await modelPlacement(model));
        if (!gone) await new Promise(resolve => setTimeout(resolve, settle.pollMs));
    }
    if (!gone) return 'held';
    await new Promise(resolve => setTimeout(resolve, settle.afterMs));
    return 'gone';
}

/** Waiting times around an unload; tests set them to zero. */
export const settle = { pollMs: 500, afterMs: 2000 };

export type PlacementResult = 'off' | 'fine' | 'not-loaded' | 'waiting' | 'busy' | 'reloaded' | 'no-better' | 'failed';

export interface RestoreOptions {
    now?: number;
    /** Called just before a reply is generated: the conversation is the reason to act, not a reason to wait. */
    messageWaiting?: boolean;
    /** Graphics memory has just been released (ComfyUI unloaded): worth another try at once. */
    cardFreed?: boolean;
}

/**
 * Puts the chat model back on the graphics card when it has been pushed off it. Does nothing
 * when the model is not loaded (nobody is chatting), when it is where it should be, while
 * Ollama is answering something or a generation on this machine is going on, or when earlier
 * reloads did not help. Never throws. Callers that arrive while a check is running get its result.
 */
export function restoreChatModel(reason: string, options: RestoreOptions = {}): Promise<PlacementResult> {
    if (!CONFIG.OLLAMA_KEEP_ON_GPU) return Promise.resolve('off');
    // Taken before the first await, so two callers can never both reload.
    state.running ??= restore(reason, options)
        .catch((error): PlacementResult => {
            Logger.warn(`[LLM] Could not move ${CONFIG.OLLAMA_CHAT_MODEL} back to the graphics card`, error);
            return 'failed';
        })
        .finally(() => { state.running = null; });
    return state.running;
}

/** True while the chat model is being unloaded and loaded again; other work for the card should wait. */
export function placementBusy(): boolean {
    return state.running !== null;
}

async function restore(reason: string, options: RestoreOptions): Promise<PlacementResult> {
    const now = options.now ?? Date.now();
    const model = CONFIG.OLLAMA_CHAT_MODEL;
    const before = await modelPlacement(model);
    if (!before) return 'not-loaded';
    const share = gpuShare(before);
    if (share >= GPU_SHARE_WANTED) {
        // Back where it belongs, by whatever route: a later drop counts afresh.
        state.shareAfterReload = share;
        state.useless = 0;
        return 'fine';
    }
    if (!shouldReload(share, now, options.cardFreed)) return 'waiting';
    // With a message waiting the reload is worth its 10 to 20 seconds: the reply would take
    // minutes on the CPU. Otherwise wait for the conversation to go quiet.
    if (!options.messageWaiting && chatActive(QUIET_MS)) return 'busy';
    // Ollama is answering something right now (a slow reply, a summary, a reminder): unloading
    // would at best do nothing until it finishes. The caller's own reply has not started yet.
    if (generationsInFlight() > 0) return 'busy';
    if (await comfyBusyHere()) return 'busy';

    Logger.warn(`[LLM] ${model} has only ${Math.round(share * 100)}% of itself on the graphics card (${reason}); loading it again`);
    const unloaded = await unload(model);
    // Still in use after all: nothing was tried, so nothing is counted.
    if (unloaded === 'held') return 'busy';
    // A message may have arrived while it was unloading; Ollama is then already loading it.
    if (unloaded === 'gone') await warmModel(model);
    const after = unloaded === 'gone' ? await modelPlacement(model) : null;
    const gained = after ? gpuShare(after) : share;
    const helped = !!after && (gained >= GPU_SHARE_WANTED || gained > share + SHARE_GAIN);
    // A failed attempt counts like one that did not help, or it would be repeated every minute.
    state.shareAfterReload = gained;
    state.lastReloadAt = now;
    state.useless = helped ? 0 : state.useless + 1;
    if (!after) {
        Logger.warn(`[LLM] Could not load ${model} again${unloaded === 'refused' ? ' (Ollama refused to unload it)' : ''}`);
        return 'failed';
    }
    if (helped) Logger.info(`[LLM] ${model} is back on the graphics card (${Math.round(gained * 100)}%)`);
    else Logger.warn(`[LLM] Loading ${model} again did not help (${Math.round(gained * 100)}% on the graphics card); ${state.useless >= MAX_USELESS_RELOADS ? 'giving up until the server restarts' : 'trying again later'}`);
    return helped ? 'reloaded' : 'no-better';
}

/** Checks once a minute. Cheap: one request to Ollama, and nothing more unless the model is on the CPU. */
export function startPlacementWatch() {
    if (state.timer || !CONFIG.OLLAMA_KEEP_ON_GPU) return;
    state.timer = setInterval(() => { void restoreChatModel('found by the regular check'); }, 60_000);
    state.timer.unref?.();
}

/** For tests. */
export function resetPlacementState() {
    state.running = null;
    state.shareAfterReload = null;
    state.lastReloadAt = 0;
    state.useless = 0;
}
