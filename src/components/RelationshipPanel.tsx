'use client';

import { useCallback, useEffect, useState } from 'react';

interface DiaryEntry {
    id: number;
    content: string;
    entryDate: string;
}

interface Props {
    characterId: number;
    personaId: number | null;
}

/**
 * The always-in-context side of memory: the relationship profile (what the character
 * knows about this persona) and the character's diary. Both are written by the model
 * in the background and can be corrected here.
 */
export function RelationshipPanel({ characterId, personaId }: Props) {
    const [profile, setProfile] = useState('');
    const [savedProfile, setSavedProfile] = useState('');
    const [updatedAt, setUpdatedAt] = useState<string | null>(null);
    const [diary, setDiary] = useState<DiaryEntry[]>([]);
    const [saving, setSaving] = useState(false);
    const [showDiary, setShowDiary] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const persona = personaId || 0;

    const load = useCallback(async () => {
        try {
            setError(null);
            const [profileRes, diaryRes] = await Promise.all([
                fetch(`/api/profile?characterId=${characterId}&personaId=${persona}`),
                // The diary belongs to the character: every entry, whoever it was written about.
                fetch(`/api/diary?characterId=${characterId}`),
            ]);
            if (profileRes.ok) {
                const data = await profileRes.json();
                setProfile(data.content);
                setSavedProfile(data.content);
                setUpdatedAt(data.updatedAt);
            }
            if (diaryRes.ok) setDiary(await diaryRes.json());
        } catch {
            setError('Could not load the relationship profile.');
        }
    }, [characterId, persona]);

    useEffect(() => {
        load();
    }, [load]);

    const saveProfile = async () => {
        setSaving(true);
        setError(null);
        try {
            const res = await fetch('/api/profile', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ characterId, personaId: persona, content: profile }),
            });
            if (!res.ok) throw new Error();
            const data = await res.json();
            setSavedProfile(data.content);
            setProfile(data.content);
            setUpdatedAt(data.updatedAt);
        } catch {
            setError('Could not save the profile.');
        } finally {
            setSaving(false);
        }
    };

    const deleteEntry = async (id: number) => {
        if (!confirm('Delete this diary entry?')) return;
        const res = await fetch(`/api/diary/${id}`, { method: 'DELETE' });
        if (res.ok) setDiary(prev => prev.filter(e => e.id !== id));
    };

    const formatDate = (value: string) => {
        const date = new Date(value);
        return isNaN(date.getTime())
            ? value
            : date.toLocaleDateString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
    };

    return (
        <div className="space-y-4 mb-6 border-b border-gray-700 pb-6">
            <div className="bg-gray-700 p-4 rounded">
                <div className="flex items-baseline justify-between gap-2 mb-1">
                    <h4 className="font-bold">Relationship Profile</h4>
                    {updatedAt && <span className="text-xs text-gray-400">Updated {formatDate(updatedAt)}</span>}
                </div>
                <p className="text-xs text-gray-400 mb-2">
                    Always included in the prompt. Updated automatically every few messages for the selected persona; edit it to correct or add anything.
                </p>
                <textarea
                    className="w-full bg-gray-800 rounded p-2 text-white text-sm font-mono min-h-[180px]"
                    placeholder={'Nothing yet - this fills in as you chat.\n\n## About you\n- ...\n\n## Relationship\n- ...\n\n## Open threads\n- ...'}
                    value={profile}
                    onChange={e => setProfile(e.target.value)}
                />
                <div className="flex items-center gap-3 mt-2">
                    <button
                        type="button"
                        onClick={saveProfile}
                        disabled={saving || profile === savedProfile}
                        className="bg-green-600 hover:bg-green-500 disabled:opacity-50 disabled:cursor-not-allowed text-white px-3 py-1 rounded text-sm"
                    >
                        {saving ? 'Saving...' : 'Save Profile'}
                    </button>
                    {error && <span className="text-xs text-red-400">{error}</span>}
                </div>
            </div>

            <div className="bg-gray-700 p-4 rounded">
                <button
                    type="button"
                    onClick={() => setShowDiary(v => !v)}
                    className="w-full flex items-center justify-between font-bold"
                >
                    <span>Diary ({diary.length})</span>
                    <span className="text-gray-400 text-sm">{showDiary ? 'Hide' : 'Show'}</span>
                </button>
                {showDiary && (
                    <div className="mt-3 space-y-3">
                        {diary.length === 0 && (
                            <p className="text-sm text-gray-400">
                                No entries yet. One is written after each conversation once it has been quiet for a few hours.
                            </p>
                        )}
                        {diary.map(entry => (
                            <div key={entry.id} className="bg-gray-800 rounded p-3">
                                <div className="flex items-center justify-between mb-1">
                                    <span className="text-xs text-gray-400">{formatDate(entry.entryDate)}</span>
                                    <button
                                        type="button"
                                        onClick={() => deleteEntry(entry.id)}
                                        className="text-xs text-red-400 hover:text-red-300"
                                    >
                                        Delete
                                    </button>
                                </div>
                                <p className="text-sm text-gray-100 whitespace-pre-wrap">{entry.content}</p>
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}
