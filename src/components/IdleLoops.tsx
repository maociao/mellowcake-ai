'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * Idle loops that fill their container: behind a call, and in the side panel of a chat. Every loop of one look starts and ends on the same
 * picture, so one clip can follow another without a visible cut. Two stacked players take turns:
 * the one underneath already holds the next clip when the one on top ends.
 *
 * The next clip fades in on top while the finished one stays fully opaque underneath, so the
 * picture never gets darker. Fading the finished one out as well lets the dark background show
 * through half-way, which reads as a dip in brightness at the start of every loop.
 */
const IDLE_FADE_MS = 250;

export default function IdleLoops({ clips, fit = 'object-cover', shade = false, onSize }: { clips: string[]; fit?: string; shade?: boolean; onSize?: (width: number, height: number) => void }) {
    const players = [useRef<HTMLVideoElement>(null), useRef<HTMLVideoElement>(null)];
    const [sources, setSources] = useState([clips[0], clips[1 % clips.length]]);
    const [front, setFront] = useState(0);
    const position = useRef(0);
    const mounted = useRef(true);
    const reload = useRef<ReturnType<typeof setTimeout> | null>(null);
    const single = clips.length === 1;

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            if (reload.current) clearTimeout(reload.current);
        };
    }, []);

    // Runs when the new player has moved on top, before the browser paints it: fade it in over
    // the finished one.
    useLayoutEffect(() => {
        if (position.current === 0) return;
        players[front].current?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: IDLE_FADE_MS, easing: 'ease-out' });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [front]);

    const handleEnded = (slot: number) => {
        if (single || slot !== front) return;
        const other = 1 - slot;
        const next = players[other].current;
        if (!next) return;
        // A finished or freshly loaded player starts from its first frame. The finished player
        // keeps showing its last frame until the next one is really running.
        void next.play().then(() => {
            if (!mounted.current) return;
            position.current += 1;
            const upcoming = clips[(position.current + 1) % clips.length];
            setFront(other);
            // The finished player is underneath now. Once it is fully covered, load the clip
            // after this one into it.
            reload.current = setTimeout(() => {
                setSources(current => current.map((src, i) => (i === slot ? upcoming : src)));
            }, IDLE_FADE_MS + 150);
        }, () => {
            // The next clip cannot be played (deleted meanwhile, for one). A broken player on
            // top would never end and the loop would stop for good: play this one again and
            // line up the clip after the broken one.
            if (!mounted.current) return;
            position.current += 1;
            const upcoming = clips[(position.current + 1) % clips.length];
            setSources(current => current.map((src, i) => (i === other ? upcoming : src)));
            const current = players[slot].current;
            if (current) {
                current.currentTime = 0;
                void current.play().catch(() => {});
            }
        });
    };

    return (
        <div className="absolute inset-0 isolate pointer-events-none select-none" aria-hidden>
            {(single ? [0] : [0, 1]).map(slot => (
                <video
                    key={slot}
                    ref={players[slot]}
                    src={sources[slot]}
                    // Only the player on top starts by itself; the other waits for its turn.
                    autoPlay={slot === front}
                    loop={single}
                    muted
                    playsInline
                    preload="auto"
                    onEnded={() => handleEnded(slot)}
                    onLoadedMetadata={event => { const v = event.currentTarget; if (v.videoWidth && v.videoHeight) onSize?.(v.videoWidth, v.videoHeight); }}
                    className={`absolute inset-0 w-full h-full ${fit} ${slot === front ? 'z-[1]' : 'z-0'}`}
                />
            ))}
            {/* Behind a call: darker at the top and bottom, where the text is. */}
            {shade && <div className="absolute inset-0 z-[2] bg-gradient-to-b from-black/50 via-transparent via-25% to-black/85" />}
        </div>
    );
}
