'use client';

import { useEffect, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Logger } from '@/lib/logger';

interface Person { id: number; name: string; avatarPath: string | null }
interface Persona extends Person { characterId?: number | null }
interface MeetingRow { id: number; name: string | null; scenario: string | null; userPresent: boolean; updatedAt: string | null; cast: Person[] }

const MAX_SCENARIO = 4000;

function Face({ person, size = 'w-10 h-10' }: { person: Person; size?: string }) {
    return (
        <div className={`${size} rounded-full overflow-hidden relative flex-shrink-0 bg-gray-700 ring-2 ring-gray-900`}>
            <Image src={person.avatarPath || '/placeholder.png'} alt={person.name} fill className="object-cover" unoptimized />
        </div>
    );
}

export default function MeetingsPage() {
    const router = useRouter();
    const [meetings, setMeetings] = useState<MeetingRow[] | null>(null);
    const [characters, setCharacters] = useState<Person[]>([]);
    const [personas, setPersonas] = useState<Persona[]>([]);
    const [picked, setPicked] = useState<number[]>([]);
    const [personaId, setPersonaId] = useState<number | ''>('');
    const [scenario, setScenario] = useState('');
    const [userPresent, setUserPresent] = useState(true);
    const [webSearch, setWebSearch] = useState(false);
    const [searchAvailable, setSearchAvailable] = useState(false);
    const [creating, setCreating] = useState(false);
    const [error, setError] = useState('');

    useEffect(() => {
        const load = async <T,>(url: string, fallback: T): Promise<T> => {
            try {
                const res = await fetch(url);
                return res.ok ? await res.json() : fallback;
            } catch (e) {
                Logger.error(`Could not load ${url}`, e);
                return fallback;
            }
        };
        void load<Person[]>('/api/characters', []).then(setCharacters);
        void Promise.all([
            load<{ meetings: MeetingRow[]; lastPersonaId: number | null; webSearchAvailable?: boolean }>('/api/meetings', { meetings: [], lastPersonaId: null }),
            load<Persona[]>('/api/personas', []),
        ]).then(([data, list]) => {
            setMeetings(data.meetings);
            setSearchAvailable(data.webSearchAvailable === true);
            setPersonas(list);
            // Whoever the user was in their latest conversation, if that persona still exists.
            const usual = list.find(p => p.id === data.lastPersonaId) || list[0];
            if (usual) setPersonaId(usual.id);
        });
    }, []);

    const toggle = (id: number) => setPicked(current =>
        current.includes(id) ? current.filter(x => x !== id) : current.length < 2 ? [...current, id] : [current[1], id]);

    // A persona that is one of the two characters cannot also be in the scene as the user.
    const usablePersonas = personas.filter(p => !p.characterId || !picked.includes(p.characterId));
    const chosenPersona = usablePersonas.find(p => p.id === personaId) || usablePersonas[0];
    const ready = picked.length === 2 && scenario.trim().length > 0 && !creating;

    const create = async () => {
        if (!ready) return;
        setCreating(true);
        setError('');
        try {
            const res = await fetch('/api/meetings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ characterIds: picked, personaId: chosenPersona?.id ?? null, scenario, userPresent, webSearch: searchAvailable && webSearch }),
            });
            if (!res.ok) throw new Error((await res.text()) || 'The meeting could not be created');
            const session = await res.json();
            router.push(`/meet/${session.id}`);
        } catch (e) {
            setError(e instanceof Error && e.message.length < 200 ? e.message : 'The meeting could not be created');
            setCreating(false);
        }
    };

    const userName = chosenPersona?.name || 'you';

    return (
        <main className="p-4 pb-20 max-w-3xl mx-auto text-white">
            <header className="mb-6 flex items-center gap-3">
                <Link href="/" className="text-gray-400 hover:text-white" aria-label="Back to characters">
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 19.5L3 12m0 0l7.5-7.5M3 12h18" />
                    </svg>
                </Link>
                <h1 className="text-2xl font-bold bg-gradient-to-r from-blue-400 to-purple-500 text-transparent bg-clip-text">Meetings</h1>
            </header>

            <section className="mb-8 rounded-xl bg-gray-800 p-4 space-y-4">
                <div>
                    <h2 className="font-semibold">New meeting</h2>
                    <p className="text-sm text-gray-400">Two characters in one scene. Each brings only their own memories of you; the other learns of them only when they are said.</p>
                </div>

                <div>
                    <div className="text-sm text-gray-300 mb-2">Who meets? Pick two.</div>
                    <div className="flex flex-wrap gap-2">
                        {characters.map(c => {
                            const on = picked.includes(c.id);
                            return (
                                <button key={c.id} type="button" onClick={() => toggle(c.id)} aria-pressed={on}
                                    className={`flex items-center gap-2 rounded-full pl-1 pr-3 py-1 text-sm border transition-colors ${on ? 'bg-blue-600 border-blue-400' : 'bg-gray-900 border-gray-700 hover:border-gray-500'}`}>
                                    <Face person={c} size="w-7 h-7" />
                                    {c.name}
                                </button>
                            );
                        })}
                        {characters.length < 2 && <span className="text-sm text-gray-500">A meeting needs two characters.</span>}
                    </div>
                </div>

                <div className="flex flex-wrap gap-4">
                    <label className="text-sm text-gray-300">
                        <span className="block mb-1">You are</span>
                        <select value={chosenPersona?.id ?? ''} onChange={e => setPersonaId(e.target.value ? Number(e.target.value) : '')}
                            className="bg-gray-900 border border-gray-700 rounded px-2 py-1.5 text-white">
                            {usablePersonas.length === 0 && <option value="">User</option>}
                            {usablePersonas.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                        </select>
                    </label>
                    <fieldset className="text-sm text-gray-300">
                        <legend className="mb-1">In this scene</legend>
                        <div className="flex rounded overflow-hidden border border-gray-700">
                            <button type="button" onClick={() => setUserPresent(true)} aria-pressed={userPresent}
                                className={`px-3 py-1.5 ${userPresent ? 'bg-blue-600 text-white' : 'bg-gray-900 text-gray-300'}`}>{userName === 'you' ? 'You are' : `${userName} is`} there</button>
                            <button type="button" onClick={() => setUserPresent(false)} aria-pressed={!userPresent}
                                className={`px-3 py-1.5 ${!userPresent ? 'bg-blue-600 text-white' : 'bg-gray-900 text-gray-300'}`}>Only the two of them</button>
                        </div>
                    </fieldset>
                </div>

                <label className="block text-sm text-gray-300">
                    <span className="block mb-1">The scene</span>
                    <textarea value={scenario} onChange={e => setScenario(e.target.value.slice(0, MAX_SCENARIO))} rows={4}
                        placeholder="Where they are, why they meet, and whether they already know of each other. Anything that should stay unsaid goes here too."
                        className="w-full bg-gray-900 border border-gray-700 rounded px-3 py-2 text-white placeholder-gray-500" />
                </label>

                {searchAvailable && (
                    <label className="flex items-center gap-2 text-sm text-gray-300">
                        <input type="checkbox" checked={webSearch} onChange={e => setWebSearch(e.target.checked)} className="w-4 h-4" />
                        Both characters may search the internet in this meeting
                    </label>
                )}

                {error && <p className="text-sm text-red-300" role="alert">{error}</p>}
                <button type="button" onClick={create} disabled={!ready}
                    className="px-4 py-2 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed font-semibold">
                    {creating ? 'Setting the scene...' : 'Start the meeting'}
                </button>
            </section>

            <section>
                <h2 className="font-semibold mb-3">Earlier meetings</h2>
                {meetings === null && <p className="text-sm text-gray-500">Loading...</p>}
                {meetings?.length === 0 && <p className="text-sm text-gray-500">None yet.</p>}
                <ul className="space-y-2">
                    {meetings?.map(m => (
                        <li key={m.id}>
                            <Link href={`/meet/${m.id}`} className="flex items-center gap-3 rounded-xl bg-gray-800 hover:bg-gray-700 p-3 transition-colors">
                                <div className="flex -space-x-3">{m.cast.map(c => <Face key={c.id} person={c} />)}</div>
                                <div className="min-w-0 flex-1">
                                    <div className="font-medium truncate">{m.name || m.cast.map(c => c.name).join(' & ')}</div>
                                    <div className="text-sm text-gray-400 truncate">{m.scenario}</div>
                                </div>
                            </Link>
                        </li>
                    ))}
                </ul>
            </section>
        </main>
    );
}
