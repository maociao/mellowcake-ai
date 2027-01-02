'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import PromptLog from '@/components/PromptLog';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { AttachButtons, AttachedPreviews, SentPicture, isSentPicture, usePictureAttachments } from '@/components/PictureAttach';
import { isAbort, waitForImage } from '@/lib/image-job';
import { Logger } from '@/lib/logger';
import { isOwnPicture } from '@/lib/own-picture';
import { useSettingsStore } from '@/lib/store/settings-store';
import { readEventStream, visibleStreamText } from '@/lib/stream-client';
import { stripImageCommands } from '@/lib/text-utils';

interface CastMember { id: number; name: string; avatarPath: string | null; appearance: string | null }
interface Persona { id: number; name: string; avatarPath: string | null; description: string | null }
interface Session { id: number; name: string | null; scenario: string | null; userPresent: boolean | null; webSearch: boolean | null }
interface Line {
    id: number;
    role: 'user' | 'assistant' | 'system';
    content: string;
    name?: string | null;
    characterId?: number | null;
    direction?: string | null;
    swipes?: string | null;
    currentIndex?: number | null;
    audioPaths?: string | null;
    sources?: string | null;
    promptUsed?: string | null;
}
interface View { session: Session; cast: CastMember[]; persona: Persona | null; messages: Line[]; webSearchAvailable?: boolean }

const TURN_CHOICES = [2, 4, 6, 8, 12];
const TAG = /\[GENERATE_IMAGE:\s*(.+?)\]/;
/** Whether a description names this person: their first name as a whole word ("Al" is not in "wall"). */
const names = (description: string, name: string) => {
    const first = name.trim().split(/\s+/)[0];
    return first.length > 0 && new RegExp(`(^|[^\\p{L}])${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}])`, 'iu').test(description);
};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function Face({ src, name, size = 'w-8 h-8' }: { src: string | null | undefined; name: string; size?: string }) {
    return (
        <div className={`${size} rounded-full overflow-hidden relative flex-shrink-0 bg-gray-700`}>
            <Image src={src || '/placeholder.png'} alt={name} fill className="object-cover" unoptimized />
        </div>
    );
}

export default function MeetingPage() {
    const router = useRouter();
    const id = Number(useParams<{ id: string }>().id);
    const { temperature, top_p, top_k, min_p, num_predict, trimLength, defaultLongTemperature } = useSettingsStore();

    const [view, setView] = useState<View | null>(null);
    const [missing, setMissing] = useState(false);
    const [input, setInput] = useState('');
    const [mode, setMode] = useState<'say' | 'direct'>('say');
    const [turns, setTurns] = useState(4);
    /** Who is writing a line right now, and what has arrived of it. */
    const [writing, setWriting] = useState<{ speakerId: number; text: string; lineId?: number } | null>(null);
    const [autoLeft, setAutoLeft] = useState(0);
    const [viewing, setViewing] = useState(false);
    const [searchingFor, setSearchingFor] = useState('');
    const [notice, setNotice] = useState('');
    const [showScene, setShowScene] = useState(false);
    const [sceneDraft, setSceneDraft] = useState('');
    const [editing, setEditing] = useState<{ id: number; text: string } | null>(null);
    const [confirmDelete, setConfirmDelete] = useState<number | null>(null);
    const [failedImages, setFailedImages] = useState<Record<number, string>>({});
    const [audioBusy, setAudioBusy] = useState<number | null>(null);
    const [playing, setPlaying] = useState<number | null>(null);
    /** Versions of lines read aloud since the page was opened ("id:version"): their audio is kept, so it can be made again. */
    const [heard, setHeard] = useState<string[]>([]);
    const [copied, setCopied] = useState<number | null>(null);
    const [viewingPrompt, setViewingPrompt] = useState<string | null>(null);
    /** Lines whose picture is being painted again. */
    const [repainting, setRepainting] = useState<number[]>([]);

    const pictures = usePictureAttachments();
    const busyRef = useRef(false);
    const stopRef = useRef(false);
    const bottomRef = useRef<HTMLDivElement>(null);
    const processingImages = useRef<Set<number>>(new Set());
    const failedRef = useRef(failedImages);
    failedRef.current = failedImages;
    const imageWaits = useRef<AbortController | null>(null);
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const audioUrlRef = useRef<string | null>(null);

    const load = useCallback(async () => {
        try {
            const res = await fetch(`/api/meetings/${id}`);
            if (res.status === 404) return setMissing(true);
            if (!res.ok) throw new Error(`Request failed (${res.status})`);
            const data: View = await res.json();
            setView(data);
            setSceneDraft(current => current || data.session.scenario || '');
        } catch (e) {
            Logger.error('Could not load the meeting', e);
            setNotice('The meeting could not be loaded.');
        }
    }, [id]);

    useEffect(() => { void load(); }, [load]);
    useEffect(() => {
        imageWaits.current = new AbortController();
        return () => {
            stopRef.current = true;
            imageWaits.current?.abort();
            audioRef.current?.pause();
            if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
        };
    }, []);
    useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }); }, [view?.messages.length, writing?.text]);

    const cast = view?.cast || [];
    const persona = view?.persona || null;
    const userName = persona?.name || 'User';
    const present = view?.session.userPresent !== false;
    const messages = view?.messages || [];
    const busy = writing !== null || autoLeft > 0;
    // A picture being painted again holds the graphics card: no new line until it is done.
    const blocked = busy || repainting.length > 0;
    const messagesRef = useRef<Line[]>(messages);
    messagesRef.current = messages;
    // Watching from outside, there is nothing to say: only directions.
    const effectiveMode = present ? mode : 'direct';

    const setMessages = (change: (lines: Line[]) => Line[]) => setView(current => (current ? { ...current, messages: change(current.messages) } : current));

    /** Whoever did not speak last; the first of the two when nobody has spoken. */
    const nextSpeaker = (lines: Line[] = messages): number | undefined => {
        const last = [...lines].reverse().find(m => m.role === 'assistant' && m.characterId);
        return cast.find(c => c.id !== last?.characterId)?.id ?? cast[0]?.id;
    };

    const llmOptions = () => ({ temperature: defaultLongTemperature !== undefined ? defaultLongTemperature : temperature, top_p, top_k, min_p, num_predict });

    /** One line from `speakerId`. Resolves with whether it was written, and whether what the user said was saved. */
    const takeTurn = async (speakerId: number, extra: { say?: string; direction?: string; pictures?: string[] } = {}): Promise<{ ok: boolean; saidSaved: boolean }> => {
        setWriting({ speakerId, text: '' });
        let saidSaved = false;
        try {
            const res = await fetch(`/api/meetings/${id}/turn`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ speakerId, ...extra, options: llmOptions(), trimLength }),
            });
            if (!res.ok) {
                const reason = res.status < 500 ? await res.text() : '';
                throw new Error(reason && reason.length < 200 ? reason : 'The line could not be written.');
            }
            let streamed = '';
            const done = await readEventStream(res, event => {
                if (event.type === 'user') {
                    saidSaved = true;
                    setMessages(lines => (lines.some(m => m.id === event.message.id) ? lines.map(m => (m.id === event.message.id ? event.message : m)) : [...lines, event.message]));
                }
                if (event.type === 'viewing') setViewing(true);
                // The line so far turned out to be a search request: it is taken back and written again with the findings.
                if (event.type === 'reset') { streamed = ''; setWriting({ speakerId, text: '' }); }
                if (event.type === 'search') setSearchingFor(String(event.query || ''));
                if (event.type !== 'token') return;
                setViewing(false);
                setSearchingFor('');
                streamed += event.text;
                setWriting({ speakerId, text: visibleStreamText(streamed) });
            });
            setMessages(lines => [...lines.filter(m => m.id !== done.assistantMessage.id), done.assistantMessage]);
            return { ok: true, saidSaved };
        } catch (e) {
            Logger.error('A line of the meeting failed', e);
            setNotice(e instanceof Error && e.message.length < 200 ? e.message : 'The line could not be written.');
            // The server may have saved part of it anyway (what was typed, or the line itself).
            await load();
            return { ok: false, saidSaved };
        } finally {
            setViewing(false);
            setSearchingFor('');
            setWriting(null);
        }
    };

    /** What is typed, as this turn's speech or direction. Clears the box. */
    const takeTyped = () => {
        const text = input.trim();
        const attached = effectiveMode === 'say' ? pictures.attached : [];
        const extra = effectiveMode === 'say'
            ? { ...(text ? { say: text } : {}), ...(attached.length > 0 ? { pictures: attached } : {}) }
            : (text ? { direction: text } : {});
        setInput('');
        pictures.clear();
        return { extra, restore: () => { setInput(text); pictures.restore(attached); } };
    };

    const speak = async (speakerId: number) => {
        if (busyRef.current || processingImages.current.size > 0) return;
        busyRef.current = true;
        setNotice('');
        const typed = takeTyped();
        try {
            // Nothing typed is lost to a failed line; what the server already saved is in the transcript.
            const result = await takeTurn(speakerId, typed.extra);
            if (!result.ok && !result.saidSaved) typed.restore();
        } finally {
            busyRef.current = false;
        }
    };

    const letThemTalk = async () => {
        if (busyRef.current || cast.length < 2 || processingImages.current.size > 0) return;
        busyRef.current = true;
        stopRef.current = false;
        setNotice('');
        const typed = takeTyped();
        let speakerId = nextSpeaker();
        try {
            for (let left = turns; left > 0 && speakerId && !stopRef.current; left--) {
                setAutoLeft(left);
                // What was typed belongs to the first line only.
                const result = await takeTurn(speakerId, left === turns ? typed.extra : {});
                if (!result.ok) {
                    if (left === turns && !result.saidSaved) typed.restore();
                    break;
                }
                // A picture is painted on the same graphics card the next line is written on: one at a time.
                await sleep(300);
                for (let waited = 0; waited < 600 && !stopRef.current; waited++) {
                    const painting = processingImages.current.size > 0 || messagesRef.current.some(m => m.role === 'assistant' && TAG.test(m.content) && !(m.id in failedRef.current));
                    if (!painting) break;
                    await sleep(1000);
                }
                speakerId = cast.find(c => c.id !== speakerId)?.id;
            }
        } finally {
            setAutoLeft(0);
            busyRef.current = false;
        }
    };

    const regenerate = async (line: Line) => {
        if (busyRef.current || !line.characterId) return;
        busyRef.current = true;
        setNotice('');
        setWriting({ speakerId: line.characterId, text: '', lineId: line.id });
        try {
            const res = await fetch(`/api/meetings/${id}/turn`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ regenerate: line.id, options: llmOptions(), trimLength }),
            });
            let streamed = '';
            const done = await readEventStream(res, event => {
                if (event.type === 'reset') { streamed = ''; setWriting({ speakerId: line.characterId!, text: '', lineId: line.id }); }
                if (event.type === 'search') setSearchingFor(String(event.query || ''));
                if (event.type !== 'token') return;
                setSearchingFor('');
                streamed += event.text;
                setWriting({ speakerId: line.characterId!, text: visibleStreamText(streamed), lineId: line.id });
            });
            setMessages(lines => lines.map(m => (m.id === line.id ? done.message : m)));
        } catch (e) {
            Logger.error('Could not write the line again', e);
            setNotice('The line could not be written again.');
            await load();
        } finally {
            setSearchingFor('');
            setWriting(null);
            busyRef.current = false;
        }
    };

    const swipe = async (line: Line, direction: 'left' | 'right') => {
        const res = await fetch(`/api/messages/${line.id}/swipe`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ direction }) });
        if (res.ok) {
            const updated = await res.json();
            setMessages(lines => lines.map(m => (m.id === line.id ? updated : m)));
        }
    };

    const saveEdit = async () => {
        if (!editing || !editing.text.trim()) return setEditing(null);
        const res = await fetch(`/api/messages/${editing.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: editing.text }) });
        if (res.ok) {
            const updated = await res.json();
            setMessages(lines => lines.map(m => (m.id === updated.id ? updated : m)));
        } else setNotice('The change could not be saved.');
        setEditing(null);
    };

    /** Removes the line and every line after it, as in a chat. */
    const deleteFrom = async (lineId: number) => {
        setConfirmDelete(null);
        const res = await fetch(`/api/messages/${lineId}`, { method: 'DELETE' });
        if (res.ok) setMessages(lines => lines.filter(m => m.id < lineId));
        else setNotice('The line could not be deleted.');
    };

    const saveScene = async (changes: { scenario?: string; userPresent?: boolean; webSearch?: boolean }) => {
        const res = await fetch(`/api/meetings/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(changes) });
        if (!res.ok) return setNotice((await res.text()).slice(0, 200) || 'The scene could not be saved.');
        const session: Session = await res.json();
        setView(current => (current ? { ...current, session } : current));
    };

    const deleteMeeting = async () => {
        setConfirmDelete(null);
        const res = await fetch(`/api/meetings/${id}`, { method: 'DELETE' });
        if (res.ok) router.push('/meet');
        else setNotice('The meeting could not be deleted.');
    };

    // ---------- Voice ----------
    const hasAudio = (line: Line) => {
        const version = line.currentIndex || 0;
        if (heard.includes(`${line.id}:${version}`)) return true;
        try { return Boolean(line.audioPaths && JSON.parse(line.audioPaths)[version]); } catch { return false; }
    };

    const copy = async (line: Line) => {
        try {
            // Not there on a page opened over plain http from another machine.
            await navigator.clipboard.writeText(line.content);
            setCopied(line.id);
            setTimeout(() => setCopied(current => (current === line.id ? null : current)), 2000);
        } catch {
            setNotice('The line could not be copied.');
        }
    };

    const play = async (line: Line, again = false) => {
        if (!line.characterId || audioBusy === line.id) return;
        if (!again && playing === line.id && audioRef.current) {
            audioRef.current.pause();
            return setPlaying(null);
        }
        audioRef.current?.pause();
        setAudioBusy(line.id);
        try {
            const res = await fetch('/api/tts', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: stripImageCommands(line.content), characterId: line.characterId, messageId: line.id, swipeIndex: line.currentIndex || 0, regenerate: again }),
            });
            if (!res.ok) throw new Error('No audio');
            setHeard(current => [...current, `${line.id}:${line.currentIndex || 0}`]);
            if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
            const url = URL.createObjectURL(await res.blob());
            audioUrlRef.current = url;
            const audio = new Audio(url);
            audioRef.current = audio;
            audio.onended = () => setPlaying(current => (current === line.id ? null : current));
            audio.onpause = () => setPlaying(current => (current === line.id ? null : current));
            setPlaying(line.id);
            await audio.play();
        } catch (e) {
            Logger.error('Could not read the line aloud', e);
            setPlaying(null);
            setNotice('That line could not be read aloud.');
        } finally {
            setAudioBusy(null);
        }
    };

    // ---------- Pictures a character makes ----------
    /** The description with what the people named in it look like, which is all the picture model knows of them. */
    const picturePrompt = (description: string) => {
        const known = [
            ...cast.filter(c => c.appearance && names(description, c.name)).map(c => `(${c.name} is a ${c.appearance})`),
            ...(persona?.description && names(description, persona.name) ? [`(${persona.name} is a ${persona.description})`] : []),
        ];
        return known.length > 0 ? `${known.join(', ')}, (${description})` : description;
    };

    /** The speaker's avatar steers the face only in a picture of the speaker alone. */
    const faceFor = (description: string, speakerId: number | null | undefined) => {
        const speaker = cast.find(c => c.id === speakerId);
        if (!speaker || !names(description, speaker.name)) return undefined;
        const someoneElse = cast.some(c => c.id !== speaker.id && names(description, c.name)) || (persona ? names(description, persona.name) : false);
        return someoneElse ? undefined : speaker.id;
    };

    const makeImage = async (description: string, speakerId: number | null | undefined): Promise<string> => {
        const res = await fetch('/api/images/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ description: picturePrompt(description), type: 'message', characterId: faceFor(description, speakerId) }),
        });
        if (!res.ok) throw new Error('The picture service refused the request');
        const { promptId } = await res.json();
        return waitForImage(promptId, { signal: imageWaits.current?.signal });
    };

    /** Swaps one piece of a line for another, if the line still holds it: it may have been edited or written again meanwhile. */
    const replaceInLine = async (lineId: number, from: string, to: string) => {
        const current = messagesRef.current.find(m => m.id === lineId);
        if (!current || !current.content.includes(from)) return;
        // A function, so "$&" in a description is text and not a pattern.
        const content = current.content.replace(from, () => to);
        const saved = await fetch(`/api/messages/${lineId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }) });
        if (!saved.ok) throw new Error('The picture could not be saved to the line');
        const updated = await saved.json();
        setMessages(lines => lines.map(m => (m.id === lineId ? updated : m)));
    };

    /** Paints a picture again from the same description and puts it in place of the old one. */
    const repaint = async (line: Line, description: string, oldPath: string) => {
        if (processingImages.current.has(line.id)) return;
        processingImages.current.add(line.id);
        setRepainting(current => [...current, line.id]);
        setNotice('');
        try {
            await replaceInLine(line.id, oldPath, await makeImage(description, line.characterId));
        } catch (e) {
            if (isAbort(e)) return;
            Logger.error('The picture could not be made again', e);
            setNotice(`The picture could not be made again: ${e instanceof Error ? e.message : 'unknown error'}`.slice(0, 200));
        } finally {
            processingImages.current.delete(line.id);
            setRepainting(current => current.filter(id => id !== line.id));
            // A picture of this line that was waiting for its turn (Retry pressed meanwhile) is looked at again.
            setFailedImages(current => ({ ...current }));
        }
    };

    useEffect(() => {
        for (const line of messages) {
            if (line.role !== 'assistant' || processingImages.current.has(line.id) || line.id in failedRef.current) continue;
            const match = line.content.match(TAG);
            if (!match) continue;
            processingImages.current.add(line.id);
            void (async () => {
                try {
                    const path = await makeImage(match[1], line.characterId);
                    await replaceInLine(line.id, match[0], `![${match[1]}](${path})`);
                } catch (e) {
                    if (isAbort(e)) return;
                    Logger.error('The picture could not be made', e);
                    setFailedImages(current => ({ ...current, [line.id]: e instanceof Error ? e.message : 'The picture could not be made' }));
                } finally {
                    processingImages.current.delete(line.id);
                }
            })();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [messages, failedImages]);

    const retryImage = (lineId: number) => setFailedImages(current => {
        const next = { ...current };
        delete next[lineId];
        return next;
    });

    /** Text with its pictures, the "being painted" placeholder, and *actions* in italics. */
    const render = (content: string, line?: Line) => {
        const shown = content.replace(/{{user}}/gi, userName);
        return shown.split(/(!\[[^\]]*\]\([^)]*\)|\[GENERATE_IMAGE:\s*.+?\]|\*[^*]+\*)/g).map((part, i) => {
            const image = /^!\[([^\]]*)\]\(([^)]*)\)$/.exec(part);
            if (image) {
                // Only pictures this app serves: a line written by the model must not make the browser fetch an outside address.
                if (!isOwnPicture(image[2])) return image[1] ? `(Picture: ${image[1]})` : '';
                if (isSentPicture(image[2])) return <SentPicture key={i} src={image[2]} description={image[1]} />;
                const again = line ? repainting.includes(line.id) : false;
                return (
                    <div key={i} className="my-2 block max-w-full">
                        <div className="relative inline-block group/picture max-w-full">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={image[2]} alt={image[1]} className={`max-w-full h-auto rounded shadow-lg transition-opacity ${again ? 'opacity-50' : 'opacity-100'}`} />
                            {again && <div className="absolute inset-0 flex items-center justify-center"><div className="animate-spin h-8 w-8 border-4 border-purple-500 border-t-transparent rounded-full" /></div>}
                            {line && line.role === 'assistant' && image[1] && (
                                <div className="absolute bottom-2 right-2 flex gap-2 transition-opacity bg-black/60 p-1 rounded backdrop-blur-sm opacity-100 md:opacity-0 md:group-hover/picture:opacity-100 md:group-focus-within/picture:opacity-100">
                                    <button type="button" onClick={() => setViewingPrompt(picturePrompt(image[1]))} className="text-xs text-white hover:text-blue-300 px-2 py-1" title="View Image Prompt" aria-label="View image prompt">
                                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" />
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                                        </svg>
                                    </button>
                                    {/* Not while a line is being written: both use the graphics card. */}
                                    <button type="button" onClick={() => repaint(line, image[1], image[2])} disabled={again || busy || editing?.id === line.id} className="text-xs text-white hover:text-green-300 px-2 py-1 disabled:opacity-40" title="Regenerate Image" aria-label="Regenerate image">
                                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99" />
                                        </svg>
                                    </button>
                                </div>
                            )}
                        </div>
                    </div>
                );
            }
            if (part.startsWith('[GENERATE_IMAGE:')) {
                const failure = line ? failedImages[line.id] : undefined;
                return failure && line ? (
                    <div key={i} className="my-2 p-3 bg-gray-800 rounded border border-red-500/40 flex items-center gap-3">
                        <span className="text-sm text-red-300 flex-1">The picture could not be made: {failure}</span>
                        <button type="button" onClick={() => retryImage(line.id)} className="text-sm px-3 py-1 rounded bg-gray-700 hover:bg-gray-600 text-white">Retry</button>
                    </div>
                ) : (
                    <div key={i} className="my-2 p-3 bg-gray-800 rounded border border-purple-500/30 flex items-center gap-3">
                        <div className="animate-spin h-4 w-4 border-2 border-purple-500 border-t-transparent rounded-full" />
                        <span className="text-sm text-purple-300 animate-pulse">Painting a new picture...</span>
                    </div>
                );
            }
            if (part.length > 2 && part.startsWith('*') && part.endsWith('*')) return <em key={i} className="text-blue-200">{part.slice(1, -1)}</em>;
            return part;
        });
    };

    if (missing) {
        return <div className="p-6 text-center text-white">This meeting does not exist. <Link href="/meet" className="underline">Back to meetings</Link></div>;
    }
    if (!view) return <div className="p-4 text-center text-white">{notice || 'Loading...'}</div>;

    const title = view.session.name || cast.map(c => c.name).join(' & ');
    // The second character gets a colour of their own, so the two are told apart at a glance.
    const bubble = (line: Line) => (line.role === 'user'
        ? 'bg-blue-600 text-white rounded-br-none'
        : line.characterId === cast[1]?.id ? 'bg-indigo-900 text-gray-100 rounded-bl-none' : 'bg-gray-700 text-gray-100 rounded-bl-none');
    const icon = 'p-1 text-gray-400 hover:text-white disabled:opacity-40';
    const REDO = 'M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99';

    return (
        <div className="flex flex-col h-screen bg-gray-900 text-white">
            <header className="flex items-center gap-3 p-3 bg-gray-800 border-b border-gray-700 shadow-md z-10">
                <Link href="/meet" className="text-gray-400 hover:text-white" aria-label="Back to meetings">
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 19.5L3 12m0 0l7.5-7.5M3 12h18" />
                    </svg>
                </Link>
                <div className="flex -space-x-3">{cast.map(c => <Face key={c.id} src={c.avatarPath} name={c.name} size="w-10 h-10" />)}</div>
                <div className="min-w-0 flex-1">
                    <div className="font-semibold truncate">{title}</div>
                    <div className="text-xs text-gray-400 truncate">{present ? `${userName} is in the scene` : `${userName} is watching`}</div>
                </div>
                <button type="button" onClick={() => setShowScene(open => !open)} aria-expanded={showScene}
                    className="text-sm px-3 py-1.5 rounded bg-gray-700 hover:bg-gray-600">Scene</button>
            </header>

            {showScene && (
                <section className="p-3 bg-gray-800/70 border-b border-gray-700 space-y-3">
                    <label className="block text-sm text-gray-300">
                        <span className="block mb-1">The scene, as both characters are told it</span>
                        <textarea value={sceneDraft} onChange={e => setSceneDraft(e.target.value.slice(0, 4000))} rows={4}
                            className="w-full bg-gray-900 border border-gray-700 rounded px-3 py-2 text-white" />
                    </label>
                    <div className="flex flex-wrap items-center gap-2">
                        <button type="button" onClick={() => saveScene({ scenario: sceneDraft })} disabled={busy || !sceneDraft.trim() || sceneDraft.trim() === (view.session.scenario || '')}
                            className="text-sm px-3 py-1.5 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-50">Save the scene</button>
                        <button type="button" onClick={() => saveScene({ userPresent: !present })} disabled={busy}
                            className="text-sm px-3 py-1.5 rounded bg-gray-700 hover:bg-gray-600 disabled:opacity-50">
                            {present ? `Step out: leave the two of them alone` : `Step in: ${userName} joins the scene`}
                        </button>
                        {view.webSearchAvailable && (
                            <label className="flex items-center gap-2 text-sm text-gray-300 px-1">
                                <input type="checkbox" checked={view.session.webSearch === true} disabled={busy} onChange={e => saveScene({ webSearch: e.target.checked })} className="w-4 h-4" />
                                Both may search the internet
                            </label>
                        )}
                        <span className="flex-1" />
                        <button type="button" onClick={() => setConfirmDelete(-1)} disabled={busy} className="text-sm px-3 py-1.5 rounded text-red-300 hover:bg-gray-700 disabled:opacity-50">Delete meeting</button>
                    </div>
                    <p className="text-xs text-gray-400">Each character remembers the meeting in their own notes and diary afterwards. Deleting the meeting does not take those back.</p>
                </section>
            )}

            <main className="flex-1 overflow-y-auto p-4 space-y-4">
                {messages.length === 0 && !writing && (
                    <p className="text-center text-sm text-gray-400 mt-8">Nobody has spoken yet. Pick who opens the scene, or let them talk.</p>
                )}
                {messages.filter(m => m.role !== 'system').map(line => {
                    const speaker = cast.find(c => c.id === line.characterId);
                    const mine = line.role === 'user';
                    const rewriting = writing?.lineId === line.id;
                    let swipes: string[] = [];
                    try { swipes = line.swipes ? JSON.parse(line.swipes) : []; } catch { /* one version */ }
                    return (
                        <div key={line.id} data-line={line.id} className={`flex ${mine ? 'justify-end' : 'justify-start'} items-end gap-2`}>
                            {!mine && <Face src={speaker?.avatarPath} name={line.name || speaker?.name || ''} />}
                            <div className={`max-w-[85%] rounded-2xl relative group min-w-[13rem] px-3 pb-3 pt-10 ${bubble(line)}`}>
                                {/* Who spoke on the left; the actions on the right, as in a chat (shown on hover on a wide screen). */}
                                <span className="absolute top-2.5 left-3 max-w-[45%] truncate text-xs font-semibold text-white/70">{line.name || speaker?.name || userName}</span>
                                <div className="absolute top-1 right-1 flex gap-1 opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 transition-opacity">
                                    {!mine && (
                                        <button type="button" className={`${icon} hover:text-blue-400`} onClick={() => play(line)} disabled={audioBusy === line.id}
                                            title={playing === line.id ? 'Pause' : hasAudio(line) ? 'Play' : 'Generate Audio'} aria-label="Read aloud">
                                            {audioBusy === line.id
                                                ? <div className="animate-spin h-5 w-5 border-2 border-blue-500 border-t-transparent rounded-full" />
                                                : playing === line.id
                                                    ? <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5"><path fillRule="evenodd" d="M6.75 5.25a.75.75 0 01.75-.75H9a.75.75 0 01.75.75v13.5a.75.75 0 01-.75.75H7.5a.75.75 0 01-.75-.75V5.25zm7.5 0A.75.75 0 0115 4.5h1.5a.75.75 0 01.75.75v13.5a.75.75 0 01-.75.75H15a.75.75 0 01-.75-.75V5.25z" clipRule="evenodd" /></svg>
                                                    : hasAudio(line)
                                                        ? <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5"><path fillRule="evenodd" d="M4.5 5.653c0-1.426 1.529-2.33 2.779-1.643l11.54 6.348c1.295.712 1.295 2.573 0 3.285L7.28 19.991c-1.25.687-2.779-.217-2.779-1.643V5.653z" clipRule="evenodd" /></svg>
                                                        : <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5"><path strokeLinecap="round" strokeLinejoin="round" d="M19.114 5.636a9 9 0 010 12.728M16.463 8.288a5.25 5.25 0 010 7.424M6.75 8.25l4.72-4.72a.75.75 0 011.28.53v15.88a.75.75 0 01-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.01 9.01 0 012.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75z" /></svg>}
                                        </button>
                                    )}
                                    {!mine && hasAudio(line) && (
                                        <button type="button" className={`${icon} hover:text-blue-400`} onClick={() => play(line, true)} disabled={audioBusy === line.id} title="Regenerate Audio" aria-label="Regenerate audio">
                                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5"><path strokeLinecap="round" strokeLinejoin="round" d={REDO} /></svg>
                                        </button>
                                    )}
                                    <button type="button" className={icon} onClick={() => copy(line)} title="Copy" aria-label="Copy">
                                        {copied === line.id
                                            ? <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5 text-green-400"><path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" /></svg>
                                            : <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5"><path strokeLinecap="round" strokeLinejoin="round" d="M15.75 17.25v3.375c0 .621-.504 1.125-1.125 1.125h-9.75a1.125 1.125 0 01-1.125-1.125V7.875c0-.621.504-1.125 1.125-1.125H6.75a9.06 9.06 0 011.5.124m7.5 10.376h3.375c.621 0 1.125-.504 1.125-1.125V11.25c0-4.46-3.243-8.161-7.5-8.876a9.06 9.06 0 00-1.5-.124H9.375c-.621 0-1.125.504-1.125 1.125v3.5m7.5 10.375H9.375a1.125 1.125 0 01-1.125-1.125v-9.25m12 6.625v-1.875a3.375 3.375 0 00-3.375-3.375h-1.5" /></svg>}
                                    </button>
                                    <button type="button" className={icon} onClick={() => setEditing({ id: line.id, text: line.content })} disabled={busy || repainting.includes(line.id)} title="Edit" aria-label="Edit">
                                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5"><path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897L16.863 4.487z" /></svg>
                                    </button>
                                    <button type="button" className={`${icon} hover:text-red-400`} onClick={() => setConfirmDelete(line.id)} disabled={busy} title="Delete from here" aria-label="Delete">
                                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5"><path strokeLinecap="round" strokeLinejoin="round" d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0" /></svg>
                                    </button>
                                </div>

                                {editing?.id === line.id ? (
                                    <div className="space-y-2">
                                        <textarea value={editing.text} onChange={e => setEditing({ id: line.id, text: e.target.value })} rows={5}
                                            className="w-full min-w-[16rem] bg-gray-900 border border-gray-600 rounded px-2 py-1 text-white" />
                                        <div className="flex gap-2">
                                            <button type="button" onClick={saveEdit} className="text-sm px-3 py-1 rounded bg-blue-500 hover:bg-blue-400">Save</button>
                                            <button type="button" onClick={() => setEditing(null)} className="text-sm px-3 py-1 rounded bg-gray-600 hover:bg-gray-500">Cancel</button>
                                        </div>
                                    </div>
                                ) : (
                                    <div className="whitespace-pre-wrap break-words">{rewriting ? (writing.text ? render(writing.text) : <span className="animate-pulse text-white/60">{searchingFor ? `Searching the web for “${searchingFor}”...` : '...'}</span>) : render(line.content, line)}</div>
                                )}

                                {!rewriting && (() => {
                                    // Pages this version of the line drew on.
                                    let list: { title?: string; url?: string }[] | null = null;
                                    try { list = line.sources ? JSON.parse(line.sources)?.[line.currentIndex || 0] ?? null : null; } catch { /* none */ }
                                    const links = Array.isArray(list) ? list.filter(s => typeof s?.url === 'string' && s.url.startsWith('https://')) : [];
                                    if (links.length === 0) return null;
                                    return (
                                        <div className="mt-2 pt-2 border-t border-white/10 text-xs text-white/60 flex flex-wrap gap-x-2 gap-y-1 min-w-0">
                                            <span>Sources:</span>
                                            {links.map((s, i) => (
                                                <a key={i} href={s.url} target="_blank" rel="noopener noreferrer nofollow" className="underline hover:text-white break-all" title={s.url}>
                                                    {(() => { try { return new URL(s.url!).hostname.replace(/^www\./, ''); } catch { return 'link'; } })()}
                                                </a>
                                            ))}
                                        </div>
                                    );
                                })()}
                                {line.direction && <div className="mt-2 pt-1 border-t border-white/10 text-xs text-white/50">Directed: {line.direction}</div>}
                                {line.promptUsed && !rewriting && (
                                    <button type="button" onClick={() => setViewingPrompt(line.promptUsed!)} className="text-[10px] text-white/50 hover:text-white mt-1 block text-right w-full">
                                        View Prompt
                                    </button>
                                )}
                                {/* Versions on the left, writing the line again on the right, as in a chat. */}
                                {!mine && line.characterId && !rewriting && (
                                    <div className="flex items-center justify-between mt-2 pt-2 border-t border-gray-600/50">
                                        <div className="flex items-center gap-1">
                                            {swipes.length > 1 && (
                                                <>
                                                    <button type="button" onClick={() => swipe(line, 'left')} disabled={busy} aria-label="Earlier version" className="p-1 hover:text-white text-gray-400 disabled:opacity-40">
                                                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4"><path fillRule="evenodd" d="M12.79 5.23a.75.75 0 01-.02 1.06L8.832 10l3.938 3.71a.75.75 0 11-1.04 1.08l-4.5-4.25a.75.75 0 010-1.08l4.5-4.25a.75.75 0 011.06.02z" clipRule="evenodd" /></svg>
                                                    </button>
                                                    <span className="text-[10px] text-gray-400" data-versions>{(line.currentIndex || 0) + 1}/{swipes.length}</span>
                                                    <button type="button" onClick={() => swipe(line, 'right')} disabled={busy} aria-label="Later version" className="p-1 hover:text-white text-gray-400 disabled:opacity-40">
                                                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4"><path fillRule="evenodd" d="M7.21 14.77a.75.75 0 01.02-1.06L11.168 10 7.23 6.29a.75.75 0 111.04-1.08l4.5 4.25a.75.75 0 010 1.08l-4.5 4.25a.75.75 0 01-1.06-.02z" clipRule="evenodd" /></svg>
                                                    </button>
                                                </>
                                            )}
                                        </div>
                                        <button type="button" onClick={() => regenerate(line)} disabled={blocked} className="p-1 hover:text-white text-gray-400 disabled:opacity-40" title="Regenerate" aria-label="Write this line again">
                                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4"><path strokeLinecap="round" strokeLinejoin="round" d={REDO} /></svg>
                                        </button>
                                    </div>
                                )}
                            </div>
                            {mine && <Face src={persona?.avatarPath} name={userName} />}
                        </div>
                    );
                })}

                {writing && writing.lineId === undefined && (() => {
                    const speaker = cast.find(c => c.id === writing.speakerId);
                    return (
                        <div className="flex justify-start items-end gap-2" data-writing={writing.speakerId}>
                            <Face src={speaker?.avatarPath} name={speaker?.name || ''} />
                            <div className={`max-w-[85%] rounded-2xl relative px-3 pb-3 pt-10 ${bubble({ id: 0, role: 'assistant', content: '', characterId: writing.speakerId })}`}>
                                <span className="absolute top-2.5 left-3 text-xs font-semibold text-white/70">{speaker?.name}</span>
                                <div className="whitespace-pre-wrap break-words">
                                    {writing.text ? render(writing.text) : <span className="animate-pulse text-white/60">{searchingFor ? `Searching the web for “${searchingFor}”...` : viewing ? 'Looking at the picture...' : '...'}</span>}
                                </div>
                            </div>
                        </div>
                    );
                })()}
                <div ref={bottomRef} />
            </main>

            <footer className="p-3 bg-gray-800 border-t border-gray-700 space-y-2">
                {notice && <p className="text-sm text-amber-300" role="status">{notice}</p>}
                <AttachedPreviews pictures={pictures} />
                <div className="flex items-end gap-2">
                    {present && (
                        <div className="flex flex-col rounded overflow-hidden border border-gray-700 text-xs flex-shrink-0">
                            <button type="button" onClick={() => setMode('say')} aria-pressed={mode === 'say'} title={`What you type is said by ${userName} in the scene`}
                                className={`px-2 py-1 ${mode === 'say' ? 'bg-blue-600 text-white' : 'bg-gray-900 text-gray-300'}`}>Say</button>
                            <button type="button" onClick={() => setMode('direct')} aria-pressed={mode === 'direct'} title="What you type steers the next line; nobody in the scene hears it"
                                className={`px-2 py-1 ${mode === 'direct' ? 'bg-purple-600 text-white' : 'bg-gray-900 text-gray-300'}`}>Direct</button>
                        </div>
                    )}
                    {effectiveMode === 'say' && <AttachButtons pictures={pictures} disabled={busy} />}
                    <textarea value={input} onChange={e => setInput(e.target.value)} rows={2} readOnly={busy}
                        placeholder={effectiveMode === 'say' ? `Say something as ${userName} (optional), then pick who answers` : 'A direction for the next line (optional), e.g. "asks how they met"'}
                        className={`flex-1 min-w-0 bg-gray-900 border rounded px-3 py-2 text-white placeholder-gray-500 resize-none ${effectiveMode === 'direct' ? 'border-purple-500/60' : 'border-gray-700'}`} />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    {cast.map(c => (
                        <button key={c.id} type="button" onClick={() => speak(c.id)} disabled={blocked || pictures.uploading} data-speak={c.id}
                            className="flex items-center gap-2 rounded-full pl-1 pr-3 py-1 text-sm bg-gray-700 hover:bg-gray-600 disabled:opacity-50">
                            <Face src={c.avatarPath} name={c.name} size="w-7 h-7" />
                            {writing?.speakerId === c.id ? `${c.name} is writing...` : `${c.name} speaks`}
                        </button>
                    ))}
                    <span className="flex-1" />
                    {autoLeft > 0 ? (
                        <button type="button" onClick={() => { stopRef.current = true; setAutoLeft(1); }} className="text-sm px-3 py-1.5 rounded bg-red-600 hover:bg-red-500">
                            Stop after this line ({autoLeft} left)
                        </button>
                    ) : (
                        <div className="flex items-center gap-1">
                            <button type="button" onClick={letThemTalk} disabled={blocked || cast.length < 2 || pictures.uploading}
                                className="text-sm px-3 py-1.5 rounded bg-purple-600 hover:bg-purple-500 disabled:opacity-50">Let them talk</button>
                            <select value={turns} onChange={e => setTurns(Number(e.target.value))} disabled={busy} aria-label="How many lines"
                                className="bg-gray-900 border border-gray-700 rounded px-1 py-1.5 text-sm text-white">
                                {TURN_CHOICES.map(n => <option key={n} value={n}>{n} lines</option>)}
                            </select>
                        </div>
                    )}
                </div>
            </footer>

            {viewingPrompt && <PromptLog prompt={viewingPrompt} onClose={() => setViewingPrompt(null)} />}
            {confirmDelete !== null && confirmDelete > 0 && (
                <ConfirmDialog title="Delete from here?" onConfirm={() => deleteFrom(confirmDelete)} onCancel={() => setConfirmDelete(null)}>
                    This line and every line after it will be deleted. This cannot be undone.
                </ConfirmDialog>
            )}
            {confirmDelete === -1 && (
                <ConfirmDialog title="Delete this meeting?" confirmLabel="Delete meeting" onConfirm={deleteMeeting} onCancel={() => setConfirmDelete(null)}>
                    <span className="font-bold text-white">{title}</span> and its whole transcript will be deleted. What each character already remembers of it stays. This cannot be undone.
                </ConfirmDialog>
            )}
        </div>
    );
}
