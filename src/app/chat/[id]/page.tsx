'use client';

import { useEffect, useLayoutEffect, useState, useRef } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Image from 'next/image';
import Link from 'next/link';
import EmojiPicker, { EmojiClickData, Theme } from 'emoji-picker-react';
import { AvatarPicker } from '@/components/AvatarPicker';
import { PersonaAvatarPicker } from '@/components/PersonaAvatarPicker';
import { useSettingsStore } from '@/lib/store/settings-store';
import { Logger } from '@/lib/logger';
import { stripImageCommands } from '@/lib/text-utils';
import { readEventStream, visibleStreamText } from '@/lib/stream-client';
import { waitForImage, isAbort } from '@/lib/image-job';
import CallMode from '@/components/CallMode';
import IdlePanel from '@/components/IdlePanel';
import { AttachButtons, AttachedPreviews, SentPicture, isSentPicture, usePictureAttachments } from '@/components/PictureAttach';
import { RelationshipPanel } from '@/components/RelationshipPanel';
import { ReminderLedger } from '@/components/ReminderLedger';
import { MemoryEditor } from '@/components/MemoryEditor';
import { VideoManager } from '@/components/VideoManager';
import { VoiceManager } from '@/components/VoiceManager';
import { HelpTooltip } from '@/components/ui/HelpTooltip';

interface Message {
    role: 'user' | 'assistant' | 'system';
    content: string;
    promptUsed?: string;
    name?: string;
    id?: number;
    swipes?: string; // JSON string
    currentIndex?: number;
    audioPaths?: string; // JSON string array of paths
    sources?: string | null; // JSON array, one item per swipe: [{title,url}] or null
    streaming?: boolean; // Placeholder while the reply is still being generated
    viaCall?: boolean; // Said during a voice call
}

interface CharacterDetails {
    id: number;
    name: string;
    avatarPath: string;
    description?: string;
    appearance?: string;
    firstMessage?: string;
    scenario?: string;
    systemPrompt?: string;
    personality?: string;
    lorebooks?: string; // JSON string
    voiceSample?: string;
    voiceSampleText?: string;
    voiceSpeed?: number;
    voiceId?: number;
    voice?: { id: number, name: string, filePath: string }; // If joined
    autoGenerateIntro?: boolean;
}

interface ChatSession {
    id: number;
    name: string;
    updatedAt: string;
    personaId?: number;
    responseStyle?: 'short' | 'long';
    shortTemperature?: number;
    longTemperature?: number;
    autoplay?: boolean;
}

interface Persona {
    id: number;
    name: string;
    description?: string;
    avatarPath?: string;
    characterId?: number;
}

interface LorebookEntry {
    id: number;
    label: string;
    content: string;
    keywords: string; // JSON string
    weight: number;
    enabled: boolean;
    isAlwaysIncluded?: boolean;
}

interface Lorebook {
    id: number;
    name: string;
    description?: string;
    entries?: LorebookEntry[];
}

export default function ChatPage() {
    const params = useParams();
    const characterId = parseInt(params.id as string);
    const router = useRouter();

    const [character, setCharacter] = useState<CharacterDetails | null>(null);
    // The latest character for handlers that were created before it loaded.
    const characterRef = useRef<CharacterDetails | null>(null);
    characterRef.current = character;
    const [allCharacters, setAllCharacters] = useState<CharacterDetails[]>([]);
    const [messages, setMessages] = useState<Message[]>([]);
    // Messages a character sent because of a reminder, by message id.
    const [reminderRuns, setReminderRuns] = useState<Record<number, { runId: number; text: string; doneAt: string | null; checkIn: boolean }>>({});
    const takeReminderRuns = (list: unknown) => {
        const byMessage: Record<number, { runId: number; text: string; doneAt: string | null; checkIn: boolean }> = {};
        if (Array.isArray(list)) for (const run of list) if (run?.messageId) byMessage[run.messageId] = { runId: run.runId, text: run.text, doneAt: run.doneAt ?? null, checkIn: run.kind === 'loose' || run.kind === 'silence' };
        setReminderRuns(byMessage);
    };
    // What a reply did to the character's reminders (set one, paused one), by message id.
    type ReminderNote = { messageId: number; action: 'set' | 'stopped' | 'untimed' | 'unclear' | 'full' | 'claimed'; reminderId?: number; text: string; when: string };
    const [reminderNotes, setReminderNotes] = useState<Record<number, ReminderNote[]>>({});
    const takeReminderNotes = (list: unknown, replace: boolean) => {
        setReminderNotes(prev => {
            const next: Record<number, ReminderNote[]> = replace ? {} : { ...prev };
            const touched = new Set<number>();
            if (Array.isArray(list)) for (const note of list as ReminderNote[]) {
                if (!note?.messageId) continue;
                if (!touched.has(note.messageId)) { next[note.messageId] = []; touched.add(note.messageId); }
                next[note.messageId].push(note);
            }
            return next;
        });
    };
    const undoReminderNote = async (note: ReminderNote) => {
        if (!note.reminderId) return;
        try {
            const res = note.action === 'set'
                ? await fetch(`/api/reminders/${note.reminderId}`, { method: 'DELETE' })
                : await fetch(`/api/reminders/${note.reminderId}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
            // Gone already (deleted on the Reminders tab): there is nothing left to undo.
            if (!res.ok && res.status !== 404) return;
            setReminderNotes(prev => ({ ...prev, [note.messageId]: (prev[note.messageId] || []).filter(other => other !== note) }));
        } catch { /* the note stays, so it can be tried again */ }
    };
    const [input, setInput] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    // isLoading only changes on the next render; this stops a second tap that lands before it.
    const busyRef = useRef(false);
    // Shown above the input when a reply did not arrive.
    const [replyNotice, setReplyNotice] = useState('');
    // What the character is looking up right now, shown while the search runs.
    const [searchingFor, setSearchingFor] = useState('');
    // Pictures attached to the message being written, and whether one is being looked at.
    const pictures = usePictureAttachments();
    const [viewingPictures, setViewingPictures] = useState(false);
    // Something to send: text, a picture, or both. With neither, the send button passes the turn.
    const hasDraft = input.trim().length > 0 || pictures.attached.length > 0;
    const resyncTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
    const sessionRef = useRef<number | null>(null);

    // Session State
    const [sessions, setSessions] = useState<ChatSession[]>([]);
    const [currentSessionId, setCurrentSessionId] = useState<number | null>(null);
    const [showSessions, setShowSessions] = useState(false);
    const [editingSessionId, setEditingSessionId] = useState<number | null>(null);
    const [editSessionName, setEditSessionName] = useState('');

    // LLM Settings
    const { temperature, top_p, top_k, min_p, num_predict, trimLength, defaultShortTemperature, defaultLongTemperature, callSilenceSeconds, webSearch, updateSettings } = useSettingsStore();
    const [inCall, setInCall] = useState(false);

    // Settings State
    const [personas, setPersonas] = useState<Persona[]>([]);
    const [lorebooks, setLorebooks] = useState<Lorebook[]>([]);
    const [selectedPersonaId, setSelectedPersonaId] = useState<number | null>(null);
    const [selectedLorebooks, setSelectedLorebooks] = useState<string[]>([]); // Using names
    const [responseStyle, setResponseStyle] = useState<'short' | 'long'>('long');
    const [shortTemp, setShortTemp] = useState<number | undefined>(undefined);
    const [longTemp, setLongTemp] = useState<number | undefined>(undefined);
    const [autoplay, setAutoplay] = useState(false);
    const [showSettings, setShowSettings] = useState(false);
    const [isReflecting, setIsReflecting] = useState(false);

    // Edit Modals State
    const [showCharEdit, setShowCharEdit] = useState(false);
    const [editAvatarPath, setEditAvatarPath] = useState<string | null>(null);
    const [editAppearance, setEditAppearance] = useState('');
    const [editPersonality, setEditPersonality] = useState('');
    const [editDescription, setEditDescription] = useState('');
    const [editScenario, setEditScenario] = useState('');
    const [editFirstMessage, setEditFirstMessage] = useState('');
    const [editAutoGenerateIntro, setEditAutoGenerateIntro] = useState(false);
    const [showPersonaEdit, setShowPersonaEdit] = useState<Persona | 'new' | null>(null);
    const [editPersonaAvatar, setEditPersonaAvatar] = useState<string | null>(null); // New state for Persona Avatar Helper
    const [showLorebookManage, setShowLorebookManage] = useState(false);
    const [editingLorebook, setEditingLorebook] = useState<Lorebook | 'new' | null>(null);
    const [editingEntry, setEditingEntry] = useState<LorebookEntry | 'new' | null>(null);

    // Character Delete State
    const [showDeleteCharConfirm, setShowDeleteCharConfirm] = useState(false);
    const [deleteCharWithLorebook, setDeleteCharWithLorebook] = useState(false);

    // Prompt Inspection State
    const [viewingPrompt, setViewingPrompt] = useState<string | null>(null);
    const [charEditTab, setCharEditTab] = useState<'details' | 'memories' | 'reminders' | 'videos' | 'voice'>('details');

    // Copy State
    const [copiedId, setCopiedId] = useState<number | null>(null);

    // Audio State
    const [currentAudio, setCurrentAudio] = useState<HTMLAudioElement | null>(null);
    const [playingMessageId, setPlayingMessageId] = useState<number | null>(null);
    const [audioGeneratingId, setAudioGeneratingId] = useState<number | null>(null);
    const [isPlaying, setIsPlaying] = useState(false);
    const [showEmojiPicker, setShowEmojiPicker] = useState(false);
    const emojiPickerRef = useRef<HTMLDivElement>(null);
    const emojiButtonRef = useRef<HTMLButtonElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    // The box is as tall as the column of buttons beside it, and taller only when the text needs it.
    // Runs on every change of the text, so it also shrinks back after sending and fits a generated draft.
    useLayoutEffect(() => {
        const box = textareaRef.current;
        if (!box) return;
        box.style.height = '';
        if (box.scrollHeight > box.clientHeight) box.style.height = `${box.scrollHeight}px`;
    }, [input]);
    const messagesEndRef = useRef<HTMLDivElement>(null);
    const touchStartRef = useRef<number | null>(null);
    const touchEndRef = useRef<number | null>(null);

    // Trait Generation State
    const [generatingTrait, setGeneratingTrait] = useState<string | null>(null);

    const GenerateButton = ({ trait }: { trait: string }) => (
        <button
            type="button"
            onClick={() => handleGenerateTrait(trait)}
            disabled={!!generatingTrait}
            className={`p-1 rounded transition-colors ${generatingTrait === trait ? 'text-gray-500 cursor-not-allowed' : 'text-purple-400 hover:text-purple-300 hover:bg-purple-900/20'}`}
            title="Generate from Memories"
        >
            {generatingTrait === trait ? (
                <svg className="animate-spin h-4 w-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                </svg>
            ) : (
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09zM18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 00-2.456 2.456zM16.894 20.567L16.5 21.75l-.394-1.183a2.25 2.25 0 00-1.423-1.423L13.5 18.75l1.183-.394a2.25 2.25 0 001.423-1.423l.394-1.183.394 1.183a2.25 2.25 0 001.423 1.423l1.183.394-1.183.394a2.25 2.25 0 00-1.423 1.423z" />
                </svg>
            )}
        </button>
    );

    const handleGenerateTrait = async (trait: string) => {
        if (!character) return;
        setGeneratingTrait(trait);
        try {
            const res = await fetch('/api/characters/generate-trait', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    characterId: character.id,
                    trait,
                    currentAttributes: {
                        appearance: editAppearance,
                        personality: editPersonality,
                        description: character.description,
                        scenario: character.scenario
                    }
                })
            });
            const data = await res.json();
            if (data.result) {
                if (trait === 'appearance') setEditAppearance(data.result);
                if (trait === 'personality') setEditPersonality(data.result);
                if (trait === 'description') setEditDescription(data.result);
                if (trait === 'scenario') setEditScenario(data.result);
                if (trait === 'firstMessage') setEditFirstMessage(data.result);
            } else if (data.error) {
                alert('Generation failed: ' + data.error);
            }
        } catch (e) {
            Logger.error('Trait generation error', e);
            alert('Error generating trait');
        } finally {
            setGeneratingTrait(null);
        }
    };

    const deleteLorebook = async (id: number) => {
        if (!confirm('Are you sure you want to delete this lorebook? All entries will also be deleted.')) return;
        try {
            const res = await fetch(`/api/lorebooks/${id}`, { method: 'DELETE' });
            if (res.ok) {
                // If currently editing this one, clear it
                if (editingLorebook && typeof editingLorebook !== 'string' && editingLorebook.id === id) {
                    setEditingLorebook(null);
                }
                loadData();
            }
        } catch (e) {
            Logger.error('Failed to delete lorebook', e);
        }
    };

    useEffect(() => {
        function handleClickOutside(event: MouseEvent) {
            if (showEmojiPicker &&
                emojiPickerRef.current &&
                !emojiPickerRef.current.contains(event.target as Node) &&
                emojiButtonRef.current &&
                !emojiButtonRef.current.contains(event.target as Node)) {
                setShowEmojiPicker(false);
            }
        }
        document.addEventListener("mousedown", handleClickOutside);
        return () => {
            document.removeEventListener("mousedown", handleClickOutside);
        };
    }, [showEmojiPicker]);

    const onEmojiClick = (emojiData: EmojiClickData) => {
        const textarea = textareaRef.current;
        if (!textarea) {
            setInput(prev => prev + emojiData.emoji);
            return;
        }

        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        const text = input;
        const before = text.substring(0, start);
        const after = text.substring(end);

        const newText = before + emojiData.emoji + after;
        setInput(newText);

        // Restore focus and update cursor position
        setTimeout(() => {
            textarea.focus();
            const newCursorPos = start + emojiData.emoji.length;
            textarea.setSelectionRange(newCursorPos, newCursorPos);
        }, 0);
    };

    const handleCopy = (content: string, id: number) => {
        navigator.clipboard.writeText(content);
        setCopiedId(id);
        setTimeout(() => setCopiedId(null), 2000);
    };




    // Load Data
    const loadData = async () => {
        try {
            // 1. Get Character
            const charRes = await fetch(`/api/characters/${characterId}`);
            if (charRes.ok) {
                const charData = await charRes.json();
                setCharacter(charData);

                // 1b. Get All Characters (for linking)
                const allCharsRes = await fetch('/api/characters');
                if (allCharsRes.ok) {
                    setAllCharacters(await allCharsRes.json());
                }

                // 2. Get Sessions
                const sessionsRes = await fetch(`/api/chats?characterId=${characterId}`);
                if (sessionsRes.ok) {
                    const sessionsData = await sessionsRes.json();
                    setSessions(sessionsData);

                    if (!currentSessionId && sessionsData.length > 0) {
                        selectSession(sessionsData[0].id, charData);
                    } else if (!currentSessionId) {
                        createNewSession(charData);
                    }
                }
            }

            // 3. Get Personas
            const personasRes = await fetch('/api/personas');
            if (personasRes.ok) {
                setPersonas(await personasRes.json());
            }

            // 4. Get Lorebooks
            const loreRes = await fetch('/api/lorebooks');
            if (loreRes.ok) {
                setLorebooks(await loreRes.json());
            }

        } catch (err) {
            Logger.error('Failed to load data:', err);
        }
    };

    useEffect(() => {
        if (isNaN(characterId)) return;
        loadData();
    }, [characterId]);

    // `loaded` is the character when it has only just been fetched and is not in state yet.
    const selectSession = async (sessionId: number, loaded?: CharacterDetails) => {
        const character = loaded || characterRef.current;
        setCurrentSessionId(sessionId);
        sessionRef.current = sessionId;
        stopResync();
        setReplyNotice('');
        setShowSessions(false);
        try {
            const res = await fetch(`/api/chats/${sessionId}`);
            if (res.ok) {
                const data = await res.json();
                setMessages(data.messages);
                takeReminderRuns(data.reminderRuns);
                takeReminderNotes(data.reminderNotes, true);
                if (data.session.personaId) {
                    setSelectedPersonaId(data.session.personaId);
                }
                // Load session lorebooks, or fall back to character defaults
                if (data.session.lorebooks) {
                    try {
                        setSelectedLorebooks(JSON.parse(data.session.lorebooks));
                    } catch (e) {
                        Logger.error('Error parsing session lorebooks', e);
                    }
                } else if (character?.lorebooks) {
                    try {
                        setSelectedLorebooks(JSON.parse(character.lorebooks));
                    } catch (e) {
                        Logger.error('Error parsing character default lorebooks', e);
                    }
                } else {
                    setSelectedLorebooks([]);
                }
                if (data.session.responseStyle) {
                    setResponseStyle(data.session.responseStyle as 'short' | 'long');
                } else {
                    setResponseStyle('long');
                }
                setShortTemp(data.session.shortTemperature);
                setLongTemp(data.session.longTemperature);
                setAutoplay(data.session.autoplay || false);
            }
        } catch (e) {
            Logger.error('Failed to load session', e);
        }
    };

    const createNewSession = async (loaded?: CharacterDetails) => {
        try {
            const res = await fetch('/api/chats', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    characterId,
                    name: `Chat ${new Date().toLocaleDateString()}`,
                    personaId: selectedPersonaId
                })
            });
            if (res.ok) {
                const newSession = await res.json();
                setSessions(prev => [newSession, ...prev]);
                await selectSession(newSession.id, loaded);
            }
        } catch (e) {
            Logger.error('Failed to create session', e);
        }
    };

    const toggleLorebook = async (name: string) => {
        const newSelection = selectedLorebooks.includes(name)
            ? selectedLorebooks.filter(f => f !== name)
            : [...selectedLorebooks, name];

        setSelectedLorebooks(newSelection);

        // If we have an active session, save the selection to it
        if (currentSessionId) {
            try {
                await fetch(`/api/chats/${currentSessionId}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ lorebooks: newSelection })
                });
            } catch (e) {
                Logger.error('Failed to save session lorebooks', e);
            }
        }
    };

    const handleResponseStyleChange = async (style: 'short' | 'long') => {
        setResponseStyle(style);
        if (currentSessionId) {
            try {
                await fetch(`/api/chats/${currentSessionId}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ responseStyle: style })
                });
            } catch (e) {
                Logger.error('Failed to save response style', e);
            }
        }
    };

    const saveTempOverrides = async () => {
        if (currentSessionId) {
            try {
                await fetch(`/api/chats/${currentSessionId}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        shortTemperature: shortTemp,
                        longTemperature: longTemp
                    })
                });
                // Optional: visual feedback
            } catch (e) {
                Logger.error('Failed to save temp overrides', e);
            }
        }
    };

    const handleAutoplayChange = async () => {
        const newValue = !autoplay;
        setAutoplay(newValue);
        if (currentSessionId) {
            try {
                await fetch(`/api/chats/${currentSessionId}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ autoplay: newValue })
                });
            } catch (e) {
                Logger.error('Failed to save autoplay setting', e);
            }
        }
    };

    const handleTriggerReflection = async () => {
        if (!currentSessionId || isReflecting) return;
        setIsReflecting(true);
        try {
            const res = await fetch(`/api/chats/${currentSessionId}/reflect`, { method: 'POST' });
            if (res.ok) {
                const data = await res.json();
                if (data.success) {
                    alert('Reflection triggered successfully! Added to Lorebook: ' + data.lorebook);
                } else {
                    alert('Reflection completed but no new insights were saved: ' + (data.error || 'Unknown reason'));
                }
            } else {
                const data = await res.json().catch(() => null);
                alert('No reflection was saved: ' + (data?.error || 'the request failed'));
            }
        } catch (e) {
            Logger.error('Reflection error', e);
            alert('Error triggering reflection');
        } finally {
            setIsReflecting(false);
        }
    };

    const renameSession = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!editingSessionId || !editSessionName.trim()) return;

        try {
            const res = await fetch(`/api/chats/${editingSessionId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: editSessionName })
            });

            if (res.ok) {
                setSessions(prev => prev.map(s => s.id === editingSessionId ? { ...s, name: editSessionName } : s));
                setEditingSessionId(null);
            }
        } catch (e) {
            Logger.error('Failed to rename session', e);
        }
    };

    const deleteSession = async (id: number) => {
        if (!confirm('Are you sure you want to delete this chat session? This cannot be undone.')) return;

        try {
            const res = await fetch(`/api/chats/${id}`, { method: 'DELETE' });
            if (res.ok) {
                setSessions(prev => prev.filter(s => s.id !== id));
                if (currentSessionId === id) {
                    setCurrentSessionId(null);
                    setMessages([]);
                    // Optionally load another session or create new
                    if (sessions.length > 1) {
                        const next = sessions.find(s => s.id !== id);
                        if (next) selectSession(next.id);
                    }
                }
            }
        } catch (e) {
            Logger.error('Failed to delete session', e);
        }
    };



    const updateCharacter = async (e: React.FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        if (!character) return;
        const formData = new FormData(e.currentTarget);

        // Handle multi-select for lorebooks
        const lorebooks = formData.getAll('lorebooks') as string[];
        const updates: any = Object.fromEntries(formData.entries());
        updates.lorebooks = lorebooks; // Override the single value from Object.fromEntries
        updates.autoGenerateIntro = formData.get('autoGenerateIntro') === 'on';


        try {
            const res = await fetch(`/api/characters/${character.id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(updates)
            });
            if (res.ok) {
                const updated = await res.json();
                setCharacter(updated);
                setShowCharEdit(false);
            }
        } catch (e) {
            Logger.error('Failed to update character', e);
        }
    };

    const requestDeleteCharacter = () => {
        setShowDeleteCharConfirm(true);
        setDeleteCharWithLorebook(false);
    };

    const confirmDeleteCharacter = async () => {
        if (!character) return;

        try {
            const res = await fetch(`/api/characters/${character.id}?deleteLorebook=${deleteCharWithLorebook}`, { method: 'DELETE' });
            if (res.ok) {
                router.push('/');
            } else {
                alert('Failed to delete character');
            }
        } catch (e) {
            Logger.error('Failed to delete character', e);
            alert('Error deleting character');
        }
    };

    const savePersona = async (e: React.FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        const formData = new FormData(e.currentTarget);
        const data: any = Object.fromEntries(formData.entries());

        // Handle characterId
        if (data.characterId) {
            data.characterId = parseInt(data.characterId as string);
        } else {
            data.characterId = null;
        }

        try {
            let res;
            if (showPersonaEdit === 'new') {
                res = await fetch('/api/personas', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(data)
                });
            } else if (showPersonaEdit && typeof showPersonaEdit !== 'string') {
                res = await fetch(`/api/personas/${showPersonaEdit.id}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(data)
                });
            }

            if (res?.ok) {
                loadData(); // Reload personas
                setShowPersonaEdit(null);
            }
        } catch (e) {
            Logger.error('Failed to save persona', e);
        }
    };

    const deletePersona = async (id: number) => {
        if (!confirm('Are you sure you want to delete this persona?')) return;
        try {
            const res = await fetch(`/api/personas/${id}`, { method: 'DELETE' });
            if (res.ok) {
                loadData();
                setShowPersonaEdit(null);
                if (selectedPersonaId === id) {
                    setSelectedPersonaId(null);
                }
            }
        } catch (e) {
            Logger.error('Failed to delete persona', e);
        }
    };

    const loadLorebookDetails = async (id: number) => {
        try {
            const res = await fetch(`/api/lorebooks/${id}`);
            if (res.ok) {
                const data = await res.json();
                setEditingLorebook(data);
            }
        } catch (e) {
            Logger.error('Failed to load lorebook details', e);
        }
    };

    const saveLorebook = async (e: React.FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        const formData = new FormData(e.currentTarget);
        const data = Object.fromEntries(formData.entries());

        try {
            let res;
            if (editingLorebook === 'new') {
                res = await fetch('/api/lorebooks', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(data)
                });
            } else if (editingLorebook && typeof editingLorebook !== 'string') {
                res = await fetch(`/api/lorebooks/${editingLorebook.id}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(data)
                });
            }

            if (res?.ok) {
                const saved = await res.json();
                loadData(); // Reload list
                setEditingLorebook(saved); // Update current view
            }
        } catch (e) {
            Logger.error('Failed to save lorebook', e);
        }
    };

    const saveEntry = async (e: React.FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        if (!editingLorebook || typeof editingLorebook === 'string') return;

        const formData = new FormData(e.currentTarget);
        const data = {
            label: formData.get('label') as string,
            content: formData.get('content') as string,
            keywords: JSON.stringify((formData.get('keywords') as string).split(',').map(k => k.trim()).filter(k => k)),
            weight: parseInt(formData.get('weight') as string) || 5,
            enabled: formData.get('enabled') === 'on',
            isAlwaysIncluded: formData.get('isAlwaysIncluded') === 'on'
        };

        try {
            let res;
            if (editingEntry === 'new') {
                res = await fetch(`/api/lorebooks/${editingLorebook.id}/entries`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(data)
                });
            } else if (editingEntry && typeof editingEntry !== 'string') {
                res = await fetch(`/api/lorebooks/entries/${editingEntry.id}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(data)
                });
            }

            if (res?.ok) {
                loadLorebookDetails(editingLorebook.id); // Reload entries
                setEditingEntry(null);
            }
        } catch (e) {
            Logger.error('Failed to save entry', e);
        }
    };

    const deleteEntry = async (id: number) => {
        if (!editingLorebook || typeof editingLorebook === 'string') return;
        if (!confirm('Are you sure you want to delete this entry?')) return;

        try {
            const res = await fetch(`/api/lorebooks/entries/${id}`, { method: 'DELETE' });
            if (res.ok) {
                loadLorebookDetails(editingLorebook.id);
            }
        } catch (e) {
            Logger.error('Failed to delete entry', e);
        }
    };



    // Scroll to bottom only when new messages are added
    const prevMessagesLength = useRef(messages.length);
    useEffect(() => {
        const streaming = messages[messages.length - 1]?.streaming;
        if (messages.length > prevMessagesLength.current) {
            messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
        } else if (streaming) {
            // Follow the reply as it grows
            messagesEndRef.current?.scrollIntoView({ behavior: 'auto' });
        }
        prevMessagesLength.current = messages.length;
    }, [messages]);



    const stopResync = () => {
        resyncTimers.current.forEach(clearTimeout);
        resyncTimers.current = [];
    };

    const markReminderDone = async (messageId: number, runId: number, done: boolean) => {
        try {
            const res = await fetch(`/api/reminders/runs/${runId}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ done }) });
            if (!res.ok) return;
            const { doneAt } = await res.json();
            setReminderRuns(prev => (prev[messageId] ? { ...prev, [messageId]: { ...prev[messageId], doneAt } } : prev));
        } catch { /* the button stays as it was */ }
    };

    /** Replaces the messages on screen with what the server has. Returns them, or null if that failed. */
    const reloadMessages = async (sessionId: number): Promise<Message[] | null> => {
        try {
            const res = await fetch(`/api/chats/${sessionId}`);
            if (!res.ok) return null;
            const data = await res.json();
            if (sessionRef.current !== sessionId) return null;
            setMessages(data.messages);
            takeReminderRuns(data.reminderRuns);
            takeReminderNotes(data.reminderNotes, true);
            return data.messages;
        } catch {
            return null;
        }
    };

    // A character may write on their own (a reminder). Show it when the notification arrives
    // or when the page comes back into view; tapping the notification opens the chat it is in.
    useEffect(() => {
        const refresh = () => {
            if (sessionRef.current && !busyRef.current) void reloadMessages(sessionRef.current);
        };
        const onMessage = (event: MessageEvent) => {
            const data = event.data;
            if (!data || data.url !== `/chat/${characterId}`) return;
            if (data.type === 'mellowcake-open' && Number.isInteger(data.sessionId) && data.sessionId !== sessionRef.current && !busyRef.current) {
                void selectSession(data.sessionId);
            } else if (data.type === 'mellowcake-push' || data.type === 'mellowcake-open') {
                refresh();
            }
        };
        const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
        navigator.serviceWorker?.addEventListener('message', onMessage);
        document.addEventListener('visibilitychange', onVisible);
        return () => {
            navigator.serviceWorker?.removeEventListener('message', onMessage);
            document.removeEventListener('visibilitychange', onVisible);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [characterId]);

    /**
     * A reply that failed on the way may still be finished and saved by the server. Show what
     * the server has now, and look again a few times in case the reply lands later, so the
     * screen and the saved chat cannot drift apart.
     */
    const resyncAfterFailure = async (sessionId: number, sentText?: string, savedBefore: number = 0, sentPictures: string[] = []) => {
        stopResync();
        const saved = await reloadMessages(sessionId);
        if (!saved) {
            setReplyNotice('The reply did not arrive and the chat could not be reloaded. Check the connection and reload the page.');
            return;
        }
        const last = saved[saved.length - 1];
        // More saved messages than before the send means the message got through.
        const delivered = !sentText || saved.length > savedBefore;
        if (!delivered) {
            // The message never reached the server: give the text back instead of losing it.
            setInput(current => current || sentText.trim());
            pictures.restore(sentPictures);
            setReplyNotice('Your message was not sent. It is back in the box; send it again.');
            return;
        }
        if (last?.role === 'assistant' && sentText) {
            setReplyNotice('');
            return;
        }
        setReplyNotice('The reply did not arrive. If it is still being written it will appear here.');
        for (const delay of [5000, 15000, 30000, 60000, 120000]) {
            resyncTimers.current.push(setTimeout(async () => {
                if (sessionRef.current !== sessionId || busyRef.current) return;
                const now = await reloadMessages(sessionId);
                if (now && now.length > saved.length) {
                    stopResync();
                    setReplyNotice('');
                }
            }, delay));
        }
    };

    const handleRegenerate = async (messageId: number) => {
        if (busyRef.current || isLoading) return;
        busyRef.current = true;
        setReplyNotice('');
        setIsLoading(true);
        try {
            const effectiveTemp = responseStyle === 'short'
                ? (defaultShortTemperature !== undefined ? defaultShortTemperature : temperature)
                : (defaultLongTemperature !== undefined ? defaultLongTemperature : temperature);

            const res = await fetch('/api/chat/regenerate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    messageId,
                    lorebooks: selectedLorebooks,
                    personaId: selectedPersonaId,
                    options: { temperature: effectiveTemp, top_p, top_k, min_p, num_predict },
                    trimLength,
                    webSearch
                })
            });
            if (res.ok) {
                const original = messages.find(m => m.id === messageId);
                let streamed = '';
                let updatedMsg;
                try {
                    const done = await readEventStream(res, event => {
                        if (event.type === 'reset') streamed = '';
                        if (event.type === 'search') setSearchingFor(event.query);
                        if (event.type !== 'token') return;
                        setSearchingFor('');
                        streamed += event.text;
                        const visible = visibleStreamText(streamed);
                        if (visible) setMessages(prev => prev.map(m => (m.id === messageId ? { ...m, content: visible } : m)));
                    });
                    updatedMsg = done.message;
                    takeReminderNotes(done.reminderNotes, false);
                } catch (streamError) {
                    // Put the previous text back if generation failed half way
                    if (original) setMessages(prev => prev.map(m => (m.id === messageId ? original : m)));
                    throw streamError;
                }
                setMessages(prev => prev.map(m => (m.id === messageId ? updatedMsg : m)));

                // Autoplay Logic
                if (autoplay) {
                    setTimeout(() => {
                        // Use the new current index from the updated message
                        const newIndex = updatedMsg.currentIndex || 0;
                        playTTS(updatedMsg.content, updatedMsg.id, newIndex, true);
                    }, 500);
                }
            }
        } catch (e) {
            Logger.error('Failed to regenerate', e);
            // The server may have saved the new version anyway.
            if (currentSessionId) void resyncAfterFailure(currentSessionId);
        } finally {
            setSearchingFor('');
            busyRef.current = false;
            setIsLoading(false);
        }
    };

    // Swipe Handlers
    const onTouchStart = (e: React.TouchEvent) => {
        touchEndRef.current = null;
        touchStartRef.current = e.targetTouches[0].clientX;
    };

    const onTouchMove = (e: React.TouchEvent) => {
        touchEndRef.current = e.targetTouches[0].clientX;
    };

    const onTouchEnd = (messageId: number) => {
        if (!touchStartRef.current || !touchEndRef.current) return;

        const distance = touchStartRef.current - touchEndRef.current;
        const isLeftSwipe = distance > 50;
        const isRightSwipe = distance < -50;

        if (isLeftSwipe) {
            // Swiped left (finger moved right to left) -> Go Next -> 'right' direction in backend logic?
            // Existing logic:
            // <button onClick={() => handleSwipe(msg.id!, 'right')} ...> (Right Arrow Icon) -> Next
            // <button onClick={() => handleSwipe(msg.id!, 'left')} ...> (Left Arrow Icon) -> Prev
            // Usually Swipe Left (content moves left) reveals right content -> Next
            handleSwipe(messageId, 'right');
        } else if (isRightSwipe) {
            // Swiped right -> Go Prev -> 'left' direction
            handleSwipe(messageId, 'left');
        }
    };

    const handleSwipe = async (messageId: number, direction: 'left' | 'right') => {
        try {
            const res = await fetch(`/api/messages/${messageId}/swipe`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ direction })
            });
            if (res.ok) {
                const updatedMsg = await res.json();
                setMessages(prev => prev.map(m => (m.id === messageId ? updatedMsg : m)));
            }
        } catch (e) {
            Logger.error('Failed to swipe', e);
        }
    };

    const deleteMessage = async (id: number) => {
        const msg = messages.find((m: any) => m.id === id);
        // Check if we should delete just a swipe or the whole message
        const isSwipeDelete = msg && msg.role === 'assistant' && msg.swipes && JSON.parse(msg.swipes).length > 1;

        if (isSwipeDelete) {
            if (!confirm('Delete this response variant?')) return;
            try {
                const res = await fetch(`/api/messages/${id}/swipe`, {
                    method: 'DELETE',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ index: msg.currentIndex || 0 })
                });

                if (res.ok) {
                    const result = await res.json();
                    if (result.deletedMessage) {
                        // Should not happen if we checked length > 1, but safe fallback
                        setMessages(prev => prev.filter((m: any) => m.id !== id));
                    } else {
                        // Update message with new content/index
                        setMessages(prev => prev.map((m: any) => m.id === id ? result.message : m));
                    }
                }
            } catch (e) {
                Logger.error('Failed to delete swipe', e);
            }
            return;
        }

        // Standard delete (full message)
        if (!confirm('Are you sure you want to delete this message? All subsequent messages will also be deleted.')) return;

        try {
            const res = await fetch(`/api/messages/${id}`, { method: 'DELETE' });
            if (res.ok) {
                // Remove deleted messages from state
                setMessages(prev => {
                    const index = prev.findIndex(m => (m as any).id === id);
                    if (index !== -1) {
                        return prev.slice(0, index);
                    }
                    return prev;
                });
            }
        } catch (e) {
            Logger.error('Failed to delete message', e);
        }
    };

    // pass = true sends no message of your own: the character takes another turn.
    const sendMessage = async (pass: boolean = false) => {
        if (busyRef.current || isLoading || !currentSessionId) return;
        const sending = pass ? [] : pictures.attached;
        if (pass ? messages.length === 0 : !input.trim() && sending.length === 0) return;
        if (pictures.uploading) return;
        busyRef.current = true;
        stopResync();
        setReplyNotice('');
        const savedBefore = messages.filter(m => m.id).length;

        const currentPersona = personas.find(p => p.id === selectedPersonaId);
        const userMessage: Message = {
            role: 'user',
            content: pass ? '' : input,
            name: currentPersona?.name || 'User'
        };
        if (!pass) {
            // Shown at once with its pictures; the saved message replaces it when it arrives.
            setMessages(prev => [...prev, { ...userMessage, content: [input.trim(), ...sending.map(a => `![](${a})`)].filter(Boolean).join('\n\n') }]);
            setInput('');
            pictures.clear();
        }
        setIsLoading(true);

        try {
            const effectiveTemp = responseStyle === 'short'
                ? (defaultShortTemperature !== undefined ? defaultShortTemperature : temperature)
                : (defaultLongTemperature !== undefined ? defaultLongTemperature : temperature);

            const response = await fetch('/api/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sessionId: currentSessionId,
                    content: userMessage.content,
                    pictures: sending,
                    pass,
                    model: null, // Let server decide or use default
                    personaId: selectedPersonaId,
                    lorebooks: selectedLorebooks,
                    options: {
                        temperature: effectiveTemp,
                        top_p,
                        top_k,
                        min_p,
                        num_predict
                    },
                    trimLength,
                    webSearch
                }),
            });

            if (!response.ok) throw new Error('Failed to send message');

            let streamed = '';
            const done = await readEventStream(response, event => {
                if (event.type === 'user') {
                    // Replace the optimistic user message (last one) with the saved one containing the ID
                    setMessages(prev => {
                        const newMessages = [...prev];
                        newMessages[newMessages.length - 1] = event.message;
                        return newMessages;
                    });
                } else if (event.type === 'viewing') {
                    setViewingPictures(true);
                } else if (event.type === 'reset') {
                    // The character decided to look something up: what it had begun to say is dropped.
                    streamed = '';
                    setMessages(prev => prev.filter(m => !m.streaming));
                } else if (event.type === 'search') {
                    setSearchingFor(event.query);
                } else if (event.type === 'token') {
                    setSearchingFor('');
                    setViewingPictures(false);
                    streamed += event.text;
                    const visible = visibleStreamText(streamed);
                    if (!visible) return;
                    setMessages(prev => {
                        const last = prev[prev.length - 1];
                        if (last?.streaming) return [...prev.slice(0, -1), { ...last, content: visible }];
                        return [...prev, { role: 'assistant', content: visible, streaming: true }];
                    });
                }
            });
            const assistantMsg = done.assistantMessage;
            takeReminderNotes(done.reminderNotes, false);

            // Swap the streaming placeholder for the saved message (trimmed, with its ID)
            setMessages(prev => [...prev.filter(m => !m.streaming), assistantMsg]);

            // Autoplay Logic
            if (autoplay && assistantMsg) {
                setTimeout(() => {
                    playTTS(assistantMsg.content, assistantMsg.id);
                }, 500);
            }
        } catch (error) {
            Logger.error('Error sending message:', error);
            setMessages(prev => prev.filter(m => !m.streaming));
            // A message of pictures only has no text to give back, but it is still a message that may not have arrived.
            void resyncAfterFailure(currentSessionId, pass ? undefined : (userMessage.content || (sending.length > 0 ? ' ' : '')), savedBefore, sending);
        } finally {
            setSearchingFor('');
            setViewingPictures(false);
            busyRef.current = false;
            setIsLoading(false);
        }
    };

    const playTTS = async (text: string, messageId?: number, swipeIndex: number = 0, regenerate: boolean = false) => {
        if (!character) return;
        if (messageId && audioGeneratingId === messageId) return; // Prevent double trigger

        // Toggle Play/Pause if clicking same message and not regenerating
        if (messageId && messageId === playingMessageId && currentAudio && !regenerate) {
            if (isPlaying) {
                currentAudio.pause();
            } else {
                currentAudio.play();
            }
            return;
        }

        // Stop existing audio
        if (currentAudio) {
            currentAudio.pause();
            setCurrentAudio(null);
            setIsPlaying(false);
            setPlayingMessageId(null);
        }

        if (messageId) setAudioGeneratingId(messageId);

        try {
            Logger.debug(`[playTTS] Generating/Playing for message ${messageId}. Original length: ${text.length}`);
            const cleanText = stripImageCommands(text);
            Logger.debug(`[playTTS] Stripped text for TTS: "${cleanText.substring(0, 50)}..."`);

            const res = await fetch('/api/tts', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: cleanText, characterId: character.id, messageId, swipeIndex, regenerate })
            });

            if (res.ok) {
                const blob = await res.blob();
                // A clip asked for earlier may have started while this one was being made.
                audioRef.current?.pause();
                if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
                const url = URL.createObjectURL(blob);
                audioUrlRef.current = url;
                const audio = new Audio(url);
                audioRef.current = audio;

                audio.onplay = () => {
                    setIsPlaying(true);
                    if (messageId) setPlayingMessageId(messageId);
                };
                audio.onpause = () => setIsPlaying(false);
                audio.onended = () => {
                    setIsPlaying(false);
                    setPlayingMessageId(null);
                };

                setCurrentAudio(audio);
                audio.play();

                // Update local state to show "Play" icon immediately (if generating for first time)
                if (messageId) {
                    setMessages(prev => prev.map(m => {
                        if (m.id === messageId) {
                            let paths: string[] = [];
                            try {
                                paths = m.audioPaths ? JSON.parse(m.audioPaths) : [];
                            } catch (e) { }
                            // Placeholder update as before
                            paths[swipeIndex] = paths[swipeIndex] || 'temp-generated';
                            return { ...m, audioPaths: JSON.stringify(paths) };
                        }
                        return m;
                    }));
                }
            } else {
                Logger.error('TTS failed');
            }
        } catch (e) {
            Logger.error('TTS error:', e);
        } finally {
            if (messageId) setAudioGeneratingId(null);
        }
    };



    const handleImpersonate = async () => {
        if (busyRef.current || isLoading || !currentSessionId) return;
        busyRef.current = true;
        setIsLoading(true);
        try {
            const effectiveTemp = responseStyle === 'short'
                ? (defaultShortTemperature !== undefined ? defaultShortTemperature : temperature)
                : (defaultLongTemperature !== undefined ? defaultLongTemperature : temperature);

            const res = await fetch('/api/chat/impersonate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sessionId: currentSessionId,
                    personaId: selectedPersonaId,
                    options: { temperature: effectiveTemp, top_p, top_k, min_p, num_predict },
                    trimLength
                })
            });
            if (res.ok) {
                let streamed = '';
                const done = await readEventStream(res, event => {
                    if (event.type !== 'token') return;
                    streamed += event.text;
                    setInput(streamed.trimStart());
                });
                setInput(done.content);
            }
        } catch (e) {
            Logger.error('Failed to impersonate', e);
        } finally {
            busyRef.current = false;
            setIsLoading(false);
        }
    };

    // What the box held before the last rewrite, and what the rewrite put there. While the box still
    // shows the rewrite, the button takes it back; any edit by the user ends that.
    const [rewritten, setRewritten] = useState<{ original: string; result: string } | null>(null);
    const canUndoRewrite = !!rewritten && rewritten.result === input;
    const [rewriting, setRewriting] = useState(false);

    /** Rewrites what is typed in the box in the voice of the persona, keeping what it says. */
    const handleRewrite = async () => {
        if (canUndoRewrite && rewritten) {
            setInput(rewritten.original);
            setRewritten(null);
            return;
        }
        const original = input;
        const sessionId = currentSessionId;
        if (busyRef.current || isLoading || !sessionId || !original.trim()) return;
        busyRef.current = true;
        setIsLoading(true);
        setRewritten(null);
        setRewriting(true);
        try {
            const res = await fetch('/api/chat/impersonate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId, personaId: selectedPersonaId, draft: original, stream: false })
            });
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            const result = String(data.content || '').trim();
            // Another chat was opened meanwhile: this rewrite belongs to the one that was left.
            if (sessionRef.current !== sessionId) return;
            if (!data.rewritten || !result) {
                setReplyNotice('The message could not be rewritten; it is unchanged.');
            } else if (result !== original.trim()) {
                // The box is read-only while this runs, so it still holds what was sent.
                setInput(result);
                setRewritten({ original, result });
            }
        } catch (e) {
            Logger.error('Failed to rewrite the draft', e);
            setReplyNotice('The message could not be rewritten; it is unchanged.');
        } finally {
            setRewriting(false);
            busyRef.current = false;
            setIsLoading(false);
        }
    };

    // --- Image Generation Logic ---
    const processingImages = useRef<Set<number>>(new Set());
    // Pictures that could not be made, by message. They wait for the Retry button: trying again
    // on every screen update would queue job after job while the picture service is failing.
    const [failedImages, setFailedImages] = useState<Record<number, string>>({});
    const failedImagesRef = useRef(failedImages);
    failedImagesRef.current = failedImages;
    // Stops every picture wait when the page is left.
    const imageWaits = useRef<AbortController | null>(null);
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const audioUrlRef = useRef<string | null>(null);

    useEffect(() => {
        imageWaits.current = new AbortController();
        return () => {
            imageWaits.current?.abort();
            resyncTimers.current.forEach(clearTimeout);
            audioRef.current?.pause();
            if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
        };
    }, []);

    useEffect(() => {
        messages.forEach(msg => {
            if (msg.role === 'assistant' && msg.id && !processingImages.current.has(msg.id) && !(msg.id in failedImagesRef.current)) {
                // Check for [GENERATE_IMAGE: ...] tag
                const match = msg.content.match(/\[GENERATE_IMAGE:\s*(.+?)\]/);
                if (match) {
                    const description = match[1];
                    // Trigger generation
                    processingImages.current.add(msg.id);
                    generateImageForMessage(msg.id, description, match[0]);
                }
            }
        });
    }, [messages, failedImages]);

    const retryImage = (messageId: number) => setFailedImages(current => {
        const next = { ...current };
        delete next[messageId];
        return next;
    });

    /** Queues a picture and waits for it. Resolves with its path. */
    const makeImage = async (description: string, characterId?: number): Promise<string> => {
        const res = await fetch('/api/images/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ description, type: 'message', characterId }),
        });
        if (!res.ok) throw new Error('The picture service refused the request');
        const { promptId } = await res.json();
        return waitForImage(promptId, { signal: imageWaits.current?.signal });
    };

    /** Swaps one piece of a message's text for another, on screen and in the database. */
    const replaceInMessage = (messageId: number, from: string, to: string) => {
        setMessages(prev => {
            const msg = prev.find(m => m.id === messageId);
            if (!msg) return prev;
            const newContent = msg.content.replace(from, to);
            fetch(`/api/messages/${messageId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ content: newContent })
            }).catch(e => Logger.error('Failed to save image to message', e));
            return prev.map(m => m.id === messageId ? { ...m, content: newContent } : m);
        });
    };

    const getEnhancedPrompt = (description: string) => {
        let finalPrompt = description;
        const enhancements: string[] = [];

        if (character && description.toLowerCase().includes(character.name.toLowerCase().split(' ')[0])) {
            // Default Character Logic (only if name mentioned)
            enhancements.push('(' + character.name + ' is a ' + character.appearance + ')');
        }

        const currentPersona = personas.find(p => p.id === selectedPersonaId);

        if (currentPersona && description.toLowerCase().includes(currentPersona.name.toLowerCase().split(' ')[0])) {
            if (currentPersona.characterId) {
                // Use Linked Character
                const linkedCharacter = allCharacters.find(c => c.id === currentPersona.characterId);
                if (linkedCharacter) {
                    enhancements.push('(' + linkedCharacter.name + ' is a ' + linkedCharacter.appearance + ')');
                } else {
                    // Fallback if linked character not found? Or just use persona
                    enhancements.push('(' + currentPersona.name + ' is a ' + currentPersona.description + ')');
                }
            } else {
                // No Linked Character - Use Persona
                enhancements.push('(' + currentPersona.name + ' is a ' + currentPersona.description + ')');
            }
        }

        if (enhancements.length > 0) {
            finalPrompt = `${enhancements.join(', ')}, (${description})`;
        }
        return finalPrompt;
    };

    /**
     * The character whose avatar should steer the face in a picture: only when the picture is of
     * the character alone. With the persona in it too, both people would get the character's face.
     */
    const faceReferenceFor = (description: string): number | undefined => {
        const text = description.toLowerCase();
        const named = (name?: string) => Boolean(name?.trim()) && text.includes(name!.trim().toLowerCase().split(' ')[0]);
        if (!character || !named(character.name)) return undefined;
        if (named(personas.find(p => p.id === selectedPersonaId)?.name)) return undefined;
        return character.id;
    };

    const generateImageForMessage = async (messageId: number, description: string, tag: string) => {
        try {
            Logger.info(`Triggering auto-image generation for message ${messageId}: ${description}`);
            const imagePath = await makeImage(getEnhancedPrompt(description), faceReferenceFor(description));
            replaceInMessage(messageId, tag, `![${description}](${imagePath})`);
        } catch (e) {
            if (isAbort(e)) return;
            Logger.error('Image generation error', e);
            setFailedImages(current => ({ ...current, [messageId]: e instanceof Error ? e.message : 'The picture could not be made' }));
        } finally {
            processingImages.current.delete(messageId);
        }
    };

    const triggerImageRegeneration = async (messageId: number, prompt: string, oldUrl: string) => {
        if (processingImages.current.has(messageId)) return;
        processingImages.current.add(messageId);
        try {
            Logger.info(`Regenerating image for message ${messageId}`);
            const imagePath = await makeImage(prompt, faceReferenceFor(prompt));
            replaceInMessage(messageId, oldUrl, imagePath);
        } catch (e) {
            if (isAbort(e)) return;
            Logger.error('Regeneration error', e);
            alert(`Image generation failed: ${e instanceof Error ? e.message : 'unknown error'}`);
        } finally {
            processingImages.current.delete(messageId);
        }
    };

    // Helper to format message content (italics for *text*, images, and generation tags)
    const formatMessage = (content: string, msg?: Message) => {
        // Replace variables
        let formatted = content;
        if (character) {
            formatted = formatted.replace(/{{char}}/gi, character.name);
        }

        const currentPersona = personas.find(p => p.id === selectedPersonaId);
        const userName = currentPersona?.name || 'User';
        formatted = formatted.replace(/{{user}}/gi, userName);

        // Split by Markdown Image: ![alt](url)
        // AND [GENERATE_IMAGE: ...] tag
        // AND Italics *...*

        // We use a combined regex to tokenise
        // Groups: 
        // 1. Image: !\[(.*?)\]\((.*?)\)
        // 2. Gen Tag: \[GENERATE_IMAGE:\s*(.+?)\]
        // 3. Italics: \*([^*]+)\*
        const regex = /(!\[.*?\]\(.*?\))|(\[GENERATE_IMAGE:\s*.+?\])|(\*[^*]+\*)/g;

        const parts = formatted.split(regex).filter(p => p !== undefined && p !== '');

        let nodes: React.ReactNode[] = [formatted];

        // 1. Handle Images
        const processImages = (nodeList: React.ReactNode[]) => {
            let imgCount = 0;
            return nodeList.flatMap(node => {
                if (typeof node !== 'string') return node;
                const imgRegex = /!\[(.*?)\]\((.*?)\)/g;
                const parts = node.split(imgRegex);
                if (parts.length === 1) return node;

                const result: React.ReactNode[] = [];
                for (let i = 0; i < parts.length; i += 3) {
                    result.push(parts[i]);
                    if (i + 1 < parts.length) {
                        const alt = parts[i + 1];
                        const src = parts[i + 2];
                        // A picture the user sent: a thumbnail to open, without the controls of a generated one.
                        if (isSentPicture(src)) {
                            result.push(<SentPicture key={`sent-${i}`} src={src} description={alt} />);
                            continue;
                        }
                        const currentImgIndex = imgCount++;

                        const promptForThisImage = getEnhancedPrompt(alt);

                        const isGenerating = msg && msg.id && processingImages.current.has(msg.id); // Simple check, ideally check specific image

                        result.push(
                            <div key={`img-${i}`} className="my-2 block max-w-full">
                                <div className="relative inline-block group max-w-full">
                                    <img src={src} alt={alt} className={`max-w-full h-auto rounded shadow-lg transition-opacity ${isGenerating ? 'opacity-50' : 'opacity-100'}`} />
                                    {isGenerating && <div className="absolute inset-0 flex items-center justify-center"><div className="animate-spin h-8 w-8 border-4 border-purple-500 border-t-transparent rounded-full"></div></div>}

                                    <div className="absolute bottom-2 right-2 flex gap-2 transition-opacity bg-black/60 p-1 rounded backdrop-blur-sm opacity-100 md:opacity-0 md:group-hover:opacity-100">
                                        <button
                                            onClick={() => setViewingPrompt(promptForThisImage)}
                                            className="text-xs text-white hover:text-blue-300 px-2 py-1"
                                            title="View Image Prompt"
                                        >
                                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                                                <path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" />
                                                <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                                            </svg>
                                        </button>
                                        <button
                                            onClick={() => msg && msg.id && triggerImageRegeneration(msg.id, promptForThisImage, src)}
                                            className="text-xs text-white hover:text-green-300 px-2 py-1"
                                            title="Regenerate Image"
                                            disabled={!!isGenerating}
                                        >
                                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                                                <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99" />
                                            </svg>
                                        </button>
                                    </div>
                                </div>
                            </div>
                        );
                    }
                }
                return result;
            });
        };

        // 2. Handle Generation Tag
        const processGenTags = (nodeList: React.ReactNode[]) => {
            return nodeList.flatMap(node => {
                if (typeof node !== 'string') return node;
                const tagRegex = /(\[GENERATE_IMAGE:\s*.+?\])/g;
                const parts = node.split(tagRegex);
                return parts.map((part, i) => {
                    if (part.match(/^\[GENERATE_IMAGE:/)) {
                        const failure = msg?.id ? failedImages[msg.id] : undefined;
                        if (failure && msg?.id) {
                            const id = msg.id;
                            return (
                                <div key={`gen-${i}`} className="my-2 p-3 bg-gray-800 rounded border border-red-500/40 flex items-center gap-3 isolate">
                                    <span className="text-sm text-red-300 flex-1">The picture could not be made: {failure}</span>
                                    <button onClick={() => retryImage(id)} className="text-sm px-3 py-1 rounded bg-gray-700 hover:bg-gray-600 text-white">Retry</button>
                                </div>
                            );
                        }
                        return (
                            <div key={`gen-${i}`} className="my-2 p-3 bg-gray-800 rounded border border-purple-500/30 flex items-center space-x-3 isolate">
                                <div className="animate-spin h-4 w-4 border-2 border-purple-500 border-t-transparent rounded-full"></div>
                                <span className="text-sm text-purple-300 animate-pulse">Painting a new picture...</span>
                            </div>
                        );
                    }
                    return part;
                });
            });
        };

        // 3. Handle Italics
        const processItalics = (nodeList: React.ReactNode[]) => {
            return nodeList.flatMap(node => {
                if (typeof node !== 'string') return node;
                const parts = node.split(/(\*[^*]+\*)/g);
                return parts.map((part, index) => {
                    if (part.startsWith('*') && part.endsWith('*')) {
                        return <em key={`em-${index}`} className="text-blue-200">{part.slice(1, -1)}</em>;
                    }
                    return part;
                });
            });
        };

        // Pipeline
        nodes = processImages(nodes);
        nodes = processGenTags(nodes);
        nodes = processItalics(nodes);

        return nodes;
    };

    const currentPersona = personas.find(p => p.id === selectedPersonaId);

    useEffect(() => {
        if (showCharEdit && character) {
            setEditAvatarPath(character.avatarPath);
            setEditAppearance(character.appearance || '');
            setEditPersonality(character.personality || '');
            setEditDescription(character.description || '');
            setEditScenario(character.scenario || '');
            setEditFirstMessage(character.firstMessage || '');
            setEditAutoGenerateIntro(character.autoGenerateIntro || false);
        }
    }, [showCharEdit, character]);

    // Sync Persona Edit State
    useEffect(() => {
        if (showPersonaEdit) {
            setEditPersonaAvatar(typeof showPersonaEdit === 'string' ? null : showPersonaEdit.avatarPath || null);
        }
    }, [showPersonaEdit]);

    if (!character) {
        return <div className="p-4 text-center text-white">Loading...</div>;
    }

    return (
        <div className="flex flex-col h-screen bg-gray-900 text-white">
            {/* Header */}
            <header className="flex items-center p-3 bg-gray-800 border-b border-gray-700 shadow-md z-10">
                <Link href="/" className="mr-3 text-gray-400 hover:text-white">
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 19.5L3 12m0 0l7.5-7.5M3 12h18" />
                    </svg>
                </Link>
                <div className="relative w-10 h-10 rounded-full overflow-hidden mr-3 cursor-pointer" onClick={() => setShowCharEdit(true)}>
                    <Image src={character.avatarPath || '/placeholder.png'} alt={character.name} fill className="object-cover" unoptimized />
                </div>
                <div className="flex-1 overflow-hidden">
                    <h1 className="font-semibold text-lg truncate cursor-pointer hover:text-blue-400" onClick={() => setShowCharEdit(true)}>{character.name}</h1>
                    <button onClick={() => setShowSessions(!showSessions)} className="text-xs text-blue-400 hover:text-blue-300 flex items-center">
                        {currentSessionId ? sessions.find(s => s.id === currentSessionId)?.name || `Session #${currentSessionId}` : 'New Session'}
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4 ml-1">
                            <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
                        </svg>
                    </button>
                </div>
                <button onClick={() => setShowSettings(!showSettings)} className="p-2 text-gray-400 hover:text-white">
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 6h9.75M10.5 6a1.5 1.5 0 11-3 0m3 0a1.5 1.5 0 10-3 0M3.75 6H7.5m3 12h9.75m-9.75 0a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m-3.75 0H7.5m9-6h3.75m-3.75 0a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m-9.75 0h9.75" />
                    </svg>
                </button>
            </header>

            {/* Sessions Modal */}
            {showSessions && (
                <div className="absolute inset-0 bg-black/80 z-50 flex items-center justify-center p-4">
                    <div className="bg-gray-800 rounded-2xl w-full max-w-md p-6 max-h-[80vh] overflow-y-auto">
                        <div className="flex justify-between items-center mb-4">
                            <h2 className="text-xl font-bold">Chat Sessions</h2>
                            <button onClick={() => setShowSessions(false)} className="text-gray-400 hover:text-white">Close</button>
                        </div>
                        <button onClick={() => createNewSession()} className="w-full bg-blue-600 hover:bg-blue-500 text-white py-2 rounded-lg mb-4">New Chat</button>
                        <div className="space-y-2">
                            {sessions.map(session => (
                                <div key={session.id} className="flex items-center space-x-2">
                                    {editingSessionId === session.id ? (
                                        <form onSubmit={renameSession} className="flex-1 flex space-x-2">
                                            <input
                                                autoFocus
                                                className="flex-1 bg-gray-700 rounded px-2 py-1 text-white"
                                                value={editSessionName}
                                                onChange={e => setEditSessionName(e.target.value)}
                                                onBlur={() => setEditingSessionId(null)}
                                            />
                                            <button type="submit" className="text-green-400">Save</button>
                                        </form>
                                    ) : (
                                        <button
                                            onClick={() => selectSession(session.id)}
                                            className={`flex-1 min-w-0 text-left p-3 rounded-lg border ${currentSessionId === session.id ? 'border-blue-500 bg-blue-900/20' : 'border-gray-700 hover:bg-gray-700'}`}
                                        >
                                            <div className="font-medium truncate">{session.name || `Session ${session.id}`}</div>
                                            <div className="text-xs text-gray-400">{new Date(session.updatedAt).toLocaleString()}</div>
                                        </button>
                                    )}
                                    <button onClick={() => { setEditingSessionId(session.id); setEditSessionName(session.name); }} className="p-2 text-gray-400 hover:text-white">
                                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931zm0 0L19.5 7.125M18 14v4.75A2.25 2.25 0 0115.75 21H5.25A2.25 2.25 0 013 18.75V8.25A2.25 2.25 0 015.25 6H10" />
                                        </svg>
                                    </button>
                                    <button onClick={() => deleteSession(session.id)} className="p-2 text-gray-400 hover:text-red-400">
                                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0" />
                                        </svg>
                                    </button>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>
            )}

            {/* Character Edit Modal */}
            {showCharEdit && (
                <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4">
                    <div className="bg-gray-800 rounded-2xl w-full max-w-2xl p-6 max-h-[90vh] overflow-y-auto">
                        <div className="flex justify-between items-center mb-4">
                            <h2 className="text-xl font-bold">Edit Character</h2>
                            <button onClick={() => setShowCharEdit(false)} className="text-gray-400 hover:text-white">Close</button>
                        </div>

                        {/* Tabs */}
                        <div className="flex border-b border-gray-700 mb-4">
                            <button type="button" onClick={() => setCharEditTab('details')} className={`px-4 py-2 ${charEditTab === 'details' ? 'border-b-2 border-blue-500 text-white' : 'text-gray-400'}`}>Details</button>
                            <button type="button" onClick={() => setCharEditTab('memories')} className={`px-4 py-2 ${charEditTab === 'memories' ? 'border-b-2 border-blue-500 text-white' : 'text-gray-400'}`}>Memories</button>
                            <button type="button" onClick={() => setCharEditTab('reminders')} className={`px-4 py-2 ${charEditTab === 'reminders' ? 'border-b-2 border-blue-500 text-white' : 'text-gray-400'}`}>Reminders</button>
                            <button type="button" onClick={() => setCharEditTab('videos')} className={`px-4 py-2 ${charEditTab === 'videos' ? 'border-b-2 border-blue-500 text-white' : 'text-gray-400'}`}>Videos</button>
                            <button type="button" onClick={() => setCharEditTab('voice')} className={`px-4 py-2 ${charEditTab === 'voice' ? 'border-b-2 border-blue-500 text-white' : 'text-gray-400'}`}>Voice</button>
                        </div>

                        {charEditTab === 'details' ? (
                            <form onSubmit={updateCharacter} className="space-y-4">
                                <AvatarPicker
                                    currentAvatar={editAvatarPath}
                                    onAvatarChange={setEditAvatarPath}
                                    generateContext={editAppearance + ' ' + editPersonality}
                                />
                                <div>
                                    <label className="block text-sm font-medium text-gray-400 flex items-center gap-2">
                                        Name <span className="text-red-500">*</span>
                                        <HelpTooltip text="The display name of the character." side="right" />
                                    </label>
                                    <input name="name" required defaultValue={character.name} className="w-full bg-gray-700 rounded p-2 text-white" />
                                </div>

                                {/* Appearance */}
                                <div>
                                    <div className="flex justify-between items-center mb-1">
                                        <label className="block text-sm font-medium text-gray-400 flex items-center gap-2">
                                            Appearance
                                            <HelpTooltip text="Physical description used for both self-awareness in chat and generating images." side="right" />
                                        </label>
                                        <GenerateButton trait="appearance" />
                                    </div>
                                    <input
                                        name="appearance"
                                        value={editAppearance}
                                        onChange={(e) => setEditAppearance(e.target.value)}
                                        className="w-full bg-gray-700 rounded p-2 text-white"
                                        placeholder="e.g. Tall, blue eyes..."
                                    />
                                </div>

                                {/* Personality */}
                                <div>
                                    <div className="flex justify-between items-center mb-1">
                                        <label className="block text-sm font-medium text-gray-400 flex items-center gap-2">
                                            Personality
                                            <HelpTooltip text="Traits and demeanor. E.g. 'Sarcastic, witty, cares deeply about friends.' Defines the speaking style." side="right" />
                                        </label>
                                        <GenerateButton trait="personality" />
                                    </div>
                                    <textarea
                                        name="personality"
                                        value={editPersonality}
                                        onChange={(e) => setEditPersonality(e.target.value)}
                                        rows={2}
                                        className="w-full bg-gray-700 rounded p-2 text-white"
                                    />
                                </div>

                                {/* Background Story */}
                                <div>
                                    <div className="flex justify-between items-center mb-1">
                                        <label className="block text-sm font-medium text-gray-400 flex items-center gap-2">
                                            Background Story
                                            <HelpTooltip text="The character's history, secrets, and motivations. This provides deep context that may not come up immediately but shapes their worldview." side="right" />
                                        </label>
                                        <GenerateButton trait="description" />
                                    </div>
                                    <textarea
                                        name="description"
                                        value={editDescription}
                                        onChange={(e) => setEditDescription(e.target.value)}
                                        rows={3}
                                        className="w-full bg-gray-700 rounded p-2 text-white"
                                    />
                                </div>

                                {/* Scenario */}
                                <div>
                                    <div className="flex justify-between items-center mb-1">
                                        <label className="block text-sm font-medium text-gray-400 flex items-center gap-2">
                                            Scenario
                                            <HelpTooltip text="The setting or immediate context for the first chat. E.g. 'You meet in a tavern.' or 'You are stuck in an elevator together.'" side="right" />
                                        </label>
                                        <GenerateButton trait="scenario" />
                                    </div>
                                    <textarea
                                        name="scenario"
                                        value={editScenario}
                                        onChange={(e) => setEditScenario(e.target.value)}
                                        rows={3}
                                        className="w-full bg-gray-700 rounded p-2 text-white"
                                    />
                                </div>

                                {/* First Message */}
                                <div>
                                    <div className="flex justify-between items-center mb-1">
                                        <label className="block text-sm font-medium text-gray-400 flex items-center gap-2">
                                            First Message
                                            <HelpTooltip text="The greeting message sent when a new chat starts. Use {{user}} to automatically insert the user's name." side="right" />
                                        </label>
                                        <GenerateButton trait="firstMessage" />
                                    </div>
                                    <textarea
                                        name="firstMessage"
                                        value={editFirstMessage}
                                        onChange={(e) => setEditFirstMessage(e.target.value)}
                                        rows={4}
                                        className="w-full bg-gray-700 rounded p-2 text-white font-mono text-sm"
                                        disabled={editAutoGenerateIntro}
                                    />
                                    <div className="flex items-center gap-2 mt-2">
                                        <input
                                            type="checkbox"
                                            id="editAutoGenerate"
                                            name="autoGenerateIntro"
                                            checked={editAutoGenerateIntro}
                                            onChange={(e) => setEditAutoGenerateIntro(e.target.checked)}
                                            className="rounded bg-gray-700 border-gray-600 text-purple-600 focus:ring-purple-500"
                                        />
                                        <label htmlFor="editAutoGenerate" className="text-sm text-gray-400 cursor-pointer select-none">
                                            Auto-generate first message using memory
                                        </label>
                                    </div>
                                    {editAutoGenerateIntro && (
                                        <p className="text-xs text-gray-500 mt-1 italic">
                                            Overrides the static First Message. Generated at start of each chat.
                                        </p>
                                    )}
                                </div>

                                {/* Default Lorebooks */}
                                <div>
                                    <label className="block text-sm font-medium text-gray-400 mb-2 flex items-center gap-2">
                                        Default Lorebooks
                                        <HelpTooltip text="Lorebooks to automatically enable when creating a new session with this character." side="right" />
                                    </label>
                                    <div className="grid grid-cols-2 gap-2 max-h-40 overflow-y-auto bg-gray-700 p-2 rounded">
                                        {lorebooks.map(lb => (
                                            <label key={lb.id} className="flex items-center space-x-2 p-1 hover:bg-gray-600 rounded cursor-pointer">
                                                <input
                                                    type="checkbox"
                                                    name="lorebooks"
                                                    value={lb.name}
                                                    defaultChecked={character.lorebooks?.includes(lb.name)}
                                                    className="rounded bg-gray-800 border-gray-600 text-blue-500 focus:ring-blue-500"
                                                />
                                                <span className="text-sm truncate" title={lb.name}>{lb.name}</span>
                                            </label>
                                        ))}
                                    </div>
                                </div>

                                <div className="flex justify-between pt-4 items-center">
                                    <button
                                        type="button"
                                        onClick={requestDeleteCharacter}
                                        className="bg-red-600 hover:bg-red-500 text-white px-4 py-2 rounded"
                                    >
                                        Delete Character
                                    </button>
                                    <button type="submit" className="bg-blue-600 hover:bg-blue-500 text-white px-4 py-2 rounded">Save Changes</button>
                                </div>
                            </form>
                        ) : charEditTab === 'memories' ? (
                            <>
                                <RelationshipPanel characterId={character.id} personaId={selectedPersonaId} />
                                <MemoryEditor characterId={character.id} />
                            </>
                        ) : charEditTab === 'reminders' ? (
                            <ReminderLedger characterId={character.id} characterName={character.name} personaId={selectedPersonaId} personas={personas} />
                        ) : charEditTab === 'videos' ? (
                            <VideoManager characterId={character.id} />
                        ) : (
                            <VoiceManager
                                characterId={character.id}
                                onChanged={loadData}
                                currentVoice={character.voice?.filePath || character.voiceSample}
                                currentText={character.voiceSampleText}
                                currentSpeed={character.voiceSpeed}
                                currentVoiceName={character.voice?.name || (character.voiceSample ? 'Legacy Voice' : undefined)}
                            />
                        )}
                    </div>
                </div>
            )}

            {/* Delete Character Confirmation Modal */}

            {/* Settings Modal */}
            {
                showSettings && (
                    <div className="absolute inset-0 bg-black/80 z-50 flex items-center justify-center p-4">
                        <div className="bg-gray-800 rounded-2xl w-full max-w-md p-6 max-h-[80vh] overflow-y-auto">
                            <div className="flex justify-between items-center mb-4">
                                <h2 className="text-xl font-bold">Settings</h2>
                                <button onClick={() => setShowSettings(false)} className="text-gray-400 hover:text-white">Close</button>
                            </div>

                            {/* Personas */}
                            <div className="mb-6">

                                {/* Audio Settings */}
                                <div className="mb-4 bg-gray-700 p-3 rounded flex items-center justify-between">
                                    <label className="text-sm text-gray-200 flex items-center gap-2">
                                        Autoplay Voice
                                        <HelpTooltip text="Automatically generate and play TTS audio when the character replies." side="top" />
                                    </label>
                                    <div
                                        onClick={handleAutoplayChange}
                                        className={`w-10 h-5 rounded-full relative cursor-pointer transition-colors ${autoplay ? 'bg-green-500' : 'bg-gray-500'}`}
                                    >
                                        <div className={`absolute top-1 left-1 w-3 h-3 bg-white rounded-full transition-transform ${autoplay ? 'translate-x-5' : 'translate-x-0'}`}></div>
                                    </div>
                                </div>

                                <h3 className="font-semibold text-gray-400 text-sm uppercase tracking-wider mb-2 flex items-center gap-2">
                                    Response Style
                                    <HelpTooltip text="Controls the length and formatting of the character's responses." side="right" />
                                </h3>
                                <div className="flex bg-gray-700 rounded p-1 mb-6">
                                    <button
                                        onClick={() => handleResponseStyleChange('short')}
                                        className={`flex-1 py-2 rounded text-sm font-medium transition-colors ${responseStyle === 'short' ? 'bg-blue-600 text-white' : 'text-gray-400 hover:text-white'}`}
                                    >
                                        Short
                                    </button>
                                    <button
                                        onClick={() => handleResponseStyleChange('long')}
                                        className={`flex-1 py-2 rounded text-sm font-medium transition-colors ${responseStyle === 'long' ? 'bg-blue-600 text-white' : 'text-gray-400 hover:text-white'}`}
                                    >
                                        Long
                                    </button>
                                </div>

                                {/* Temp Overrides */}
                                <div className="mb-6 grid grid-cols-2 gap-4">
                                    <div>
                                        <label className="block text-xs font-semibold text-gray-400 mb-1 flex items-center gap-1">
                                            Short Temp
                                            <HelpTooltip text="Controls creativity for short, punchy responses. Lower values are more deterministic." side="top" />
                                        </label>
                                        <input
                                            type="number"
                                            step="0.01"
                                            placeholder="Default"
                                            className="w-full bg-gray-700 rounded p-2 text-white text-sm"
                                            value={shortTemp === undefined ? '' : shortTemp}
                                            onChange={e => {
                                                const val = e.target.value === '' ? undefined : parseFloat(e.target.value);
                                                setShortTemp(val);
                                            }}
                                            onBlur={saveTempOverrides}
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-semibold text-gray-400 mb-1 flex items-center gap-1">
                                            Long Temp
                                            <HelpTooltip text="Controls creativity for longer, storytelling responses. Slightly higher values often work better for narrative flow." side="top" />
                                        </label>
                                        <input
                                            type="number"
                                            step="0.01"
                                            placeholder="Default"
                                            className="w-full bg-gray-700 rounded p-2 text-white text-sm"
                                            value={longTemp === undefined ? '' : longTemp}
                                            onChange={e => {
                                                const val = e.target.value === '' ? undefined : parseFloat(e.target.value);
                                                setLongTemp(val);
                                            }}
                                            onBlur={saveTempOverrides}
                                        />
                                    </div>
                                </div>

                                <div className="flex justify-between items-center mb-2">
                                    <h3 className="font-semibold text-gray-400 text-sm uppercase tracking-wider flex items-center gap-2">
                                        Persona
                                        <HelpTooltip text="Select the persona you want to roleplay as." side="right" />
                                    </h3>
                                    <button onClick={() => setShowPersonaEdit('new')} className="text-xs text-blue-400 hover:text-blue-300">+ New</button>
                                </div>
                                <div className="space-y-2">
                                    {personas.map(p => (
                                        <div key={p.id} className="flex items-center space-x-2">
                                            <button
                                                onClick={() => setSelectedPersonaId(p.id)}
                                                className={`flex-1 text-left p-2 rounded flex items-center space-x-3 ${selectedPersonaId === p.id ? 'bg-blue-900/40 text-blue-100' : 'hover:bg-gray-700'}`}
                                            >
                                                <div className="w-8 h-8 rounded-full overflow-hidden relative bg-gray-600 flex-shrink-0">
                                                    {p.avatarPath ? (
                                                        <Image src={p.avatarPath} alt={p.name} fill className="object-cover" unoptimized />
                                                    ) : (
                                                        <div className="flex items-center justify-center h-full text-xs">{p.name[0]}</div>
                                                    )}
                                                </div>
                                                <span className="truncate">{p.name}</span>
                                            </button>
                                            <button onClick={() => setShowPersonaEdit(p)} className="p-2 text-gray-400 hover:text-white">
                                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                                                    <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931zm0 0L19.5 7.125M18 14v4.75A2.25 2.25 0 0115.75 21H5.25A2.25 2.25 0 013 18.75V8.25A2.25 2.25 0 015.25 6H10" />
                                                </svg>
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            </div>

                            {/* Lorebooks */}
                            <div>
                                <div className="mb-4 flex items-center justify-between bg-gray-700 p-3 rounded">
                                    <label className="text-sm text-gray-200 flex items-center gap-2">
                                        Manual Reflection
                                        <HelpTooltip text="Force the character to reflect on recent chat history and update their Lorebook." side="top" />
                                    </label>
                                    <button
                                        onClick={handleTriggerReflection}
                                        disabled={isReflecting}
                                        className={`px-3 py-1 rounded text-xs text-white ${isReflecting ? 'bg-gray-500 cursor-not-allowed' : 'bg-purple-600 hover:bg-purple-500'}`}
                                    >
                                        {isReflecting ? 'Reflecting...' : 'Trigger Now'}
                                    </button>
                                </div>

                                <div className="flex justify-between items-center mb-2">
                                    <h3 className="font-semibold text-gray-400 text-sm uppercase tracking-wider flex items-center gap-2">
                                        Lore Books
                                        <HelpTooltip text="Enable Lorebooks to provide extra knowledge/context to the AI." side="right" />
                                    </h3>
                                    <button onClick={() => setShowLorebookManage(true)} className="text-xs text-blue-400 hover:text-blue-300">Manage</button>
                                </div>
                                <div className="space-y-2">
                                    {lorebooks.map(lb => (
                                        <label key={lb.id || lb.name} className="flex items-center space-x-3 p-2 rounded hover:bg-gray-700 cursor-pointer">
                                            <input
                                                type="checkbox"
                                                checked={selectedLorebooks.includes(lb.name)}
                                                onChange={() => toggleLorebook(lb.name)}
                                                className="w-5 h-5 rounded border-gray-600 bg-gray-700 text-blue-600 focus:ring-blue-500"
                                            />
                                            <span>{lb.name}</span>
                                        </label>
                                    ))}
                                </div>
                            </div>

                            <hr className="my-6 border-gray-700" />
                        </div>
                    </div>
                )
            }

            {/* Persona Edit Modal */}
            {
                showPersonaEdit && (
                    <div className="absolute inset-0 bg-black/80 z-50 flex items-center justify-center p-4">
                        <div className="bg-gray-800 rounded-2xl w-full max-w-md p-6">
                            <h2 className="text-xl font-bold mb-4">{showPersonaEdit === 'new' ? 'New Persona' : 'Edit Persona'}</h2>
                            <form onSubmit={savePersona} className="space-y-4">
                                <div>
                                    <label className="block text-sm font-medium text-gray-400">Name</label>
                                    <input name="name" defaultValue={typeof showPersonaEdit !== 'string' ? showPersonaEdit.name : ''} className="w-full bg-gray-700 rounded p-2 text-white" required />
                                </div>
                                <div>
                                    <label className="block text-sm font-medium text-gray-400">Description</label>
                                    <textarea name="description" defaultValue={typeof showPersonaEdit !== 'string' ? showPersonaEdit.description : ''} rows={3} className="w-full bg-gray-700 rounded p-2 text-white" />
                                </div>
                                <div>
                                    <PersonaAvatarPicker
                                        currentAvatar={editPersonaAvatar}
                                        onAvatarChange={setEditPersonaAvatar}
                                    />
                                </div>
                                <div>
                                    <label className="block text-sm font-medium text-gray-400">Linked Character (for memories)</label>
                                    <select name="characterId" defaultValue={typeof showPersonaEdit !== 'string' ? showPersonaEdit.characterId || '' : ''} className="w-full bg-gray-700 rounded p-2 text-white">
                                        <option value="">None</option>
                                        {allCharacters.map(c => (
                                            <option key={c.id} value={c.id}>{c.name}</option>
                                        ))}
                                    </select>
                                </div>
                                <div className="flex justify-between items-center pt-2">
                                    {typeof showPersonaEdit !== 'string' ? (
                                        <button
                                            type="button"
                                            onClick={() => deletePersona(showPersonaEdit.id)}
                                            className="text-red-400 hover:text-red-300 px-2 py-2 text-sm"
                                        >
                                            Delete Persona
                                        </button>
                                    ) : <div></div>}
                                    <div className="flex space-x-2">
                                        <button type="button" onClick={() => setShowPersonaEdit(null)} className="text-gray-400 hover:text-white px-4 py-2">Cancel</button>
                                        <button type="submit" className="bg-blue-600 hover:bg-blue-500 text-white px-4 py-2 rounded">Save</button>
                                    </div>
                                </div>
                            </form>
                        </div>
                    </div>
                )
            }

            {/* Lorebook Manage Modal */}
            {
                showLorebookManage && (
                    <div className="absolute inset-0 bg-black/80 z-50 flex items-center justify-center p-4">
                        <div className="bg-gray-800 rounded-2xl w-full max-w-4xl p-6 max-h-[90vh] overflow-y-auto">
                            <div className="flex justify-between items-center mb-4">
                                <h2 className="text-xl font-bold">Manage Lore Books</h2>
                                <button onClick={() => {
                                    setShowLorebookManage(false);
                                    setEditingLorebook(null);
                                    setEditingEntry(null);
                                }} className="text-gray-400 hover:text-white">Close</button>
                            </div>

                            {!editingLorebook ? (
                                <div>
                                    <button onClick={() => setEditingLorebook('new')} className="w-full bg-blue-600 hover:bg-blue-500 text-white py-2 rounded-lg mb-4">Create New Book</button>
                                    <div className="space-y-2">
                                        {lorebooks.map(lb => (
                                            <div key={lb.id || lb.name} className="flex justify-between items-center p-3 bg-gray-700 rounded">
                                                <div>
                                                    <div className="font-bold">{lb.name}</div>
                                                    <div className="text-xs text-gray-400 truncate max-w-xs">{lb.description}</div>
                                                </div>
                                                <div className="flex space-x-2">
                                                    <button onClick={() => loadLorebookDetails(lb.id!)} className="text-blue-400 hover:text-blue-300">Edit</button>
                                                    <button onClick={() => deleteLorebook(lb.id!)} className="text-red-400 hover:text-red-300">Delete</button>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            ) : (
                                <div className="flex flex-col h-full">
                                    <div className="flex justify-between items-center mb-4">
                                        <h3 className="text-lg font-semibold">{typeof editingLorebook === 'string' ? 'New Book' : editingLorebook.name}</h3>
                                        <button onClick={() => {
                                            setEditingLorebook(null);
                                            setEditingEntry(null);
                                        }} className="text-gray-400 hover:text-white">Back to List</button>
                                    </div>

                                    <form onSubmit={saveLorebook} className="space-y-4 mb-6 border-b border-gray-700 pb-6">
                                        <div className="grid grid-cols-2 gap-4">
                                            <div>
                                                <label className="block text-sm font-medium text-gray-400">Name</label>
                                                <input name="name" defaultValue={typeof editingLorebook !== 'string' ? editingLorebook.name : ''} className="w-full bg-gray-700 rounded p-2 text-white" required />
                                            </div>
                                            <div>
                                                <label className="block text-sm font-medium text-gray-400">Description</label>
                                                <input name="description" defaultValue={typeof editingLorebook !== 'string' ? editingLorebook.description : ''} className="w-full bg-gray-700 rounded p-2 text-white" />
                                            </div>
                                        </div>
                                        <div className="flex justify-end">
                                            <button type="submit" className="bg-blue-600 hover:bg-blue-500 text-white px-4 py-2 rounded">Save Details</button>
                                        </div>
                                    </form>

                                    {typeof editingLorebook !== 'string' && (
                                        <div className="flex-1">
                                            <div className="flex justify-between items-center mb-2">
                                                <h4 className="font-semibold text-gray-400">Entries</h4>
                                                <button onClick={() => setEditingEntry('new')} className="text-xs text-blue-400 hover:text-blue-300">+ Add Entry</button>
                                            </div>

                                            {!editingEntry ? (
                                                <div className="space-y-2 max-h-[400px] overflow-y-auto">
                                                    {editingLorebook.entries?.map(entry => (
                                                        <div key={entry.id} className="bg-gray-700 p-3 rounded flex justify-between items-start">
                                                            <div className="flex-1 mr-4">
                                                                <div className="flex items-center gap-2 mb-1">
                                                                    <span className={`w-2 h-2 rounded-full ${entry.enabled ? 'bg-green-500' : 'bg-red-500'}`}></span>
                                                                    <span className="font-bold text-sm">{entry.label || 'No Label'}</span>
                                                                    {entry.isAlwaysIncluded && <span className="text-xs bg-purple-900 text-purple-200 px-1 rounded border border-purple-700">Lore</span>}
                                                                    <span className="text-xs bg-gray-600 px-1 rounded text-gray-300" title="Weight">W: {entry.weight || 5}</span>
                                                                </div>
                                                                <div className="text-xs text-gray-300 line-clamp-2 mb-1">{entry.content}</div>
                                                                <div className="text-xs text-gray-500 font-mono mb-1">
                                                                    {JSON.parse(entry.keywords || '[]').join(', ')}
                                                                </div>
                                                                <div className="text-[10px] text-gray-500">
                                                                    {(entry as any).createdAt ? new Date((entry as any).createdAt).toLocaleString() : 'Unknown Date'}
                                                                </div>
                                                            </div>
                                                            <div className="flex flex-col gap-2">
                                                                <button onClick={() => setEditingEntry(entry)} className="text-blue-400 hover:text-blue-300 text-xs">Edit</button>
                                                                <button onClick={() => deleteEntry(entry.id)} className="text-red-400 hover:text-red-300 text-xs">Delete</button>
                                                            </div>
                                                        </div>
                                                    ))}
                                                    {(!editingLorebook.entries || editingLorebook.entries.length === 0) && (
                                                        <p className="text-gray-500 text-center py-4">No entries yet.</p>
                                                    )}
                                                </div>
                                            ) : (
                                                <div className="bg-gray-700 p-4 rounded">
                                                    <h4 className="font-bold mb-4">{editingEntry === 'new' ? 'New Entry' : 'Edit Entry'}</h4>
                                                    <form onSubmit={saveEntry} className="space-y-4">
                                                        <div>
                                                            <label className="block text-sm font-medium text-gray-400">Title (Label)</label>
                                                            <input
                                                                name="label"
                                                                defaultValue={typeof editingEntry !== 'string' ? editingEntry.label || '' : ''}
                                                                className="w-full bg-gray-800 rounded p-2 text-white"
                                                                placeholder="e.g. The Great War, Magic System..."
                                                            />
                                                        </div>
                                                        <div>
                                                            <label className="block text-sm font-medium text-gray-400">Content</label>
                                                            <textarea name="content" defaultValue={typeof editingEntry !== 'string' ? editingEntry.content : ''} rows={4} className="w-full bg-gray-800 rounded p-2 text-white" required />
                                                        </div>
                                                        <div>
                                                            <label className="block text-sm font-medium text-gray-400">Keywords (comma separated)</label>
                                                            <input
                                                                name="keywords"
                                                                defaultValue={typeof editingEntry !== 'string' ? JSON.parse(editingEntry.keywords || '[]').join(', ') : ''}
                                                                className="w-full bg-gray-800 rounded p-2 text-white"
                                                                placeholder="keyword1, keyword2, phrase three"
                                                            />
                                                        </div>
                                                        <div>
                                                            <label className="block text-sm font-medium text-gray-400">Weight (1-10)</label>
                                                            <input
                                                                type="number"
                                                                name="weight"
                                                                min="1"
                                                                max="10"
                                                                defaultValue={typeof editingEntry !== 'string' ? editingEntry.weight || 5 : 5}
                                                                className="w-full bg-gray-800 rounded p-2 text-white"
                                                            />
                                                        </div>
                                                        <div className="flex items-center">
                                                            <input
                                                                type="checkbox"
                                                                name="enabled"
                                                                defaultChecked={typeof editingEntry !== 'string' ? editingEntry.enabled : true}
                                                                className="w-4 h-4 rounded border-gray-600 bg-gray-800 text-blue-600 focus:ring-blue-500 mr-2"
                                                            />
                                                            <label className="text-sm text-gray-400">Enabled</label>
                                                        </div>
                                                        <div className="flex items-center">
                                                            <input
                                                                type="checkbox"
                                                                name="isAlwaysIncluded"
                                                                defaultChecked={typeof editingEntry !== 'string' ? editingEntry.isAlwaysIncluded : false}
                                                                className="w-4 h-4 rounded border-gray-600 bg-gray-800 text-purple-600 focus:ring-purple-500 mr-2"
                                                            />
                                                            <label className="text-sm text-gray-400">Always Included (Lore)</label>
                                                        </div>
                                                        <div className="flex justify-end space-x-2">
                                                            <button type="button" onClick={() => setEditingEntry(null)} className="text-gray-400 hover:text-white px-4 py-2">Cancel</button>
                                                            <button type="submit" className="bg-blue-600 hover:bg-blue-500 text-white px-4 py-2 rounded">Save Entry</button>
                                                        </div>
                                                    </form>
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            )
                            }
                        </div >
                    </div >
                )
            }

            {/* Prompt Viewer Modal */}
            {
                viewingPrompt && (
                    <div className="absolute inset-0 bg-black/80 z-50 flex items-center justify-center p-4">
                        <div className="bg-gray-800 rounded-2xl w-full max-w-4xl p-6 h-[80vh] flex flex-col">
                            <div className="flex justify-between items-center mb-4">
                                <h2 className="text-xl font-bold">Prompt Log</h2>
                                <div className="flex items-center gap-2">
                                    <button
                                        onClick={() => {
                                            let content = viewingPrompt;
                                            try {
                                                const parsed = JSON.parse(viewingPrompt);
                                                if (parsed.prompt) content = parsed.prompt;
                                                else if (Array.isArray(parsed.messages)) content = parsed.messages.map((m: any) => `[${m.role}]\n${m.content}`).join('\n\n');
                                            } catch (e) { }
                                            navigator.clipboard.writeText(content);
                                        }}
                                        className="text-xs bg-gray-700 hover:bg-gray-600 px-3 py-1 rounded text-white"
                                    >
                                        Copy
                                    </button>
                                    <button onClick={() => setViewingPrompt(null)} className="text-gray-400 hover:text-white">
                                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                                        </svg>
                                    </button>
                                </div>
                            </div>

                            {(() => {
                                let content = viewingPrompt;
                                let stats = null;
                                try {
                                    const parsed = JSON.parse(viewingPrompt);
                                    if (parsed.breakdown) {
                                        content = parsed.prompt
                                            || (Array.isArray(parsed.messages) ? parsed.messages.map((m: any) => `[${m.role}]\n${m.content}`).join('\n\n') : '');
                                        stats = parsed;
                                    }
                                } catch (e) {
                                    // Not JSON, legacy format
                                }

                                return (
                                    <>
                                        {stats && (
                                            <div className="mb-4 bg-gray-900 p-4 rounded-lg space-y-3">
                                                <div className="flex justify-between text-sm text-gray-400 mb-1">
                                                    <span>Context Usage</span>
                                                    <span>{stats.promptTokens ? stats.promptTokens : `~${Math.round(stats.breakdown.total / 4)}`} / {stats.contextLimit} tokens ({stats.breakdown.total} chars)</span>
                                                </div>
                                                <div className="w-full bg-gray-700 rounded-full h-4 overflow-hidden flex">
                                                    <div style={{ width: `${(stats.breakdown.system / 4 / stats.contextLimit) * 100}%` }} className="bg-red-500 h-full" title={`System: ${Math.round(stats.breakdown.system / 4)} tokens`} />
                                                    <div style={{ width: `${(stats.breakdown.lorebook / 4 / stats.contextLimit) * 100}%` }} className="bg-green-500 h-full" title={`Lorebook: ${Math.round(stats.breakdown.lorebook / 4)} tokens`} />
                                                    <div style={{ width: `${(stats.breakdown.memories / 4 / stats.contextLimit) * 100}%` }} className="bg-yellow-500 h-full" title={`Memories: ${Math.round(stats.breakdown.memories / 4)} tokens`} />
                                                    <div style={{ width: `${(stats.breakdown.summary / 4 / stats.contextLimit) * 100}%` }} className="bg-purple-500 h-full" title={`Summary: ${Math.round(stats.breakdown.summary / 4)} tokens`} />
                                                    <div style={{ width: `${(stats.breakdown.history / 4 / stats.contextLimit) * 100}%` }} className="bg-blue-500 h-full" title={`History: ${Math.round(stats.breakdown.history / 4)} tokens`} />
                                                </div>
                                                <div className="flex flex-wrap gap-4 text-xs">
                                                    <div className="flex items-center gap-1"><div className="w-2 h-2 rounded-full bg-red-500" /> System: {Math.round(stats.breakdown.system / 4)}</div>
                                                    <div className="flex items-center gap-1"><div className="w-2 h-2 rounded-full bg-green-500" /> Lorebook: {Math.round(stats.breakdown.lorebook / 4)}</div>
                                                    <div className="flex items-center gap-1"><div className="w-2 h-2 rounded-full bg-yellow-500" /> Memories: {Math.round(stats.breakdown.memories / 4)}</div>
                                                    <div className="flex items-center gap-1"><div className="w-2 h-2 rounded-full bg-purple-500" /> Summary: {Math.round(stats.breakdown.summary / 4)}</div>
                                                    <div className="flex items-center gap-1"><div className="w-2 h-2 rounded-full bg-blue-500" /> History: {Math.round(stats.breakdown.history / 4)}</div>
                                                </div>
                                            </div>
                                        )}
                                        <pre className="flex-1 overflow-auto bg-gray-900 p-4 rounded text-xs md:text-sm font-mono whitespace-pre-wrap text-gray-300">
                                            {content}
                                        </pre>
                                    </>
                                );
                            })()}
                        </div>
                    </div>
                )
            }

            {/* Chat on the left; on a wide screen the idle video can slide in on the right. */}
            <div className="flex flex-1 min-h-0">
            <div className="flex flex-col flex-1 min-w-0">
            {/* Chat Area */}
            <div className="flex-1 overflow-y-auto p-4 space-y-4">
                {messages.map((msg, idx) => {
                    // Find persona for avatar
                    let avatarPath = null;
                    if (msg.role === 'user') {
                        // Try to find persona by name stored in message
                        if (msg.name) {
                            const p = personas.find(p => p.name === msg.name);
                            if (p) avatarPath = p.avatarPath;
                        }
                        // Fallback to current selected persona if no name stored (legacy) or name matches
                        if (!avatarPath && selectedPersonaId) {
                            const p = personas.find(p => p.id === selectedPersonaId);
                            if (p && (!msg.name || p.name === msg.name)) avatarPath = p.avatarPath;
                        }
                    }

                    const swipeProps = (msg.role === 'assistant' && msg.id && msg.swipes && JSON.parse(msg.swipes).length > 1 && idx === messages.length - 1) ? {
                        onTouchStart,
                        onTouchMove,
                        onTouchEnd: () => onTouchEnd(msg.id!)
                    } : {};

                    return (
                        <div key={idx} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'} items-end gap-2`}>
                            {/* Assistant Avatar (Left) */}
                            {msg.role === 'assistant' && (
                                <div className="w-8 h-8 rounded-full overflow-hidden relative flex-shrink-0 bg-gray-700">
                                    <Image src={character.avatarPath || '/placeholder.png'} alt={character.name} fill className="object-cover" unoptimized />
                                </div>
                            )}

                            <div
                                {...swipeProps}
                                className={`max-w-[80%] rounded-2xl relative group ${msg.role === 'user'
                                    ? 'bg-blue-600 text-white rounded-br-none px-3 pb-3 pt-10'
                                    : 'bg-gray-700 text-gray-100 rounded-bl-none px-3 pb-3 pt-10'
                                    } ${msg.viaCall ? 'ring-1 ring-emerald-400/70' : ''}`}
                            >
                                <div className="whitespace-pre-wrap">
                                    {/* Spacer for controls on mobile to prevent overlap */}
                                    <div
                                        className="float-right h-6 md:hidden"
                                        aria-hidden="true"
                                    />
                                    {formatMessage(msg.content, msg)}
                                </div>

                                {(() => {
                                    // Pages a reply drew on, for the swipe being shown.
                                    let list: { title: string; url: string }[] | null = null;
                                    try { list = msg.sources ? JSON.parse(msg.sources)?.[msg.currentIndex || 0] ?? null : null; } catch { /* ignore */ }
                                    if (!Array.isArray(list) || list.length === 0) return null;
                                    return (
                                        <div className="mt-2 pt-2 border-t border-white/10 text-xs text-white/60 flex flex-wrap gap-x-2 gap-y-1 min-w-0">
                                            <span>Sources:</span>
                                            {list.filter(s => typeof s?.url === 'string' && s.url.startsWith('https://')).map((s, i) => (
                                                <a key={i} href={s.url} target="_blank" rel="noopener noreferrer nofollow" className="underline hover:text-white break-all" title={s.url}>
                                                    {(() => { try { return new URL(s.url).hostname.replace(/^www\./, ''); } catch { return 'link'; } })()}
                                                </a>
                                            ))}
                                        </div>
                                    );
                                })()}

                                {(() => {
                                    // Sent because of a reminder: say which, and let it be ticked off.
                                    const run = msg.id ? reminderRuns[msg.id] : undefined;
                                    if (!run) return null;
                                    // A check-in has nothing to tick off.
                                    if (run.checkIn) return <div className="mt-2 pt-2 border-t border-white/10 text-xs text-white/60">Check-in: {run.text}</div>;
                                    return (
                                        <div className="mt-2 pt-2 border-t border-white/10 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-white/60">
                                            <span className="min-w-0 break-words">Reminder: {run.text}</span>
                                            <button
                                                type="button"
                                                aria-pressed={!!run.doneAt}
                                                onClick={() => markReminderDone(msg.id!, run.runId, !run.doneAt)}
                                                className={`px-2 py-0.5 rounded-full border ${run.doneAt ? 'border-green-400 bg-green-500/20 text-green-300' : 'border-white/30 hover:border-white text-white/80'}`}
                                            >
                                                {run.doneAt ? '✓ Done' : 'Mark done'}
                                            </button>
                                        </div>
                                    );
                                })()}

                                {(msg.id ? reminderNotes[msg.id] || [] : []).map((note, i) => (
                                    <div key={`note-${i}`} className="mt-2 pt-2 border-t border-white/10 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-white/60">
                                        <span className="min-w-0 break-words">
                                            {note.action === 'set' && <>{character.name.trim()} set a reminder: <span className="text-white/80">{note.text}</span>, {note.when}</>}
                                            {note.action === 'stopped' && <>{character.name.trim()} paused the reminder: <span className="text-white/80">{note.text}</span></>}
                                            {note.action === 'unclear' && <>{character.name.trim()} meant to change a reminder (“{note.text}”) but it was not clear enough to act on. Nothing was changed; you can do it on the Reminders tab.</>}
                                            {note.action === 'untimed' && <>Nothing was set for “{note.text}”: a reminder needs a day and a time, a check-in how often. Say when, or add it on the Reminders tab.</>}
                                            {note.action === 'claimed' && <>{character.name.trim()} said a reminder was set, but nothing was. Say the day and time again, or add it on the Reminders tab.</>}
                                            {note.action === 'full' && <>The reminder “{note.text}” was not added: the list is full.</>}
                                        </span>
                                        {(note.action === 'set' || note.action === 'stopped') && (
                                            <button type="button" onClick={() => undoReminderNote(note)} className="px-2 py-0.5 rounded-full border border-white/30 hover:border-white text-white/80">Undo</button>
                                        )}
                                    </div>
                                ))}

                                {msg.viaCall && (
                                    <div className="mt-1 flex items-center gap-1 text-[10px] text-white/60" title="Said during a voice call">
                                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-3 h-3" aria-hidden="true">
                                            <path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25c1.1.37 2.3.57 3.6.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.3.2 2.5.57 3.6a1 1 0 0 1-.25 1z" />
                                        </svg>
                                        <span>Voice call</span>
                                    </div>
                                )}

                                {/* Log Button */}
                                {msg.promptUsed && (
                                    <button
                                        onClick={() => setViewingPrompt(msg.promptUsed!)}
                                        className="text-[10px] text-white/50 hover:text-white mt-1 block text-right w-full"
                                    >
                                        View Prompt
                                    </button>
                                )}

                                {/* Swipe & Regenerate Controls */}
                                {msg.role === 'assistant' && msg.id && (
                                    <div className="flex items-center justify-between mt-2 pt-2 border-t border-gray-600/50">
                                        <div className="flex items-center gap-1">
                                            {msg.swipes && JSON.parse(msg.swipes).length > 1 && idx === messages.length - 1 && (
                                                <>
                                                    <button onClick={() => handleSwipe(msg.id!, 'left')} className="p-1 hover:text-white text-gray-400">
                                                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4">
                                                            <path fillRule="evenodd" d="M12.79 5.23a.75.75 0 01-.02 1.06L8.832 10l3.938 3.71a.75.75 0 11-1.04 1.08l-4.5-4.25a.75.75 0 010-1.08l4.5-4.25a.75.75 0 011.06.02z" clipRule="evenodd" />
                                                        </svg>
                                                    </button>
                                                    <span className="text-[10px] text-gray-400">
                                                        {(msg.currentIndex || 0) + 1}/{JSON.parse(msg.swipes).length}
                                                    </span>
                                                    <button onClick={() => handleSwipe(msg.id!, 'right')} className="p-1 hover:text-white text-gray-400">
                                                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4">
                                                            <path fillRule="evenodd" d="M7.21 14.77a.75.75 0 01.02-1.06L11.168 10 7.23 6.29a.75.75 0 111.04-1.08l4.5 4.25a.75.75 0 010 1.08l-4.5 4.25a.75.75 0 01-1.06-.02z" clipRule="evenodd" />
                                                        </svg>
                                                    </button>
                                                </>
                                            )}
                                        </div>
                                        {idx === messages.length - 1 && (
                                            <button onClick={() => handleRegenerate(msg.id!)} className="p-1 hover:text-white text-gray-400" title="Regenerate">
                                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                                                    <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99" />
                                                </svg>
                                            </button>
                                        )}
                                    </div>
                                )}
                                <div className="absolute top-1 right-1 flex gap-1 opacity-100 md:opacity-0 md:group-hover:opacity-100 transition-opacity">
                                    {msg.role === 'assistant' && (
                                        <>
                                            {(() => {
                                                const hasAudio = (() => {
                                                    try {
                                                        const paths = msg.audioPaths ? JSON.parse(msg.audioPaths) : [];
                                                        return !!paths[msg.currentIndex || 0];
                                                    } catch (e) { return false; }
                                                })();

                                                return (
                                                    <>
                                                        <button
                                                            onClick={() => playTTS(msg.content, msg.id, msg.currentIndex || 0, false)}
                                                            className="text-gray-400 hover:text-blue-400 p-1"
                                                            title={hasAudio ? (isPlaying && playingMessageId === msg.id ? "Pause" : "Play") : "Generate Audio"}
                                                            disabled={audioGeneratingId === msg.id}
                                                        >
                                                            {audioGeneratingId === msg.id ? (
                                                                <div className="animate-spin h-5 w-5 border-2 border-blue-500 border-t-transparent rounded-full" />
                                                            ) : hasAudio ? (
                                                                isPlaying && playingMessageId === msg.id ? (
                                                                    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5">
                                                                        <path fillRule="evenodd" d="M6.75 5.25a.75.75 0 01.75-.75H9a.75.75 0 01.75.75v13.5a.75.75 0 01-.75.75H7.5a.75.75 0 01-.75-.75V5.25zm7.5 0A.75.75 0 0115 4.5h1.5a.75.75 0 01.75.75v13.5a.75.75 0 01-.75.75H15a.75.75 0 01-.75-.75V5.25z" clipRule="evenodd" />
                                                                    </svg>
                                                                ) : (
                                                                    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5">
                                                                        <path fillRule="evenodd" d="M4.5 5.653c0-1.426 1.529-2.33 2.779-1.643l11.54 6.348c1.295.712 1.295 2.573 0 3.285L7.28 19.991c-1.25.687-2.779-.217-2.779-1.643V5.653z" clipRule="evenodd" />
                                                                    </svg>
                                                                )
                                                            ) : (
                                                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
                                                                    <path strokeLinecap="round" strokeLinejoin="round" d="M19.114 5.636a9 9 0 010 12.728M16.463 8.288a5.25 5.25 0 010 7.424M6.75 8.25l4.72-4.72a.75.75 0 011.28.53v15.88a.75.75 0 01-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.01 9.01 0 012.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75z" />
                                                                </svg>
                                                            )}
                                                        </button>
                                                        {hasAudio && (
                                                            <button
                                                                onClick={() => playTTS(msg.content, msg.id, msg.currentIndex || 0, true)}
                                                                className="text-gray-400 hover:text-blue-400 p-1"
                                                                title="Regenerate Audio"
                                                                disabled={audioGeneratingId === msg.id}
                                                            >
                                                                {audioGeneratingId === msg.id ? (
                                                                    // We can also just hide it or show same spinner. Let's show spinner if we want, or just disable it since the main button shows spinner.
                                                                    // User requested "Also when the regnerate audio button is clicked."
                                                                    // Let's show spinner here too if it was clicked? But we can only have one spinner state for the message.
                                                                    // If we use the same state, both buttons will spin if we don't differentiate.
                                                                    // Actually, usually you replace the button clicked with a spinner.
                                                                    // If we replace both with spinner it looks weird.
                                                                    // Let's just disable this one and let the main one spin?
                                                                    // Or better, let's make this one spin too if meaningful.
                                                                    // The requirement says: "when user clicks the generate audio button... icon should change... Also when the regnerate audio button is clicked."
                                                                    // I'll make the main Play button show spinner. And disable this one.
                                                                    // If user clicked Regenerate, the Play button will turn into a spinner (because hasAudio is true).
                                                                    // Wait, if hasAudio is true, the first button shows Play/Pause.
                                                                    // If I click Regenerate, playTTS sets loading.
                                                                    // The first button condition: audioGeneratingId === msg.id ? SPINNER : hasAudio ? PLAY : GEN
                                                                    // So the first button becomes a spinner.
                                                                    // The second button (Regenerate) is still visible. I should probably just disable it or make it spin too?
                                                                    // Let's disable it to avoid confusion.
                                                                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5 opacity-50">
                                                                        <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99" />
                                                                    </svg>
                                                                ) : (
                                                                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
                                                                        <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99" />
                                                                    </svg>
                                                                )}
                                                            </button>
                                                        )}
                                                    </>
                                                );
                                            })()}
                                        </>
                                    )}
                                    <button
                                        onClick={() => handleCopy(msg.content, (msg as any).id || idx)}
                                        className="text-gray-400 hover:text-white p-1"
                                        title="Copy"
                                    >
                                        {copiedId === ((msg as any).id || idx) ? (
                                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5 text-green-400">
                                                <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                                            </svg>
                                        ) : (
                                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
                                                <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 17.25v3.375c0 .621-.504 1.125-1.125 1.125h-9.75a1.125 1.125 0 01-1.125-1.125V7.875c0-.621.504-1.125 1.125-1.125H6.75a9.06 9.06 0 011.5.124m7.5 10.376h3.375c.621 0 1.125-.504 1.125-1.125V11.25c0-4.46-3.243-8.161-7.5-8.876a9.06 9.06 0 00-1.5-.124H9.375c-.621 0-1.125.504-1.125 1.125v3.5m7.5 10.375H9.375a1.125 1.125 0 01-1.125-1.125v-9.25m12 6.625v-1.875a3.375 3.375 0 00-3.375-3.375h-1.5" />
                                            </svg>
                                        )}
                                    </button>
                                    <button
                                        onClick={() => deleteMessage((msg as any).id)}
                                        className="text-gray-400 hover:text-red-400 p-1"
                                        title="Delete from here"
                                    >
                                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0" />
                                        </svg>
                                    </button>
                                </div>
                            </div>

                            {/* User Avatar (Right) */}
                            {msg.role === 'user' && (
                                <div className="w-8 h-8 rounded-full overflow-hidden relative flex-shrink-0 bg-gray-700">
                                    {avatarPath ? (
                                        <Image src={avatarPath} alt="User" fill className="object-cover" unoptimized />
                                    ) : (
                                        <div className="flex items-center justify-center h-full text-xs text-gray-400">
                                            {msg.name ? msg.name[0] : 'U'}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    )
                })}

                {isLoading && !rewriting && !messages.some(m => m.streaming) && (
                    <div className="flex justify-start">
                        <div className="bg-gray-700 text-gray-100 rounded-2xl rounded-bl-none px-4 py-2">
                            <span className="animate-pulse">...</span>
                        </div>
                    </div>
                )}
                <div ref={messagesEndRef} />
            </div>

            {inCall && currentSessionId && character && (
                <CallMode
                    sessionId={currentSessionId}
                    character={character}
                    personaId={selectedPersonaId}
                    lorebooks={selectedLorebooks}
                    options={{
                        temperature: responseStyle === 'short'
                            ? (defaultShortTemperature !== undefined ? defaultShortTemperature : temperature)
                            : (defaultLongTemperature !== undefined ? defaultLongTemperature : temperature),
                        top_p,
                        top_k,
                        min_p,
                    }}
                    trimLength={trimLength}
                    webSearch={webSearch}
                    silenceSeconds={callSilenceSeconds ?? 5}
                    onSilenceSecondsChange={seconds => updateSettings({ callSilenceSeconds: seconds })}
                    onUserMessage={message => setMessages(prev => [...prev, message])}
                    onAssistantMessage={message => setMessages(prev => [...prev, message])}
                    onReminderNotes={notes => takeReminderNotes(notes, false)}
                    onTurnFailed={() => { if (currentSessionId) void reloadMessages(currentSessionId); }}
                    onClose={() => { setInCall(false); if (currentSessionId) void reloadMessages(currentSessionId); }}
                />
            )}

            {/* Input Area */}
            <div className="p-3 bg-gray-800 border-t border-gray-700 relative">
                {viewingPictures && !searchingFor && (
                    <div role="status" className="mb-2 px-3 py-2 rounded bg-blue-900/30 border border-blue-700/40 text-sm text-blue-100 flex items-center gap-3">
                        <div className="animate-spin h-4 w-4 border-2 border-blue-300 border-t-transparent rounded-full shrink-0"></div>
                        <span className="truncate">{character?.name || 'The character'} is looking at the picture…</span>
                    </div>
                )}
                <AttachedPreviews pictures={pictures} />
                {searchingFor && (
                    <div role="status" className="mb-2 px-3 py-2 rounded bg-blue-900/30 border border-blue-700/40 text-sm text-blue-100 flex items-center gap-3">
                        <div className="animate-spin h-4 w-4 border-2 border-blue-300 border-t-transparent rounded-full shrink-0"></div>
                        <span className="truncate">Searching the web for “{searchingFor}”…</span>
                    </div>
                )}
                {replyNotice && (
                    <div role="status" className="mb-2 px-3 py-2 rounded bg-yellow-900/40 border border-yellow-700/50 text-sm text-yellow-100 flex items-start gap-3">
                        <span className="flex-1">{replyNotice}</span>
                        <button onClick={() => { stopResync(); setReplyNotice(''); }} className="text-yellow-200 hover:text-white" aria-label="Dismiss">✕</button>
                    </div>
                )}
                <div className="flex items-end gap-2 bg-gray-900 rounded-2xl p-2 border border-gray-700 focus-within:border-blue-500 transition-colors relative">
                    <div className="flex flex-col items-center gap-1 flex-shrink-0">
                    <button
                        onClick={handleRewrite}
                        disabled={isLoading || !currentSessionId || (!canUndoRewrite && !input.trim())}
                        className={`p-2 rounded-full transition-colors hover:bg-gray-700 disabled:opacity-40 disabled:hover:bg-transparent ${canUndoRewrite ? 'text-purple-300 hover:text-white' : 'text-gray-400 hover:text-purple-300'}`}
                        title={canUndoRewrite ? 'Put back what I wrote' : `Rewrite what I wrote in ${currentPersona?.name?.trim() || 'my persona'}'s voice`}
                        aria-label={canUndoRewrite ? 'Put back what I wrote' : 'Rewrite my message in my persona\'s voice'}
                    >
                        {rewriting ? (
                            <div className="w-6 h-6 p-0.5"><div className="animate-spin h-full w-full border-2 border-purple-300 border-t-transparent rounded-full" /></div>
                        ) : canUndoRewrite ? (
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M9 15L3 9m0 0l6-6M3 9h12a6 6 0 010 12h-3" />
                            </svg>
                        ) : (
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09zM18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 00-2.456 2.456z" />
                            </svg>
                        )}
                    </button>
                    <button
                        onClick={handleImpersonate}
                        disabled={isLoading}
                        className="p-2 rounded-full text-gray-400 hover:text-white hover:bg-gray-700 transition-colors mb-1 flex-shrink-0"
                        title="Impersonate (Generate User Message)"
                    >
                        <div className="w-6 h-6 rounded-full overflow-hidden relative bg-gray-600">
                            {currentPersona?.avatarPath ? (
                                <Image src={currentPersona.avatarPath} alt="Persona" fill className="object-cover" unoptimized />
                            ) : (
                                <div className="flex items-center justify-center h-full text-[10px]">{currentPersona?.name?.[0] || 'U'}</div>
                            )}
                        </div>
                    </button>
                    </div>
                    <textarea
                        ref={textareaRef}
                        value={input}
                        onChange={(e) => {
                            setInput(e.target.value);
                        }}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.shiftKey) {
                                e.preventDefault();
                                // Enter never passes the turn; that needs the button, so it can't happen by accident.
                                if (input.trim() || pictures.attached.length > 0) sendMessage();
                            }
                        }}
                        onPaste={(e) => {
                            if (!pictures.enabled) return;
                            const pasted = Array.from(e.clipboardData.files).filter(f => f.type.startsWith('image/'));
                            if (pasted.length === 0) return;
                            e.preventDefault();
                            void pictures.addFiles(pasted);
                        }}
                        readOnly={rewriting}
                        placeholder="Type a message..."
                        className="flex-1 self-stretch bg-transparent text-white placeholder-gray-500 focus:outline-none resize-none max-h-72 py-2 px-2"
                        style={{ minHeight: '88px' }}
                    />

                    <div className="flex flex-col gap-2">
                        <button
                            onClick={() => {
                                if (currentAudio) currentAudio.pause();
                                setInCall(true);
                            }}
                            disabled={isLoading || !currentSessionId || !character}
                            className="p-2 text-gray-400 hover:text-green-400 transition-colors rounded-full hover:bg-gray-800 disabled:opacity-50"
                            title={`Call ${character?.name || ''} (hands-free voice)`}
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 6.75c0 8.284 6.716 15 15 15h2.25a2.25 2.25 0 002.25-2.25v-1.372c0-.516-.351-.966-.852-1.091l-4.423-1.106c-.44-.11-.902.055-1.173.417l-.97 1.293c-.282.376-.769.542-1.21.38a12.035 12.035 0 01-7.143-7.143c-.162-.441.004-.928.38-1.21l1.293-.97c.363-.271.527-.734.417-1.173L6.963 3.102a1.125 1.125 0 00-1.091-.852H4.5A2.25 2.25 0 002.25 4.5v2.25z" />
                            </svg>
                        </button>
                        <AttachButtons pictures={pictures} disabled={isLoading || !currentSessionId} />
                        <div className="relative">
                            <button
                                ref={emojiButtonRef}
                                onClick={() => setShowEmojiPicker(!showEmojiPicker)}
                                className="p-2 text-gray-400 hover:text-yellow-400 transition-colors rounded-full hover:bg-gray-800"
                                title="Add Emoji"
                            >
                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M15.182 15.182a4.5 4.5 0 01-6.364 0M21 12a9 9 0 11-18 0 9 9 0 0118 0zM9.75 9.75c0 .414-.168.75-.375.75S9 10.164 9 9.75 9.168 9 9.375 9s.375.336.375.75zm7.5 0c0 .414-.168.75-.375.75S16.5 10.164 16.5 9.75 16.668 9 16.875 9s.375.336.375.75z" />
                                </svg>
                            </button>
                            {showEmojiPicker && (
                                <div ref={emojiPickerRef} style={{ position: 'absolute', bottom: '100%', right: '0', marginBottom: '8px', zIndex: 50 }}>
                                    <EmojiPicker onEmojiClick={onEmojiClick} theme={Theme.DARK} width={300} height={400} />
                                </div>
                            )}
                        </div>
                        <button
                            onClick={() => sendMessage(!hasDraft)}
                            disabled={isLoading || pictures.uploading || (!hasDraft && messages.length === 0)}
                            title={hasDraft ? 'Send' : `Pass your turn (let ${character?.name || 'them'} continue)`}
                            className={`p-2 rounded-full text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors ${hasDraft ? 'bg-blue-600 hover:bg-blue-500' : 'bg-gray-600 hover:bg-gray-500'}`}
                        >
                            {hasDraft ? (
                                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5">
                                    <path d="M3.478 2.405a.75.75 0 00-.926.94l2.432 7.905H13.5a.75.75 0 010 1.5H4.984l-2.432 7.905a.75.75 0 00.926.94 60.519 60.519 0 0018.445-8.986.75.75 0 000-1.218A60.517 60.517 0 003.478 2.405z" />
                                </svg>
                            ) : (
                                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5">
                                    <path d="M5.055 7.06C3.805 6.347 2.25 7.25 2.25 8.69v6.62c0 1.44 1.555 2.343 2.805 1.628L12 12.97v2.34c0 1.44 1.555 2.343 2.805 1.628l5.79-3.308c1.26-.72 1.26-2.536 0-3.256l-5.79-3.308C13.555 6.346 12 7.25 12 8.69v2.34L5.055 7.06z" />
                                </svg>
                            )}
                        </button>
                    </div>
                </div>
            </div>
            </div>
            {character && <IdlePanel characterId={character.id} characterName={character.name} paused={inCall} />}
            </div>

            {/* Delete Character Confirmation Modal */}
            {
                showDeleteCharConfirm && (
                    <div className="fixed inset-0 bg-black/80 flex items-center justify-center p-4 z-[9999]" style={{ zIndex: 9999 }}>
                        <div className="bg-gray-800 rounded-2xl w-full max-w-md p-6 relative z-[10000]" style={{ zIndex: 10000 }}>
                            <h2 className="text-xl font-bold mb-4 text-red-500">Delete Character?</h2>
                            <p className="text-gray-300 mb-6">
                                Are you sure you want to delete <span className="font-bold text-white">{character?.name}</span>?
                                This will permanently delete the character, all chat sessions, voices, images, and videos.
                                This action cannot be undone.
                            </p>

                            <div className="mb-6 bg-gray-700 p-3 rounded">
                                <label className="flex items-center space-x-3 cursor-pointer">
                                    <input
                                        type="checkbox"
                                        checked={deleteCharWithLorebook}
                                        onChange={e => setDeleteCharWithLorebook(e.target.checked)}
                                        className="w-5 h-5 rounded border-gray-600 bg-gray-800 text-red-600 focus:ring-red-500"
                                    />
                                    <span className="text-sm">Also delete associated Lorebooks?</span>
                                </label>
                                {deleteCharWithLorebook && (
                                    <p className="text-xs text-red-400 mt-2 pl-8">
                                        Warning: This will delete any Lorebook listed in this character&apos;s profile.
                                    </p>
                                )}
                            </div>

                            <div className="flex justify-end space-x-3">
                                <button
                                    onClick={() => setShowDeleteCharConfirm(false)}
                                    className="px-4 py-2 text-gray-400 hover:text-white"
                                >
                                    Cancel
                                </button>
                                <button
                                    onClick={confirmDeleteCharacter}
                                    className="bg-red-600 hover:bg-red-500 text-white px-4 py-2 rounded"
                                >
                                    Confirm Delete
                                </button>
                            </div>
                        </div>
                    </div>
                )
            }
        </div >
    );
}
