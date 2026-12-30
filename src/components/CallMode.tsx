'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Image from 'next/image';
import { readEventStream } from '@/lib/stream-client';
import { nextSpeechChunk, speakableText } from '@/lib/call-speech';
import { Logger } from '@/lib/logger';
import { reminderNoteLine, type ReminderNote } from '@/lib/reminder-note';

type CallState = 'connecting' | 'listening' | 'transcribing' | 'thinking' | 'speaking' | 'error';

interface CallModeProps {
    sessionId: number;
    character: { id: number; name: string; avatarPath?: string | null };
    personaId?: number | null;
    lorebooks?: string[];
    /** Sampling options for the chat request (temperature and so on). */
    options: Record<string, unknown>;
    trimLength?: number;
    /** Let the character look things up on the internet. */
    webSearch?: boolean;
    /** Seconds of silence after speech before the utterance is sent. */
    silenceSeconds: number;
    onSilenceSecondsChange: (seconds: number) => void;
    onUserMessage: (message: any) => void;
    onAssistantMessage: (message: any) => void;
    /** What the reply changed in the reminders; arrives a moment after the reply itself. */
    onReminderNotes?: (notes: unknown[]) => void;
    /** A turn failed part-way; the server may still have saved some of it. */
    onTurnFailed?: () => void;
    onClose: () => void;
}

interface AudioOutput { deviceId: string; label: string }
const OUTPUT_KEY = 'call-audio-output';

const TICK_MS = 50;
/** Speech must be heard for this long before an utterance counts as started (ignores clicks and bumps). */
const SPEECH_START_MS = 150;
/** With nothing said for this long the recording is restarted, so it never grows large. */
const IDLE_RESTART_MS = 20_000;
const HEARTBEAT_MS = 30_000;
const MIN_THRESHOLD = 0.012;
const SILENCE_CHOICES = [3, 5, 8];

const STATUS: Record<CallState, string> = {
    connecting: 'Connecting…',
    listening: 'Listening…',
    transcribing: 'Got it…',
    thinking: 'Thinking…',
    speaking: 'Speaking…',
    error: 'Call problem',
};

function pickMimeType(): string | undefined {
    if (typeof MediaRecorder === 'undefined') return undefined;
    return ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find(type => MediaRecorder.isTypeSupported(type));
}

/**
 * Full-screen idle loops behind the call. Every loop of one look starts and ends on the same
 * picture, so one clip can follow another without a visible cut. Two stacked players take turns:
 * the one underneath already holds the next clip when the one on top ends.
 *
 * The next clip fades in on top while the finished one stays fully opaque underneath, so the
 * picture never gets darker. Fading the finished one out as well lets the dark background show
 * through half-way, which reads as a dip in brightness at the start of every loop.
 */
const IDLE_FADE_MS = 250;

function IdleBackdrop({ clips }: { clips: string[] }) {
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
        void next.play().catch(() => {}).then(() => {
            if (!mounted.current) return;
            position.current += 1;
            const upcoming = clips[(position.current + 1) % clips.length];
            setFront(other);
            // The finished player is underneath now. Once it is fully covered, load the clip
            // after this one into it.
            reload.current = setTimeout(() => {
                setSources(current => current.map((src, i) => (i === slot ? upcoming : src)));
            }, IDLE_FADE_MS + 150);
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
                    className={`absolute inset-0 w-full h-full object-cover sm:object-contain ${slot === front ? 'z-[1]' : 'z-0'}`}
                />
            ))}
            <div className="absolute inset-0 z-[2] bg-gradient-to-b from-black/50 via-transparent via-25% to-black/85" />
        </div>
    );
}

/**
 * Hands-free voice call. Listens through the microphone, sends what was said once the speaker
 * has been silent for a while, and plays the reply sentence by sentence as it is generated.
 * The microphone is ignored while the character is speaking, so its own voice is never heard as input.
 */
export default function CallMode(props: CallModeProps) {
    const { character, onClose } = props;
    const [state, setState] = useState<CallState>('connecting');
    const [error, setError] = useState('');
    const [level, setLevel] = useState(0);
    const [heard, setHeard] = useState('');
    const [reply, setReply] = useState('');
    /** What the last reply changed in the reminders. */
    const [notes, setNotes] = useState<string[]>([]);
    const [muted, setMuted] = useState(false);
    const [speechDetected, setSpeechDetected] = useState(false);
    const [idleClips, setIdleClips] = useState<string[]>([]);
    const [outputs, setOutputs] = useState<AudioOutput[]>([]);
    const [outputId, setOutputId] = useState('');
    const [outputMenu, setOutputMenu] = useState(false);

    // Idle loops for the backdrop: the switched-on loops of one look per call, a different look each call.
    useEffect(() => {
        let cancelled = false;
        fetch(`/api/videos?characterId=${character.id}`)
            .then(res => (res.ok ? res.json() : []))
            .then((videos: any[]) => {
                const idle = videos.filter(v => v.kind === 'idle' && v.enabled !== false);
                if (cancelled || !idle.length) return;
                const lookIds = [...new Set(idle.map(v => v.lookId))];
                // A different look from the previous call, when there is more than one to choose from.
                const lastKey = `call-last-look-${character.id}`;
                let last: string | null = null;
                try { last = localStorage.getItem(lastKey); } catch { /* private mode */ }
                const fresh = lookIds.filter(id => String(id) !== last);
                const pool = fresh.length ? fresh : lookIds;
                const lookId = pool[Math.floor(Math.random() * pool.length)];
                try { localStorage.setItem(lastKey, String(lookId)); } catch { /* private mode */ }
                const chosen = idle.filter(v => v.lookId === lookId).map(v => v.filePath as string);
                setIdleClips(chosen.sort(() => Math.random() - 0.5));
            })
            .catch(() => {});
        return () => { cancelled = true; };
    }, [character.id]);


    // Everything the audio loop touches lives in refs: the loop must always see current values.
    const propsRef = useRef(props);
    propsRef.current = props;
    const stateRef = useRef<CallState>('connecting');
    const mutedRef = useRef(false);
    const aliveRef = useRef(true);
    const ctxRef = useRef<AudioContext | null>(null);
    const streamRef = useRef<MediaStream | null>(null);
    const analyserRef = useRef<AnalyserNode | null>(null);
    const recorderRef = useRef<MediaRecorder | null>(null);
    const chunksRef = useRef<Blob[]>([]);
    const sourceRef = useRef<AudioBufferSourceNode | null>(null);
    /** Where speech is sent: the context's own output, or a stream played by `sinkAudioRef` on a chosen device. */
    const outNodeRef = useRef<AudioNode | null>(null);
    const sinkAudioRef = useRef<HTMLAudioElement | null>(null);
    const abortRef = useRef<AbortController | null>(null);
    const wakeLockRef = useRef<any>(null);
    const vad = useRef({ listenStart: 0, lastVoice: 0, voicedMs: 0, started: false, noiseFloor: 0.004 });

    const setCallState = (next: CallState) => {
        stateRef.current = next;
        setState(next);
    };

    const fail = (message: string) => {
        setError(message);
        setCallState('error');
    };

    const startRecorder = () => {
        const stream = streamRef.current;
        if (!stream) return;
        chunksRef.current = [];
        const mimeType = pickMimeType();
        const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
        recorder.ondataavailable = event => {
            if (event.data.size > 0) chunksRef.current.push(event.data);
        };
        recorder.start();
        recorderRef.current = recorder;
    };

    /** Stops the recorder and resolves with what it captured. */
    const stopRecorder = () =>
        new Promise<Blob | null>(resolve => {
            const recorder = recorderRef.current;
            recorderRef.current = null;
            if (!recorder || recorder.state === 'inactive') return resolve(null);
            recorder.onstop = () => resolve(new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' }));
            recorder.stop();
        });

    const beginListening = () => {
        if (!aliveRef.current) return;
        const now = Date.now();
        vad.current = { ...vad.current, listenStart: now, lastVoice: 0, voicedMs: 0, started: false };
        setSpeechDetected(false);
        startRecorder();
        setCallState('listening');
    };

    /**
     * Sends the character's voice to one output (speaker, earpiece, Bluetooth...). Browsers differ:
     * some can re-route the audio context itself, others only an <audio> element, some neither.
     */
    const routeOutput = async (deviceId: string): Promise<boolean> => {
        const ctx = ctxRef.current as any;
        if (!ctx) return false;
        try {
            if (typeof ctx.setSinkId === 'function') {
                await ctx.setSinkId(deviceId);
                return true;
            }
            if (typeof (HTMLMediaElement.prototype as any).setSinkId !== 'function') return false;
            if (!sinkAudioRef.current) {
                const bridge = ctx.createMediaStreamDestination();
                const audio = new Audio();
                audio.srcObject = bridge.stream;
                sinkAudioRef.current = audio;
                outNodeRef.current = bridge;
            }
            await (sinkAudioRef.current as any).setSinkId(deviceId);
            await sinkAudioRef.current!.play();
            return true;
        } catch (e) {
            Logger.error('[Call] Could not switch the audio output', e);
            return false;
        }
    };

    const chooseOutput = async (device: AudioOutput) => {
        setOutputMenu(false);
        if (!(await routeOutput(device.deviceId))) return setError('This browser could not switch to that audio output.');
        setError('');
        setOutputId(device.deviceId);
        try { localStorage.setItem(OUTPUT_KEY, JSON.stringify(device)); } catch { /* private mode */ }
    };

    /** Lists the outputs the browser offers; called once the microphone is allowed (labels need that) and on changes. */
    const refreshOutputs = async (restore = false) => {
        try {
            const canRoute = 'setSinkId' in AudioContext.prototype || 'setSinkId' in HTMLMediaElement.prototype;
            if (!canRoute || !navigator.mediaDevices?.enumerateDevices) return;
            const found = (await navigator.mediaDevices.enumerateDevices())
                .filter(d => d.kind === 'audiooutput')
                .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Output ${i + 1}` }));
            if (!aliveRef.current) return;
            setOutputs(found);
            if (!restore) return;
            let saved: AudioOutput | null = null;
            try { saved = JSON.parse(localStorage.getItem(OUTPUT_KEY) || 'null'); } catch { /* ignore */ }
            // Device ids can change between visits, so fall back to the name.
            const match = saved && (found.find(d => d.deviceId === saved!.deviceId) || found.find(d => d.label === saved!.label));
            if (match && match.deviceId !== 'default' && await routeOutput(match.deviceId)) setOutputId(match.deviceId);
        } catch (e) {
            Logger.error('[Call] Could not list audio outputs', e);
        }
    };

    const playBuffer = (buffer: AudioBuffer) =>
        new Promise<void>(resolve => {
            const ctx = ctxRef.current;
            if (!ctx || !aliveRef.current) return resolve();
            const source = ctx.createBufferSource();
            source.buffer = buffer;
            source.connect(outNodeRef.current || ctx.destination);
            source.onended = () => {
                if (sourceRef.current === source) sourceRef.current = null;
                resolve();
            };
            sourceRef.current = source;
            source.start();
        });

    const fetchSpeech = async (text: string, signal: AbortSignal): Promise<AudioBuffer | null> => {
        try {
            const res = await fetch('/api/tts', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text, characterId: propsRef.current.character.id, fast: true }),
                signal,
            });
            if (!res.ok || !ctxRef.current) return null;
            return await ctxRef.current.decodeAudioData(await res.arrayBuffer());
        } catch (e) {
            if (!signal.aborted) Logger.error('[Call] Speech failed', e);
            return null;
        }
    };

    /** Sends what the user said and speaks the reply while it is still being written. */
    const sendTurn = async (text: string) => {
        const p = propsRef.current;
        const abort = new AbortController();
        abortRef.current = abort;
        setCallState('thinking');
        setReply('');
        setNotes([]);

        let streamed = '';
        let delivered = false;
        let consumed = 0; // how much of the speakable text has been handed to the voice
        let generating: Promise<unknown> = Promise.resolve();
        let playing: Promise<void> = Promise.resolve();

        const speak = (chunk: string) => {
            // One clip is generated at a time (they share the GPU); playback follows in order.
            const clip = (generating = generating.then(() => fetchSpeech(chunk, abort.signal))) as Promise<AudioBuffer | null>;
            playing = playing.then(async () => {
                const buffer = await clip;
                if (!buffer || !aliveRef.current || abort.signal.aborted) return;
                setCallState('speaking');
                await playBuffer(buffer);
            });
        };

        try {
            const response = await fetch('/api/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sessionId: p.sessionId,
                    content: text,
                    callMode: true,
                    model: null,
                    personaId: p.personaId,
                    lorebooks: p.lorebooks,
                    options: p.options,
                    trimLength: p.trimLength,
                    webSearch: p.webSearch,
                }),
                signal: abort.signal,
            });

            await readEventStream(response, event => {
                if (event.type === 'user') {
                    p.onUserMessage(event.message);
                } else if (event.type === 'reset') {
                    // The character is looking something up: start over with the real answer.
                    streamed = '';
                    consumed = 0;
                } else if (event.type === 'search') {
                    setReply(`Looking up “${event.query}”…`);
                } else if (event.type === 'token') {
                    streamed += event.text;
                    const speakable = speakableText(streamed, false);
                    setReply(speakable);
                    for (;;) {
                        const chunk = nextSpeechChunk(speakable, consumed, consumed === 0);
                        if (!chunk) break;
                        consumed = chunk.end;
                        speak(chunk.text);
                    }
                } else if (event.type === 'done') {
                    // Handled here and not after the stream has closed: the server keeps it open a
                    // little longer to see whether a reminder was asked for.
                    delivered = true;
                    p.onAssistantMessage(event.assistantMessage);
                    // The saved reply can be shorter than what was streamed (an unfinished last sentence is
                    // cut), so the remainder is taken from the saved text whenever the two line up.
                    const streamedSpeakable = speakableText(streamed, true);
                    const savedSpeakable = speakableText(event.assistantMessage?.content || '', true);
                    const lined = savedSpeakable.startsWith(streamedSpeakable.slice(0, consumed));
                    const rest = (lined ? savedSpeakable : streamedSpeakable).slice(consumed).trim();
                    setReply(lined ? savedSpeakable : streamedSpeakable);
                    if (rest) speak(rest);
                } else if (event.type === 'reminders' && Array.isArray(event.reminderNotes)) {
                    p.onReminderNotes?.(event.reminderNotes);
                    setNotes(event.reminderNotes.map((note: ReminderNote) => reminderNoteLine(note, p.character.name.trim())));
                }
            });

            await playing;
        } catch (e) {
            if (abort.signal.aborted || !aliveRef.current) return;
            Logger.error('[Call] Turn failed', e);
            await playing.catch(() => undefined);
            // A connection lost after the reply had arrived costs only the reminder note.
            if (!delivered) {
                setError('That reply failed. Listening again.');
                p.onTurnFailed?.();
            }
        }
        if (aliveRef.current && !abort.signal.aborted) beginListening();
    };

    /** The speaker has finished: transcribe the recording and send it. */
    const finishUtterance = async () => {
        if (stateRef.current !== 'listening') return;
        setCallState('transcribing');
        setError('');
        const blob = await stopRecorder();
        if (!aliveRef.current) return;
        if (!blob || blob.size === 0) return beginListening();
        try {
            const form = new FormData();
            form.append('audio', blob, 'utterance');
            const res = await fetch('/api/stt', { method: 'POST', body: form });
            if (!res.ok) throw new Error(`Transcription failed (${res.status})`);
            const text = String((await res.json()).text || '').trim();
            if (!aliveRef.current) return;
            // Nothing intelligible (a cough, background noise): keep listening.
            if (text.replace(/[^\p{L}\p{N}]/gu, '').length < 2) return beginListening();
            setHeard(text);
            await sendTurn(text);
        } catch (e) {
            Logger.error('[Call] Transcription failed', e);
            if (!aliveRef.current) return;
            setError('Could not understand that. Listening again.');
            beginListening();
        }
    };
    const finishRef = useRef(finishUtterance);
    finishRef.current = finishUtterance;

    const hangUp = useCallback(() => {
        aliveRef.current = false;
        abortRef.current?.abort();
        try { sourceRef.current?.stop(); } catch { /* already stopped */ }
        try { if (recorderRef.current?.state !== 'inactive') recorderRef.current?.stop(); } catch { /* already stopped */ }
        streamRef.current?.getTracks().forEach(track => track.stop());
        ctxRef.current?.close().catch(() => undefined);
        wakeLockRef.current?.release?.().catch(() => undefined);
        onClose();
    }, [onClose]);

    // Set up the microphone and the listening loop once, when the call opens.
    useEffect(() => {
        aliveRef.current = true;
        let tick: ReturnType<typeof setInterval> | null = null;
        let heartbeat: ReturnType<typeof setInterval> | null = null;
        let lastLevelUpdate = 0;

        const beat = () => fetch('/api/call/heartbeat', { method: 'POST' }).catch(() => undefined);

        const loop = () => {
            const analyser = analyserRef.current;
            if (!analyser) return;
            const samples = new Float32Array(analyser.fftSize);
            analyser.getFloatTimeDomainData(samples);
            let sum = 0;
            for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
            const rms = Math.sqrt(sum / samples.length);

            const now = Date.now();
            if (now - lastLevelUpdate > 100) {
                lastLevelUpdate = now;
                setLevel(Math.min(1, rms * 12));
            }
            if (stateRef.current !== 'listening' || mutedRef.current) return;

            const v = vad.current;
            const threshold = Math.max(MIN_THRESHOLD, v.noiseFloor * 3);
            if (rms > threshold) {
                v.voicedMs += TICK_MS;
                if (v.voicedMs >= SPEECH_START_MS) {
                    v.lastVoice = now;
                    if (!v.started) {
                        v.started = true;
                        setSpeechDetected(true);
                    }
                }
            } else {
                v.voicedMs = Math.max(0, v.voicedMs - TICK_MS);
                v.noiseFloor = v.noiseFloor * 0.95 + rms * 0.05; // follow the room's background level
            }

            const silenceMs = propsRef.current.silenceSeconds * 1000;
            if (v.started && now - v.lastVoice >= silenceMs) {
                void finishRef.current();
            } else if (!v.started && now - v.listenStart > IDLE_RESTART_MS) {
                // Nothing said yet: throw the recording away and start a fresh one.
                void stopRecorder().then(() => {
                    if (aliveRef.current && stateRef.current === 'listening') beginListening();
                });
            }
        };

        const onDevices = () => void refreshOutputs();

        (async () => {
            try {
                if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
                    return fail('This browser cannot use the microphone here. Calls need a secure (https) connection.');
                }
                const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
                const ctx: AudioContext = new AudioContextClass();
                ctxRef.current = ctx;
                await ctx.resume();
                const stream = await navigator.mediaDevices.getUserMedia({
                    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
                });
                if (!aliveRef.current) return stream.getTracks().forEach(track => track.stop());
                streamRef.current = stream;
                const analyser = ctx.createAnalyser();
                analyser.fftSize = 2048;
                ctx.createMediaStreamSource(stream).connect(analyser);
                analyserRef.current = analyser;
                try {
                    wakeLockRef.current = await (navigator as any).wakeLock?.request('screen');
                } catch { /* the screen may dim; the call still works while the app is visible */ }

                void refreshOutputs(true);
                navigator.mediaDevices.addEventListener?.('devicechange', onDevices);

                void beat();
                heartbeat = setInterval(beat, HEARTBEAT_MS);
                tick = setInterval(loop, TICK_MS);
                beginListening();
            } catch (e: any) {
                Logger.error('[Call] Could not start', e);
                fail(e?.name === 'NotAllowedError'
                    ? 'Microphone access was denied. Allow it for this site and try again.'
                    : 'Could not start the call: no microphone available.');
            }
        })();

        return () => {
            aliveRef.current = false;
            if (tick) clearInterval(tick);
            if (heartbeat) clearInterval(heartbeat);
            abortRef.current?.abort();
            try { sourceRef.current?.stop(); } catch { /* already stopped */ }
            // Leaving with the browser's back button skips the hang-up button, so everything the
            // call opened is closed here as well.
            try { if (recorderRef.current?.state !== 'inactive') recorderRef.current?.stop(); } catch { /* already stopped */ }
            streamRef.current?.getTracks().forEach(track => track.stop());
            if (ctxRef.current?.state !== 'closed') ctxRef.current?.close().catch(() => undefined);
            navigator.mediaDevices?.removeEventListener?.('devicechange', onDevices);
            sinkAudioRef.current?.pause();
            wakeLockRef.current?.release?.().catch(() => undefined);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const toggleMute = () => {
        const next = !muted;
        mutedRef.current = next;
        setMuted(next);
        streamRef.current?.getAudioTracks().forEach(track => { track.enabled = !next; });
    };

    // Call length, shown under the name.
    const [seconds, setSeconds] = useState(0);
    useEffect(() => {
        const timer = setInterval(() => setSeconds(value => value + 1), 1000);
        return () => clearInterval(timer);
    }, []);
    const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

    // The page behind must not scroll or show through while the call is open.
    useEffect(() => {
        const previous = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        return () => { document.body.style.overflow = previous; };
    }, []);

    const listening = state === 'listening';
    const speaking = state === 'speaking';
    const hearing = listening && !muted;
    const ring = hearing ? 1 + level * 0.18 : 1;
    const status = muted && listening ? 'Muted' : listening && speechDetected ? 'Hearing you…' : STATUS[state];
    const accent = speaking ? 'ring-blue-500' : hearing ? 'ring-green-500' : state === 'error' ? 'ring-red-500' : 'ring-gray-600';
    const label = 'mt-2 block text-sm text-gray-300';
    const currentOutput = (outputs.find(d => d.deviceId === outputId) || outputs[0])?.label || 'Speaker';

    // Rendered on the body so nothing in the chat page can sit above it or clip it.
    return createPortal(
        <div
            role="dialog"
            aria-modal="true"
            aria-label={`Call with ${character.name}`}
            className="fixed inset-0 z-[1000] flex flex-col items-center bg-gray-950 text-white overflow-hidden"
            style={{ paddingTop: 'max(1.5rem, env(safe-area-inset-top))', paddingBottom: 'max(1.5rem, env(safe-area-inset-bottom))' }}
        >
            {character.avatarPath && (
                <Image
                    src={character.avatarPath}
                    alt=""
                    fill
                    aria-hidden
                    className="object-cover blur-3xl scale-125 opacity-25 pointer-events-none select-none"
                    unoptimized
                />
            )}
            {idleClips.length > 0 && <IdleBackdrop clips={idleClips} />}

            {/* With an idle loop the name moves to a corner, so it does not cover the face. */}
            <div className={`relative px-6 ${idleClips.length ? 'self-start text-left [text-shadow:0_1px_4px_rgb(0_0_0)]' : 'text-center pt-4'}`}>
                <div className={idleClips.length ? 'text-lg font-semibold' : 'text-2xl font-semibold'}>{character.name}</div>
                <div className={`text-gray-300 ${idleClips.length ? 'text-sm' : 'text-base mt-1'}`} aria-live="polite">{status}</div>
                <div className={`text-sm tabular-nums ${idleClips.length ? 'text-gray-300' : 'text-gray-500 mt-1'}`}>{clock}</div>
            </div>

            <div className={`relative flex-1 min-h-0 w-full max-w-lg flex flex-col items-center gap-6 px-6 ${idleClips.length ? 'justify-end pb-4' : 'justify-center'}`}>
                <div className={`relative shrink-0 ${idleClips.length ? 'hidden' : ''}`}>
                    {(speaking || (hearing && speechDetected)) && (
                        <span className={`absolute inset-0 rounded-full animate-ping opacity-30 ${speaking ? 'bg-blue-500' : 'bg-green-500'}`} />
                    )}
                    <div
                        className={`relative w-52 h-52 sm:w-64 sm:h-64 rounded-full overflow-hidden bg-gray-800 ring-4 shadow-2xl transition-transform duration-100 ${accent}`}
                        style={{ transform: `scale(${ring})` }}
                    >
                        {character.avatarPath ? (
                            <Image src={character.avatarPath} alt={character.name} fill className="object-cover" unoptimized />
                        ) : (
                            <div className="flex items-center justify-center h-full text-7xl">{character.name[0]}</div>
                        )}
                    </div>
                </div>

                <div className={`w-full overflow-y-auto text-center space-y-2 ${idleClips.length ? 'max-h-[22vh] [text-shadow:0_1px_4px_rgb(0_0_0)]' : 'min-h-[6rem] max-h-[30vh]'}`}>
                    {heard && <p className="text-sm text-gray-400">You: {heard}</p>}
                    {reply && <p className="text-lg leading-snug text-gray-100">{reply}</p>}
                    {notes.map((line, i) => <p key={i} role="status" className="text-sm text-emerald-300/90">{line}</p>)}
                    {error && <p className="text-sm text-red-400">{error}</p>}
                </div>
            </div>

            {outputs.length > 0 && (
                <div className="absolute right-4 z-10 text-right" style={{ top: 'max(1.25rem, env(safe-area-inset-top))' }}>
                    <button
                        onClick={() => setOutputMenu(open => !open)}
                        aria-haspopup="listbox"
                        aria-expanded={outputMenu}
                        aria-label={`Audio output: ${currentOutput}. Change`}
                        className="inline-flex items-center gap-2 max-w-[11rem] px-3 py-2 rounded-full bg-gray-800/80 hover:bg-gray-700 text-sm"
                    >
                        <svg viewBox="0 0 24 24" className="w-5 h-5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M4 9v6h4l5 4V5L8 9H4zM16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" />
                        </svg>
                        <span className="truncate">{currentOutput}</span>
                    </button>
                    {outputMenu && (
                        <ul role="listbox" aria-label="Audio output" className="mt-2 w-64 max-w-[80vw] ml-auto rounded-lg bg-gray-800 border border-gray-700 shadow-xl overflow-hidden text-left">
                            {outputs.map(device => {
                                const selected = device.deviceId === (outputId || outputs[0].deviceId);
                                return (
                                    <li key={device.deviceId} role="option" aria-selected={selected}>
                                        <button
                                            onClick={() => void chooseOutput(device)}
                                            className={`w-full px-4 py-3 text-sm text-left hover:bg-gray-700 ${selected ? 'text-white bg-blue-600/30' : 'text-gray-300'}`}
                                        >
                                            {device.label}
                                        </button>
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                </div>
            )}

            <div className="relative w-full max-w-lg px-6 space-y-6">
                <div className="flex items-center justify-center gap-2 text-sm text-gray-400">
                    <span>Send after</span>
                    {SILENCE_CHOICES.map(choice => (
                        <button
                            key={choice}
                            onClick={() => props.onSilenceSecondsChange(choice)}
                            className={`min-w-[3rem] px-3 py-2 rounded-full border ${
                                props.silenceSeconds === choice ? 'border-blue-500 text-white bg-blue-600/40' : 'border-gray-700 hover:border-gray-500'
                            }`}
                        >
                            {choice}s
                        </button>
                    ))}
                    <span>of silence</span>
                </div>

                <div className="flex items-start justify-center gap-8 sm:gap-10">
                    <div className="text-center">
                        <button
                            onClick={toggleMute}
                            disabled={state === 'error' || state === 'connecting'}
                            aria-label={muted ? 'Unmute the microphone' : 'Mute the microphone'}
                            className={`w-20 h-20 rounded-full flex items-center justify-center disabled:opacity-40 ${muted ? 'bg-yellow-600' : 'bg-gray-700 hover:bg-gray-600'}`}
                        >
                            <svg viewBox="0 0 24 24" className="w-9 h-9" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                                <rect x="9" y="3" width="6" height="11" rx="3" />
                                <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
                                {muted && <path d="M4 4l16 16" />}
                            </svg>
                        </button>
                        <span className={label}>{muted ? 'Unmute' : 'Mute'}</span>
                    </div>
                    <div className="text-center">
                        <button
                            onClick={hangUp}
                            aria-label="End the call"
                            className="w-24 h-24 rounded-full flex items-center justify-center bg-red-600 hover:bg-red-500 shadow-lg"
                        >
                            <svg viewBox="0 0 24 24" className="w-11 h-11 rotate-[135deg]" fill="currentColor">
                                <path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25c1.1.37 2.3.57 3.6.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.3.2 2.5.57 3.6a1 1 0 0 1-.25 1z" />
                            </svg>
                        </button>
                        <span className={label}>End</span>
                    </div>
                    <div className="text-center">
                        <button
                            onClick={() => void finishUtterance()}
                            disabled={!listening || !speechDetected}
                            aria-label="Send what you said now, without waiting for the silence"
                            className="w-20 h-20 rounded-full flex items-center justify-center bg-blue-600 hover:bg-blue-500 disabled:opacity-40"
                        >
                            <svg viewBox="0 0 24 24" className="w-9 h-9" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M5 12h14M13 6l6 6-6 6" />
                            </svg>
                        </button>
                        <span className={label}>Send</span>
                    </div>
                </div>
            </div>
        </div>,
        document.body
    );
}
