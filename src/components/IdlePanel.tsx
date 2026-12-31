'use client';

import { useEffect, useMemo, useState } from 'react';
import IdleLoops from '@/components/IdleLoops';
import { idleClipsByLook, nextLook, shuffled } from '@/lib/idle-clips';

const OPEN_KEY = 'idle-panel-open';
const WIDE_SCREEN = '(min-width: 1024px)';
const SLIDE_MS = 300;

function read(key: string): string | null {
    try { return localStorage.getItem(key); } catch { return null; /* private mode */ }
}
function write(key: string, value: string) {
    try { localStorage.setItem(key, value); } catch { /* private mode */ }
}

/**
 * Wide screens only: a panel at the right of the chat that plays the character's idle loops, with
 * a tab on its edge to slide it in and out. Nothing is rendered, and no video is loaded, on a
 * narrow screen, for a character without idle loops, or while `paused` (a call has its own).
 * Whether it is open is remembered per browser; the look shown is remembered per character.
 */
export default function IdlePanel({ characterId, characterName: rawName, paused = false }: { characterId: number; characterName: string; paused?: boolean }) {
    const characterName = rawName.trim();
    const [wide, setWide] = useState(false);
    const [open, setOpen] = useState(false);
    /** The players stay until the panel has slid shut. */
    const [playing, setPlaying] = useState(false);
    const [byLook, setByLook] = useState<Map<number, string[]>>(new Map());
    const [lookId, setLookId] = useState<number | null>(null);
    /** Width / height of the clips, so the panel is exactly as wide as the picture. */
    const [shape, setShape] = useState(2 / 3);

    useEffect(() => {
        const query = window.matchMedia(WIDE_SCREEN);
        const update = () => setWide(query.matches);
        update();
        query.addEventListener('change', update);
        setOpen(read(OPEN_KEY) === 'true');
        return () => query.removeEventListener('change', update);
    }, []);

    useEffect(() => {
        if (!wide) return;
        let cancelled = false;
        setByLook(new Map());
        setLookId(null);
        fetch(`/api/videos?characterId=${characterId}`)
            .then(res => (res.ok ? res.json() : []))
            .then(videos => {
                if (cancelled) return;
                const found = idleClipsByLook(videos);
                const ids = [...found.keys()];
                const kept = Number(read(`idle-panel-look-${characterId}`));
                setByLook(found);
                setLookId(ids.includes(kept) ? kept : ids[0] ?? null);
            })
            .catch(() => {});
        return () => { cancelled = true; };
    }, [characterId, wide]);

    useEffect(() => {
        if (open) { setPlaying(true); return; }
        const timer = setTimeout(() => setPlaying(false), SLIDE_MS);
        return () => clearTimeout(timer);
    }, [open]);

    const clips = useMemo(() => shuffled((lookId != null && byLook.get(lookId)) || []), [byLook, lookId]);
    const lookIds = [...byLook.keys()];

    if (!wide || paused || !clips.length) return null;

    const toggle = () => {
        write(OPEN_KEY, String(!open));
        setOpen(!open);
    };
    const changeLook = () => {
        const next = nextLook(lookIds, lookId);
        if (next == null) return;
        write(`idle-panel-look-${characterId}`, String(next));
        setLookId(next);
    };

    return (
        <aside className="flex shrink-0 border-l border-gray-700 bg-gray-800" aria-label={`${characterName}, idle video`}>
            <button
                type="button"
                onClick={toggle}
                aria-expanded={open}
                title={open ? 'Hide the video' : `Watch ${characterName}`}
                className="w-6 shrink-0 flex items-center justify-center text-gray-400 hover:text-white hover:bg-gray-700 transition-colors"
            >
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className={`w-4 h-4 transition-transform ${open ? '' : 'rotate-180'}`} aria-hidden>
                    <path fillRule="evenodd" d="M7.21 14.77a.75.75 0 01.02-1.06L11.168 10 7.23 6.29a.75.75 0 111.04-1.08l4.5 4.25a.75.75 0 010 1.08l-4.5 4.25a.75.75 0 01-1.06-.02z" clipRule="evenodd" />
                </svg>
            </button>
            <div
                className="overflow-hidden transition-[max-width] ease-out motion-reduce:transition-none"
                style={{ maxWidth: open ? '40vw' : 0, transitionDuration: `${SLIDE_MS}ms` }}
                // Closed, the buttons inside must not be reachable with the keyboard.
                inert={!open}
            >
                {/* The limit is repeated here: on a tall, narrow window the picture is cropped evenly instead of being cut off at the right, button included. */}
                <div className="group relative h-full max-w-[40vw] bg-black" style={{ aspectRatio: shape }}>
                    {playing && <IdleLoops key={clips.join('|')} clips={clips} onSize={(w, h) => setShape(w / h)} />}
                    {lookIds.length > 1 && (
                        <button
                            type="button"
                            onClick={changeLook}
                            className="absolute bottom-3 right-3 z-10 px-3 py-1.5 rounded-full bg-black/60 text-xs text-gray-200 hover:bg-black/80 hover:text-white opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
                        >
                            Next look
                        </button>
                    )}
                </div>
            </div>
        </aside>
    );
}
