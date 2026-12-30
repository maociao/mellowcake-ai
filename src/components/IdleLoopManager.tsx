'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Logger } from '@/lib/logger';

interface Look { id: number; name: string; filePath: string; createdAt: string; outfit: string | null; scene: string | null; pose: string | null }
interface Clip { id: number; filePath: string; kind: string; lookId: number | null; enabled: boolean }
interface Job { type: 'look' | 'idle'; promptId: string; name?: string; lookId?: number; extendId?: number; startedAt: number; note?: string; outfit?: string; scene?: string; pose?: string }

interface Form { outfit: string; scene: string; pose: string; actions: Record<string, string> }

const POLL_MS = 6000;
const EMPTY_FORM: Form = { outfit: '', scene: '', pose: '', actions: {} };

/**
 * Full-body "looks" (one picture per outfit, made from the avatar) and the idle loops made from
 * them, which play behind the call screen. Jobs in progress are remembered in the browser, so
 * closing this dialog does not lose a result that takes many minutes to render.
 */
export function IdleLoopManager({ characterId }: { characterId: number }) {
    const storageKey = `idle-jobs-${characterId}`;
    const formKey = `idle-form-${characterId}`;
    const [looks, setLooks] = useState<Look[]>([]);
    const [clips, setClips] = useState<Clip[]>([]);
    const [jobs, setJobs] = useState<Job[]>([]);
    // What was typed is kept between generations (and visits), so a look can be retried with small changes.
    const [form, setForm] = useState<Form>(EMPTY_FORM);
    const [error, setError] = useState('');
    // The look whose idle loops are unrolled. One at a time, so only its videos are loaded and playing.
    const [openLook, setOpenLook] = useState<number | null>(null);
    // The picture or loop shown large for a closer look.
    const [zoom, setZoom] = useState<{ kind: 'image' | 'video'; src: string } | null>(null);

    useEffect(() => {
        if (!zoom) return;
        const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setZoom(null); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [zoom]);
    const jobsRef = useRef<Job[]>([]);
    // Requests the server has not answered yet. Starting a loop can take several seconds (a frame is
    // cut from the clip and uploaded first); until then the button must already count as pressed.
    type Starting = Omit<Job, 'promptId' | 'startedAt'>;
    const startingRef = useRef<Starting[]>([]);
    const [starting, setStarting] = useState<Starting[]>([]);

    const saveJobs = useCallback((next: Job[]) => {
        jobsRef.current = next;
        setJobs(next);
        try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* private mode */ }
    }, [storageKey]);

    const refresh = useCallback(async () => {
        try {
            const [lookRes, videoRes] = await Promise.all([
                fetch(`/api/looks?characterId=${characterId}`),
                fetch(`/api/videos?characterId=${characterId}`),
            ]);
            if (lookRes.ok) setLooks(await lookRes.json());
            if (videoRes.ok) setClips((await videoRes.json()).filter((v: Clip) => v.kind === 'idle'));
        } catch (e) {
            Logger.error('Idle loop fetch error:', e);
        }
    }, [characterId]);

    useEffect(() => {
        let stored: Job[] = [];
        try { stored = JSON.parse(localStorage.getItem(storageKey) || '[]'); } catch { /* ignore */ }
        jobsRef.current = stored;
        setJobs(stored);
        try { setForm({ ...EMPTY_FORM, ...JSON.parse(localStorage.getItem(formKey) || '{}') }); } catch { /* ignore */ }
        void refresh();

        // A check that is still waiting for an answer must not be joined by the next one.
        let checking = false;
        const timer = setInterval(async () => {
            if (!jobsRef.current.length || checking) return;
            checking = true;
            let changed = false;
            const remaining: Job[] = [];
            const snapshot = jobsRef.current;
            for (const job of snapshot) {
                try {
                    const query = new URLSearchParams({ promptId: job.promptId, characterId: String(characterId) });
                    if (job.type === 'look') {
                        query.set('name', job.name || '');
                        query.set('outfit', job.outfit || '');
                        query.set('scene', job.scene || '');
                        query.set('pose', job.pose || '');
                        if (job.lookId) query.set('lookId', String(job.lookId));
                    } else {
                        query.set('kind', 'idle');
                        query.set('lookId', String(job.lookId));
                        if (job.extendId) query.set('extendId', String(job.extendId));
                    }
                    const res = await fetch(`/api/${job.type === 'look' ? 'looks' : 'videos'}/status?${query}`);
                    const data = await res.json();
                    if (data.status === 'completed') { changed = true; continue; }
                    if (data.status === 'failed' || data.status === 'unknown') {
                        changed = true;
                        setError(`${job.type === 'look' ? 'Look' : 'Idle loop'} failed: ${data.error || 'the job is no longer in the ComfyUI queue'}`);
                        continue;
                    }
                } catch (e) {
                    Logger.error('Idle loop polling error', e);
                }
                remaining.push(job);
            }
            checking = false;
            if (changed) {
                // Jobs started while this check ran are kept.
                const known = new Set(snapshot.map(j => j.promptId));
                saveJobs([...remaining, ...jobsRef.current.filter(j => !known.has(j.promptId))]);
                void refresh();
            }
        }, POLL_MS);
        return () => clearInterval(timer);
    }, [characterId, storageKey, formKey, refresh, saveJobs]);

    const start = async (url: string, body: object, job: Starting) => {
        // A second press before the first was answered would queue the same render twice.
        if (startingRef.current.some(s => s.type === job.type && s.lookId === job.lookId)) return;
        const setPending = (next: Starting[]) => { startingRef.current = next; setStarting(next); };
        setPending([...startingRef.current, job]);
        setError('');
        try {
            const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Failed to start');
            // For a look the server answers with the text it used, which is stored with the finished picture.
            const { outfit, scene, pose } = data;
            saveJobs([...jobsRef.current, { ...job, ...(job.type === 'look' ? { outfit, scene, pose } : {}), promptId: data.promptId, startedAt: Date.now() }]);
        } catch (e: any) {
            setError(e.message);
        } finally {
            setPending(startingRef.current.filter(s => s !== job));
        }
    };

    const updateForm = (patch: Partial<Form>) => {
        setForm(prev => {
            const next = { ...prev, ...patch };
            try { localStorage.setItem(formKey, JSON.stringify(next)); } catch { /* private mode */ }
            return next;
        });
    };

    const lookName = () => [form.outfit.trim() || 'Same outfit as the avatar', form.pose.trim()].filter(Boolean).join(' · ');

    const createLook = () => {
        const { outfit, scene, pose } = form;
        void start('/api/looks', { characterId, outfit, scene, pose }, { type: 'look', name: lookName() });
    };

    /**
     * Makes the picture of a look again from the text in the boxes at the top, so it can be
     * adjusted between attempts. Only offered while the look has no idle loops.
     */
    const regenerateLook = (look: Look) => {
        const { outfit, scene, pose } = form;
        void start('/api/looks', { characterId, lookId: look.id, outfit, scene, pose }, { type: 'look', lookId: look.id, name: lookName() });
    };

    /** Puts the text a look was made from back into the boxes at the top. */
    const editLookText = (look: Look) => updateForm({ outfit: look.outfit || '', scene: look.scene || '', pose: look.pose || '' });

    const createLoop = (look: Look) => {
        setOpenLook(look.id);
        const action = (form.actions[look.id] || '').trim();
        void start(
            '/api/videos/generate',
            { characterId, kind: 'idle', lookId: look.id, action },
            { type: 'idle', lookId: look.id, name: action || look.name },
        );
    };

    /** Continues a loop from the middle of its last movement; the result is a new, longer loop next to the original. */
    const extendLoop = (look: Look, clip: Clip) => {
        const action = (form.actions[look.id] || '').trim();
        void start(
            '/api/videos/generate',
            { characterId, kind: 'idle', extendId: clip.id, action },
            { type: 'idle', lookId: look.id, extendId: clip.id, name: action || look.name },
        );
    };

    const toggleClip = async (clip: Clip) => {
        await fetch(`/api/videos/${clip.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: !clip.enabled }),
        });
        void refresh();
    };

    const remove = async (url: string, question: string) => {
        if (!confirm(question)) return;
        await fetch(url, { method: 'DELETE' });
        void refresh();
    };

    const minutes = (job: Job) => Math.max(0, Math.round((Date.now() - job.startedAt) / 60000));
    const busyLook = (lookId: number) => jobs.some(j => j.lookId === lookId) || starting.some(s => s.lookId === lookId);
    const startingLook = starting.some(s => s.type === 'look' && !s.lookId);
    const extending = (clipId: number) => jobs.some(j => j.extendId === clipId) || starting.some(s => s.extendId === clipId);
    const remaking = (lookId: number) => jobs.some(j => j.type === 'look' && j.lookId === lookId);

    return (
        <div className="bg-gray-700 p-4 rounded space-y-4">
            <div>
                <h4 className="font-bold">Call backgrounds</h4>
                <p className="text-xs text-gray-400 mt-1">
                    A look is a full-body picture made from the avatar. Idle loops made from a look play behind the call screen.
                    During a call, the loops switched on for one look are played in turn.
                </p>
            </div>

            <div className="bg-gray-800 p-3 rounded space-y-2">
                <input
                    value={form.outfit}
                    onChange={e => updateForm({ outfit: e.target.value })}
                    placeholder="Outfit (optional), e.g. white blouse, dark pencil skirt, black heels"
                    className="w-full bg-gray-900 border border-gray-600 rounded px-3 py-2 text-sm"
                />
                <input
                    value={form.scene}
                    onChange={e => updateForm({ scene: e.target.value })}
                    placeholder="Place (optional), e.g. a cosy living room in the evening"
                    className="w-full bg-gray-900 border border-gray-600 rounded px-3 py-2 text-sm"
                />
                <input
                    value={form.pose}
                    onChange={e => updateForm({ pose: e.target.value })}
                    placeholder="Pose (optional), e.g. one hand on the hip, leaning against the wall"
                    className="w-full bg-gray-900 border border-gray-600 rounded px-3 py-2 text-sm"
                />
                <button onClick={createLook} disabled={startingLook} className={`px-4 py-2 rounded text-white text-sm ${startingLook ? 'bg-gray-500 cursor-not-allowed' : 'bg-purple-600 hover:bg-purple-500'}`}>
                    {startingLook ? 'Starting…' : 'Create look'}
                </button>
            </div>

            {jobs.map(job => (
                <div key={job.promptId} className="text-sm text-yellow-400 animate-pulse">
                    {job.type === 'look' ? (job.lookId ? 'Regenerating look' : 'Creating look') : job.extendId ? 'Extending idle loop' : 'Rendering idle loop'}{job.name ? ` (${job.name})` : ''}… {minutes(job)} min so far.
                    {job.type === 'look' ? ' Usually about 5 minutes.' : ' This can take 15 minutes or more.'}
                </div>
            ))}
            {error && <div className="text-sm text-red-400">{error}</div>}

            <div className="space-y-4 max-h-[60vh] overflow-y-auto">
                {looks.map(look => {
                    const own = clips.filter(c => c.lookId === look.id);
                    return (
                        <div key={look.id} className="bg-gray-800 p-3 rounded">
                            <div className="flex gap-3">
                                <button
                                    type="button"
                                    onClick={() => setZoom({ kind: 'image', src: look.filePath })}
                                    aria-label="Show this look large"
                                    className="shrink-0 self-start cursor-zoom-in"
                                >
                                    {/* eslint-disable-next-line @next/next/no-img-element */}
                                    <img src={look.filePath} alt={look.name} className={`w-24 aspect-[15/26] object-cover rounded bg-black ${remaking(look.id) ? 'opacity-40 animate-pulse' : ''}`} />
                                </button>
                                <div className="flex-1 min-w-0 space-y-2">
                                    <div className="text-sm break-words">{look.name || 'Look'}</div>
                                    <input
                                        value={form.actions[look.id] || ''}
                                        onChange={e => updateForm({ actions: { ...form.actions, [look.id]: e.target.value } })}
                                        placeholder="Movement (optional), e.g. dances slowly, plays with her hair"
                                        className="w-full bg-gray-900 border border-gray-600 rounded px-2 py-1.5 text-xs"
                                    />
                                    <div className="flex flex-wrap gap-2">
                                        <button
                                            onClick={() => createLoop(look)}
                                            disabled={busyLook(look.id)}
                                            className={`text-xs px-3 py-2 rounded text-white ${busyLook(look.id) ? 'bg-gray-500 cursor-not-allowed' : 'bg-purple-600 hover:bg-purple-500'}`}
                                        >
                                            {remaking(look.id) ? 'Regenerating…' : busyLook(look.id) ? 'Rendering…' : 'Add idle loop'}
                                        </button>
                                        {own.length === 0 && (
                                            <button
                                                onClick={() => regenerateLook(look)}
                                                disabled={busyLook(look.id)}
                                                title="Makes this picture again from the outfit, place and pose in the boxes at the top, and replaces it. Available until the look has an idle loop."
                                                className={`text-xs px-3 py-2 rounded text-white ${busyLook(look.id) ? 'bg-gray-500 cursor-not-allowed' : 'bg-gray-600 hover:bg-gray-500'}`}
                                            >
                                                Regenerate
                                            </button>
                                        )}
                                        {look.outfit !== null && (
                                            <button
                                                onClick={() => editLookText(look)}
                                                title="Copies the outfit, place and pose this look was made from into the boxes at the top"
                                                className="text-xs px-3 py-2 rounded bg-gray-600 text-white hover:bg-gray-500"
                                            >
                                                Edit text
                                            </button>
                                        )}
                                        <button
                                            onClick={() => void remove(`/api/looks/${look.id}`, 'Delete this look and its idle loops?')}
                                            className="text-xs px-3 py-2 rounded bg-gray-600 text-red-300 hover:bg-gray-500"
                                        >
                                            Delete look
                                        </button>
                                    </div>
                                    {own.length > 0 ? (
                                        <button
                                            type="button"
                                            onClick={() => setOpenLook(openLook === look.id ? null : look.id)}
                                            aria-expanded={openLook === look.id}
                                            className="flex items-center gap-2 text-xs text-gray-300 hover:text-white py-1"
                                        >
                                            <span className={`inline-block transition-transform ${openLook === look.id ? 'rotate-90' : ''}`} aria-hidden="true">▸</span>
                                            {openLook === look.id ? 'Hide' : 'Show'} idle loops ({own.filter(c => c.enabled).length} of {own.length} used in calls)
                                        </button>
                                    ) : (
                                        <div className="text-xs text-gray-400">No idle loops yet</div>
                                    )}
                                </div>
                            </div>
                            {own.length > 0 && openLook === look.id && (
                                <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 mt-3">
                                    {own.map(clip => (
                                        <div key={clip.id} className="space-y-1">
                                            <video
                                                src={clip.filePath}
                                                onClick={() => setZoom({ kind: 'video', src: clip.filePath })}
                                                className={`w-full aspect-[15/26] object-cover rounded bg-black cursor-zoom-in ${clip.enabled ? '' : 'opacity-40'}`}
                                                muted loop playsInline autoPlay preload="metadata"
                                            />
                                            <div className="flex justify-between items-center gap-1">
                                                <button
                                                    onClick={() => void toggleClip(clip)}
                                                    className={`text-[11px] px-2 py-1 rounded ${clip.enabled ? 'bg-green-600 text-white' : 'bg-gray-600 text-gray-300'}`}
                                                >
                                                    {clip.enabled ? 'In calls' : 'Off'}
                                                </button>
                                                <button
                                                    onClick={() => void remove(`/api/videos/${clip.id}`, 'Delete this idle loop?')}
                                                    aria-label="Delete this idle loop"
                                                    className="text-red-400 hover:text-red-300 text-xs px-1"
                                                >
                                                    ✕
                                                </button>
                                            </div>
                                            <button
                                                onClick={() => extendLoop(look, clip)}
                                                disabled={busyLook(look.id)}
                                                title="Makes a longer copy of this loop: it carries on from the middle of the last movement, using the Movement text above"
                                                className={`w-full text-[11px] px-2 py-1 rounded ${busyLook(look.id) ? 'bg-gray-600 text-gray-400 cursor-not-allowed' : 'bg-gray-600 text-white hover:bg-gray-500'}`}
                                            >
                                                {extending(clip.id) ? 'Extending…' : 'Extend'}
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    );
                })}
                {looks.length === 0 && jobs.length === 0 && <p className="text-gray-500 text-center py-2 text-sm">No looks yet. Create one to start.</p>}
            </div>

            {zoom && createPortal(
                <div
                    role="dialog"
                    aria-modal="true"
                    aria-label="Large view. Click or tap anywhere to close."
                    onClick={() => setZoom(null)}
                    className="fixed inset-0 z-[200] bg-black/90 flex items-center justify-center p-2 cursor-zoom-out"
                >
                    {zoom.kind === 'image' ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={zoom.src} alt="" className="max-w-full max-h-full object-contain rounded" />
                    ) : (
                        <video src={zoom.src} className="max-w-full max-h-full object-contain rounded" muted loop playsInline autoPlay />
                    )}
                </div>,
                document.body,
            )}
        </div>
    );
}
