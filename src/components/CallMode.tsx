'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { readEventStream } from '@/lib/stream-client';
import { nextSpeechChunk, speakableText } from '@/lib/call-speech';
import { Logger } from '@/lib/logger';

type CallState = 'connecting' | 'listening' | 'transcribing' | 'thinking' | 'speaking' | 'error';

interface CallModeProps {
    sessionId: number;
    character: { id: number; name: string; avatarPath?: string | null };
    personaId?: number | null;
    lorebooks?: string[];
    /** Sampling options for the chat request (temperature and so on). */
    options: Record<string, unknown>;
    trimLength?: number;
    /** Seconds of silence after speech before the utterance is sent. */
    silenceSeconds: number;
    onSilenceSecondsChange: (seconds: number) => void;
    onUserMessage: (message: any) => void;
    onAssistantMessage: (message: any) => void;
    onClose: () => void;
}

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
    const [muted, setMuted] = useState(false);
    const [speechDetected, setSpeechDetected] = useState(false);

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

    const playBuffer = (buffer: AudioBuffer) =>
        new Promise<void>(resolve => {
            const ctx = ctxRef.current;
            if (!ctx || !aliveRef.current) return resolve();
            const source = ctx.createBufferSource();
            source.buffer = buffer;
            source.connect(ctx.destination);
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

        let streamed = '';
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
                }),
                signal: abort.signal,
            });

            const done = await readEventStream(response, event => {
                if (event.type === 'user') {
                    p.onUserMessage(event.message);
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
                }
            });

            p.onAssistantMessage(done.assistantMessage);
            // The saved reply can be shorter than what was streamed (an unfinished last sentence is
            // cut), so the remainder is taken from the saved text whenever the two line up.
            const streamedSpeakable = speakableText(streamed, true);
            const savedSpeakable = speakableText(done.assistantMessage?.content || '', true);
            const lined = savedSpeakable.startsWith(streamedSpeakable.slice(0, consumed));
            const rest = (lined ? savedSpeakable : streamedSpeakable).slice(consumed).trim();
            setReply(lined ? savedSpeakable : streamedSpeakable);
            if (rest) speak(rest);

            await playing;
        } catch (e) {
            if (abort.signal.aborted || !aliveRef.current) return;
            Logger.error('[Call] Turn failed', e);
            await playing.catch(() => undefined);
            setError('That reply failed. Listening again.');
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
            streamRef.current?.getTracks().forEach(track => track.stop());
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

    const listening = state === 'listening';
    const ring = listening && !muted ? 1 + level * 0.25 : 1;

    return (
        <div className="fixed inset-0 z-50 bg-gray-950/95 flex flex-col items-center justify-between p-6 text-white">
            <div className="text-center mt-6">
                <div className="text-xl font-semibold">{character.name}</div>
                <div className="text-sm text-gray-400 mt-1">
                    {muted && listening ? 'Muted' : listening && speechDetected ? 'Listening… (hearing you)' : STATUS[state]}
                </div>
            </div>

            <div className="flex flex-col items-center gap-6 w-full max-w-md">
                <div
                    className={`relative w-40 h-40 rounded-full overflow-hidden bg-gray-700 transition-transform duration-100 ring-4 ${
                        state === 'speaking' ? 'ring-blue-500' : listening && !muted ? 'ring-green-500' : 'ring-gray-600'
                    }`}
                    style={{ transform: `scale(${ring})` }}
                >
                    {character.avatarPath ? (
                        <Image src={character.avatarPath} alt={character.name} fill className="object-cover" unoptimized />
                    ) : (
                        <div className="flex items-center justify-center h-full text-5xl">{character.name[0]}</div>
                    )}
                </div>

                <div className="w-full min-h-[7rem] text-center space-y-2">
                    {heard && <p className="text-sm text-gray-400 line-clamp-3">You: {heard}</p>}
                    {reply && <p className="text-base text-gray-100 line-clamp-5">{reply}</p>}
                    {error && <p className="text-sm text-red-400">{error}</p>}
                </div>
            </div>

            <div className="w-full max-w-md space-y-5 mb-4">
                <div className="flex items-center justify-center gap-2 text-xs text-gray-400">
                    <span>Send after silence of</span>
                    {SILENCE_CHOICES.map(seconds => (
                        <button
                            key={seconds}
                            onClick={() => props.onSilenceSecondsChange(seconds)}
                            className={`px-2 py-1 rounded-full border ${
                                props.silenceSeconds === seconds ? 'border-blue-500 text-white bg-blue-600/30' : 'border-gray-700 hover:border-gray-500'
                            }`}
                        >
                            {seconds}s
                        </button>
                    ))}
                </div>

                <div className="flex items-center justify-center gap-6">
                    <button
                        onClick={toggleMute}
                        disabled={state === 'error' || state === 'connecting'}
                        className={`w-14 h-14 rounded-full text-sm font-medium disabled:opacity-40 ${muted ? 'bg-yellow-600' : 'bg-gray-700 hover:bg-gray-600'}`}
                        title={muted ? 'Unmute the microphone' : 'Mute the microphone'}
                    >
                        {muted ? 'Unmute' : 'Mute'}
                    </button>
                    <button
                        onClick={hangUp}
                        className="w-20 h-20 rounded-full bg-red-600 hover:bg-red-500 text-sm font-semibold"
                        title="End the call"
                    >
                        End
                    </button>
                    <button
                        onClick={() => void finishUtterance()}
                        disabled={!listening || !speechDetected}
                        className="w-14 h-14 rounded-full bg-blue-600 hover:bg-blue-500 text-sm font-medium disabled:opacity-40"
                        title="Send what you said now, without waiting for the silence"
                    >
                        Send
                    </button>
                </div>
            </div>
        </div>
    );
}
