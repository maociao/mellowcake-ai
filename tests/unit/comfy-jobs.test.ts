import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    adaptVideoWorkflow, applyVideoModels, extensionPoint, frameAt, jobState, joinClips, loadWorkflow, publicFile, queuePrompt,
} from '@/lib/comfy-jobs';

const json = (body: unknown, ok = true) => ({ ok, statusText: ok ? 'OK' : 'Bad Request', json: async () => body, text: async () => JSON.stringify(body) });

afterEach(() => vi.unstubAllGlobals());

describe('publicFile', () => {
    it('maps stored paths to files under public/', () => {
        expect(publicFile('/api/avatars/a.png')).toBe(path.join(process.cwd(), 'public', 'characters', 'a.png'));
        expect(publicFile('/videos/b.mp4')).toBe(path.join(process.cwd(), 'public', 'videos', 'b.mp4'));
    });
});

describe('the bundled workflows', () => {
    it('idle loop uses the look picture as both first and last frame', () => {
        const wf = loadWorkflow('mellowcake-ai-wan-idle-loop.json');
        expect(wf['17'].class_type).toBe('WanFirstLastFrameToVideo');
        expect(wf['17'].inputs.start_image).toEqual(['18', 0]);
        expect(wf['17'].inputs.end_image).toEqual(['18', 0]);
    });

    it('every node input points at a node that exists', () => {
        for (const name of fs.readdirSync(path.join(process.cwd(), 'comfy_workflows')).filter(f => f.endsWith('.json'))) {
            const wf = loadWorkflow(name);
            for (const [id, node] of Object.entries<any>(wf)) {
                for (const value of Object.values<any>(node.inputs || {})) {
                    if (Array.isArray(value) && typeof value[0] === 'string' && typeof value[1] === 'number') {
                        expect(wf[value[0]], `${name}: node ${id} links to missing node ${value[0]}`).toBeDefined();
                    }
                }
            }
        }
    });
});

describe('adaptVideoWorkflow', () => {
    const serverWith = (nodes: Record<string, unknown>) =>
        vi.fn(async (url: string) => {
            const name = decodeURIComponent(String(url).split('/object_info/')[1]);
            return json(name in nodes ? { [name]: nodes[name] } : {});
        });

    it('uses LoRA names as the server lists them and drops MagCache where it is missing', async () => {
        const wf = loadWorkflow('mellowcake-ai-wan-idle-loop.json');
        const lora = wf['11'].inputs.lora_name as string;
        const windowsName = lora.replace(/\//g, '\\');
        vi.stubGlobal('fetch', serverWith({
            [wf['11'].class_type]: { input: { required: { lora_name: [[windowsName, 'other.safetensors']] } } },
        }));

        await adaptVideoWorkflow(wf);

        expect(wf['11'].inputs.lora_name).toBe(windowsName);
        expect(wf['5']).toBeUndefined();
        expect(wf['6']).toBeUndefined();
        expect(wf['11'].inputs.model).toEqual(['1', 0]);
        expect(wf['12'].inputs.model).toEqual(['2', 0]);
        expect(wf['15'].inputs).toMatchObject({ steps: 4, start_at_step: 0, end_at_step: 2 });
        expect(wf['16'].inputs).toMatchObject({ steps: 4, start_at_step: 2, end_at_step: 4 });
    });

    it('keeps MagCache when the server has it', async () => {
        const wf = loadWorkflow('mellowcake-ai-wan-idle-loop.json');
        const steps = wf['15'].inputs.steps;
        vi.stubGlobal('fetch', serverWith({ MagCache: {} }));
        await adaptVideoWorkflow(wf);
        expect(wf['5'].class_type).toBe('MagCache');
        expect(wf['15'].inputs.steps).toBe(steps);
    });

    it('sends the workflow unchanged when the server cannot be asked', async () => {
        const wf = loadWorkflow('mellowcake-ai-wan-idle-loop.json');
        const before = JSON.stringify(wf);
        vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
        await adaptVideoWorkflow(wf);
        expect(JSON.stringify(wf)).toBe(before);
    });
});

describe('applyVideoModels', () => {
    it('gives the two samplers fresh seeds', () => {
        const wf = loadWorkflow('mellowcake-ai-wan-idle-loop.json');
        applyVideoModels(wf);
        expect(Number.isInteger(wf['15'].inputs.noise_seed)).toBe(true);
        expect(wf['1'].inputs.unet_name).toBeTruthy();
    });
});

describe('queuePrompt and jobState', () => {
    it('returns the prompt id, or the server\'s reason when it refuses', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => json({ prompt_id: 'abc' })));
        expect(await queuePrompt('http://comfy', {})).toBe('abc');
        vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'bad node' }, false)));
        await expect(queuePrompt('http://comfy', {})).rejects.toThrow(/refused.*bad node/);
    });

    const server = (history: unknown, queue: unknown = { queue_running: [], queue_pending: [] }) =>
        vi.fn(async (url: string) => json(String(url).includes('/history/') ? history : queue));

    it('reports a job that is still queued', async () => {
        vi.stubGlobal('fetch', server({}, { queue_running: [], queue_pending: [[0, 'p1', {}]] }));
        expect(await jobState('http://comfy', 'p1')).toEqual({ state: 'processing' });
    });

    it('reports a job the server no longer knows', async () => {
        vi.stubGlobal('fetch', server({}));
        expect(await jobState('http://comfy', 'p1')).toEqual({ state: 'unknown' });
    });

    it('finds a job that finished between the two questions', async () => {
        let asked = 0;
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
            if (!String(url).includes('/history/')) return json({ queue_running: [], queue_pending: [] });
            return json(asked++ === 0 ? {} : { p1: { outputs: { '9': {} } } });
        }));
        expect(await jobState('http://comfy', 'p1')).toEqual({ state: 'done', outputs: { '9': {} } });
    });

    it('reports a failed job with the server\'s message', async () => {
        vi.stubGlobal('fetch', server({ p1: { status: { status_str: 'error', messages: [['execution_error', { exception_message: 'out of memory' }]] } } }));
        expect(await jobState('http://comfy', 'p1')).toEqual({ state: 'failed', error: 'out of memory' });
    });

    it('reports a finished job with its outputs', async () => {
        vi.stubGlobal('fetch', server({ p1: { status: { status_str: 'success' }, outputs: { '7': { gifs: [{ filename: 'a.mp4' }] } } } }));
        expect(await jobState('http://comfy', 'p1')).toEqual({ state: 'done', outputs: { '7': { gifs: [{ filename: 'a.mp4' }] } } });
    });
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

describe.skipIf(!hasFfmpeg)('extending a clip (needs ffmpeg)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mellowcake-clip-'));
    const clip = (name: string, frames: number) => {
        const file = path.join(dir, name);
        execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=16', '-frames:v', String(frames), '-pix_fmt', 'yuv420p', file]);
        return file;
    };
    const frames = (file: string) =>
        parseInt(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file]).toString());

    it('takes over 40 frames before the end and grows the clip by 40 frames', async () => {
        const first = clip('first.mp4', 81);
        const second = clip('second.mp4', 81);
        const cut = await extensionPoint(first);
        expect(cut).toBe(40);

        const png = path.join(dir, 'mid.png');
        await frameAt(first, cut, png);
        expect(fs.statSync(png).size).toBeGreaterThan(0);

        const joined = path.join(dir, 'joined.mp4');
        await joinClips(first, cut, second, joined);
        expect(frames(joined)).toBe(121);
        // Extending the longer clip again continues from the middle of its last movement.
        expect(await extensionPoint(joined)).toBe(80);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('fails with a clear message for a file that is not a video', async () => {
        await expect(extensionPoint(path.join(dir, 'missing.mp4'))).rejects.toThrow('Could not read the idle loop');
    });
});
