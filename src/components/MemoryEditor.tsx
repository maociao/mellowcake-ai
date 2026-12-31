'use client';

import { useEffect, useRef, useState } from 'react';
import { Logger } from '@/lib/logger';

interface GroupMemory {
    id: string;
    content: string;
    date: string | null;
    matched: boolean;
}

interface Group {
    id: string;
    date: string | null;
    memories: GroupMemory[];
    complete: boolean;
}

/** How many memories a folded group shows. */
const PREVIEW = 3;

export function MemoryEditor({ characterId }: { characterId: number }) {
    const [groups, setGroups] = useState<Group[]>([]);
    /** Groups shown in full. */
    const [open, setOpen] = useState<Set<string>>(new Set());
    /** The group whose deletion is being confirmed; it is shown in full while it is. */
    const [confirming, setConfirming] = useState<string | null>(null);
    /** Memories removed one by one since the editor was opened, newest first, so each can be put back. */
    const [removed, setRemoved] = useState<{ id: string; content: string; groupId: string }[]>([]);
    /** Counts the requests for the list, so an answer that arrives late does not replace a newer one. */
    const latest = useRef(0);
    const [working, setWorking] = useState(false);
    const [problem, setProblem] = useState('');
    const [loading, setLoading] = useState(true);
    const [isCreating, setIsCreating] = useState(false);
    const [importing, setImporting] = useState(false);
    const [newContent, setNewContent] = useState('');

    // Pagination & Search
    const [page, setPage] = useState(0);
    const [total, setTotal] = useState(0);
    const [searchQuery, setSearchQuery] = useState('');
    const [debouncedQuery, setDebouncedQuery] = useState('');
    // Counted in stretches of conversation, each shown whole, however many memories it holds.
    const limit = 8;

    // Debounce Search
    useEffect(() => {
        const handler = setTimeout(() => {
            // Together, so a new search from a later page asks once, not twice.
            setPage(0);
            setDebouncedQuery(searchQuery);
        }, 500);
        return () => clearTimeout(handler);
    }, [searchQuery]);


    useEffect(() => {
        fetchMemories();
    }, [characterId, page, debouncedQuery]);

    const fetchMemories = async () => {
        const mine = ++latest.current;
        setLoading(true);
        try {
            const queryParams = new URLSearchParams({
                characterId: characterId.toString(),
                view: 'groups',
                limit: limit.toString(),
                offset: (page * limit).toString(),
                search: debouncedQuery
            });
            const res = await fetch(`/api/memories?${queryParams}`);
            if (mine !== latest.current) return;
            if (!res.ok) {
                setProblem('Could not load the memories. The memory service did not answer.');
                return;
            }
            const data = await res.json();
            if (mine !== latest.current) return;
            const found: Group[] = Array.isArray(data.groups) ? data.groups : [];
            const count = Number(data.total) || 0;
            setGroups(found);
            setTotal(count);
            setConfirming(null);
            // The page no longer exists (its last group was deleted): go to the last one that does.
            if (!debouncedQuery && count > 0 && page * limit >= count) setPage(Math.max(0, Math.ceil(count / limit) - 1));
        } catch (e) {
            Logger.error('Fetch memories error:', e);
            if (mine === latest.current) setProblem('Could not load the memories.');
        } finally {
            if (mine === latest.current) setLoading(false);
        }
    };

    const createMemory = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!newContent) return;
        setIsCreating(true);
        try {
            const res = await fetch('/api/memories', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    characterId,
                    content: newContent
                })
            });
            if (res.ok) {
                setNewContent('');

                fetchMemories();
            }
        } catch (e) {
            Logger.error('Create memory error:', e);
        } finally {
            setIsCreating(false);
        }
    };

    /** Deletes a whole group. Only reachable from the confirmation, which lists every memory in it. */
    const deleteGroup = async (group: Group) => {
        setWorking(true);
        setProblem('');
        try {
            const res = await fetch(`/api/memories/${encodeURIComponent(group.id)}?characterId=${characterId}&mode=document`, {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                // What was on screen; the server deletes nothing if the group holds anything else by now.
                body: JSON.stringify({ ids: group.memories.map(memory => memory.id) }),
            });
            if (res.ok) {
                // Memories removed from this group one by one went with it; they cannot be put back.
                setRemoved(current => current.filter(item => item.groupId !== group.id));
                await fetchMemories();
            } else if (res.status === 409) {
                setProblem('This group changed since it was listed, so nothing was deleted. It has been loaded again: check it and delete once more.');
                await fetchMemories();
            } else {
                setProblem('Could not delete these memories.');
            }
        } catch (e) {
            Logger.error('Delete memory error:', e);
            setProblem('Could not delete these memories.');
        } finally {
            setWorking(false);
            setConfirming(null);
        }
    };

    /** Takes one memory out of use and leaves the rest of its group alone. Can be undone. */
    const removeMemory = async (memory: GroupMemory, groupId: string) => {
        setWorking(true);
        setProblem('');
        try {
            const res = await fetch(`/api/memories/${encodeURIComponent(memory.id)}?characterId=${characterId}&mode=fact`, { method: 'DELETE' });
            if (res.ok) {
                setRemoved(current => [{ id: memory.id, content: memory.content, groupId }, ...current.filter(item => item.id !== memory.id)]);
                setGroups(current => current
                    .map(group => ({ ...group, memories: group.memories.filter(m => m.id !== memory.id) }))
                    .filter(group => group.memories.length > 0));
            } else {
                setProblem('Could not remove that memory. Removing single memories needs Hindsight 1.3.');
            }
        } catch (e) {
            Logger.error('Remove memory error:', e);
            setProblem('Could not remove that memory.');
        } finally {
            setWorking(false);
        }
    };

    const undoRemove = async (id: string) => {
        setWorking(true);
        setProblem('');
        try {
            const res = await fetch(`/api/memories/${encodeURIComponent(id)}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ restore: true, characterId }),
            });
            if (res.ok) {
                setRemoved(current => current.filter(item => item.id !== id));
                await fetchMemories();
            } else {
                setProblem('Could not put that memory back.');
            }
        } catch (e) {
            Logger.error('Restore memory error:', e);
            setProblem('Could not put that memory back.');
        } finally {
            setWorking(false);
        }
    };

    const toggle = (id: string) => setOpen(current => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
    });

    const exportMemories = () => {
        window.location.href = `/api/memories/export?characterId=${characterId}`;
    };

    const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;

        if (!confirm(`Importing "${file.name}". This process may take several minutes for large backups. Continue?`)) {
            e.target.value = '';
            return;
        }

        setImporting(true);

        const reader = new FileReader();
        reader.onload = async (ev) => {
            try {
                const content = ev.target?.result as string;
                const documents = JSON.parse(content);
                if (!Array.isArray(documents)) {
                    alert('Invalid file format: Root must be an array of documents.');
                    return;
                }

                const res = await fetch('/api/memories/import', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ characterId, documents })
                });

                if (res.ok) {
                    const result = await res.json();
                    alert(`Import complete. Success: ${result.success}, Failed: ${result.failed}`);
                    fetchMemories();
                } else {
                    alert('Import failed.');
                }
            } catch (e) {
                alert('Failed to read or parse file.');
            } finally {
                setImporting(false);
            }
        };
        reader.readAsText(file);
        e.target.value = ''; // Reset
    };

    const clearBank = async () => {
        if (!confirm('DANGER: This will delete ALL memories for this character. This action is IRREVERSIBLE. Are you sure?')) return;
        try {
            const res = await fetch(`/api/memories/bank?characterId=${characterId}`, { method: 'DELETE' });
            if (res.ok) {
                alert('Memory bank cleared.');
                fetchMemories();
            } else {
                alert('Failed to clear bank.');
            }
        } catch (e) {
            Logger.error('Clear bank error:', e);
        }
    };

    return (
        <div className="space-y-4">
            {/* Data Management Actions */}
            <div className="flex flex-wrap gap-2 justify-end mb-4 border-b border-gray-700 pb-4">
                <button
                    onClick={exportMemories}
                    className="bg-blue-600 hover:bg-blue-500 text-white px-3 py-1 rounded text-sm flex items-center gap-2"
                    title="Download all memories as JSON"
                >
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
                    </svg>
                    Export
                </button>

                <label className={`bg-purple-600 hover:bg-purple-500 text-white px-3 py-1 rounded text-sm flex items-center gap-2 cursor-pointer transition-colors ${importing ? 'opacity-70 cursor-not-allowed pointer-events-none' : ''}`}>
                    {importing ? (
                        <svg className="animate-spin h-4 w-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                        </svg>
                    ) : (
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5" />
                        </svg>
                    )}
                    {importing ? 'Importing...' : 'Import'}
                    <input type="file" accept=".json" onChange={handleImport} className="hidden" disabled={importing} />
                </label>

                <button
                    onClick={clearBank}
                    className="bg-red-600 hover:bg-red-500 text-white px-3 py-1 rounded text-sm flex items-center gap-2"
                    title="Delete entire memory bank"
                >
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0" />
                    </svg>
                    Clear Bank
                </button>
            </div>

            <div className="bg-gray-700 p-4 rounded">
                <h4 className="font-bold mb-2">Add New Memory</h4>
                <form onSubmit={createMemory} className="space-y-2">
                    <input
                        placeholder="Memory Content (e.g. User likes apples)"
                        className="w-full bg-gray-800 rounded p-2 text-white"
                        value={newContent}
                        onChange={e => setNewContent(e.target.value)}
                    />

                    <button
                        type="submit"
                        disabled={isCreating}
                        className={`bg-green-600 hover:bg-green-500 text-white px-3 py-1 rounded text-sm flex items-center gap-2 ${isCreating ? 'opacity-50 cursor-not-allowed' : ''}`}
                    >
                        {isCreating ? (
                            <>
                                <svg className="animate-spin h-4 w-4 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                                </svg>
                                Adding...
                            </>
                        ) : 'Add Memory'}
                    </button>
                </form>
            </div>

            {/* Search Bar */}
            <div className="bg-gray-700 p-2 rounded flex gap-2">
                <input
                    placeholder="Search memories (shows the whole group each hit belongs to)..."
                    className="w-full bg-gray-800 rounded p-2 text-white text-sm"
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                />
                {searchQuery && (
                    <button
                        onClick={() => setSearchQuery('')}
                        className="bg-gray-600 hover:bg-gray-500 text-white px-3 rounded text-sm"
                    >
                        Clear
                    </button>
                )}
            </div>

            {problem && <p role="alert" className="text-sm text-red-300 bg-red-900/30 border border-red-700/40 rounded px-3 py-2">{problem}</p>}
            {removed.length > 0 && (
                <div role="status" className="text-sm text-gray-200 bg-gray-700 rounded px-3 py-2 space-y-1">
                    <div className="flex items-center gap-3 text-xs text-gray-400">
                        <span className="flex-1">Removed just now ({removed.length}). These can be put back until you leave this page.</span>
                        <button onClick={() => setRemoved([])} className="hover:text-white" aria-label="Dismiss the list of removed memories">✕</button>
                    </div>
                    {removed.map(item => (
                        <div key={item.id} className="flex items-start gap-3">
                            <span className="flex-1 min-w-0 text-gray-300">{item.content.length > 90 ? `${item.content.slice(0, 90)}…` : item.content}</span>
                            <button onClick={() => undoRemove(item.id)} disabled={working} className="text-blue-300 hover:text-blue-200 underline disabled:opacity-50">Undo</button>
                        </div>
                    ))}
                </div>
            )}

            <p className="text-xs text-gray-400">
                Memories are kept in groups: everything remembered from one stretch of conversation. A group can only be deleted whole; a single memory can be removed with the ✕ beside it.
            </p>

            <div className="space-y-2 max-h-[28rem] overflow-y-auto">
                {loading ? <p className="text-gray-400">Loading...</p> : groups.map(group => {
                    const count = group.memories.length;
                    const asking = confirming === group.id;
                    const full = asking || open.has(group.id) || count <= PREVIEW;
                    // Folded, a group shows what the search found, or else its first few memories.
                    const hits = group.memories.filter(m => m.matched);
                    const shown = full ? group.memories : (hits.length > 0 ? hits : group.memories).slice(0, PREVIEW);
                    return (
                        <div key={group.id} className={`bg-gray-700 p-3 rounded border ${asking ? 'border-red-500' : 'border-transparent'}`}>
                            <div className="flex items-center gap-2 text-xs text-gray-400 mb-2">
                                <span className="bg-blue-900 text-blue-200 px-1.5 py-0.5 rounded">{count} {count === 1 ? 'memory' : 'memories'}</span>
                                {group.date && <span>{new Date(group.date).toLocaleString()}</span>}
                                <span className="flex-1" />
                                {group.complete && !asking && (
                                    <button
                                        onClick={() => setConfirming(group.id)}
                                        disabled={working}
                                        className="text-red-400 hover:text-red-300 disabled:opacity-50"
                                        title={`Delete all ${count} memories of this group`}
                                    >
                                        Delete all {count}
                                    </button>
                                )}
                            </div>

                            {asking && (
                                <div role="alertdialog" aria-label="Confirm deletion" className="mb-2 rounded bg-red-900/40 border border-red-700/60 px-3 py-2 text-sm text-red-100">
                                    <p className="mb-2">This deletes all {count} {count === 1 ? 'memory' : 'memories'} listed below, for good.</p>
                                    <div className="flex gap-2">
                                        <button onClick={() => deleteGroup(group)} disabled={working} className="bg-red-600 hover:bg-red-500 text-white px-3 py-1 rounded disabled:opacity-50">
                                            {working ? 'Deleting…' : `Delete ${count} ${count === 1 ? 'memory' : 'memories'}`}
                                        </button>
                                        <button onClick={() => setConfirming(null)} disabled={working} className="bg-gray-600 hover:bg-gray-500 text-white px-3 py-1 rounded">Cancel</button>
                                    </div>
                                </div>
                            )}

                            <ul className="space-y-1">
                                {shown.map(memory => (
                                    <li key={memory.id} className={`flex items-start gap-2 text-sm rounded px-2 py-1 ${memory.matched ? 'bg-yellow-900/30 text-yellow-50' : 'text-gray-100'}`}>
                                        <span className="flex-1 min-w-0 whitespace-pre-wrap break-words">{memory.content}</span>
                                        {!asking && (
                                            <button
                                                onClick={() => removeMemory(memory, group.id)}
                                                disabled={working}
                                                className="text-gray-400 hover:text-red-300 px-1 disabled:opacity-50"
                                                title="Remove only this memory"
                                                aria-label="Remove only this memory"
                                            >
                                                ✕
                                            </button>
                                        )}
                                    </li>
                                ))}
                            </ul>

                            {!asking && count > PREVIEW && (
                                <button onClick={() => toggle(group.id)} className="mt-2 text-xs text-blue-400 hover:text-blue-300 underline">
                                    {full ? 'Show fewer' : `Show all ${count} (${count - shown.length} more)`}
                                </button>
                            )}
                            {!group.complete && <p className="mt-2 text-xs text-gray-400">Not every memory of this group could be read, so it cannot be deleted here.</p>}
                        </div>
                    );
                })}
                {!loading && groups.length === 0 && <p className="text-gray-500 text-center">No memories found.</p>}
            </div>

            {/* Pagination Controls */}
            {!loading && total > 0 && !debouncedQuery && (
                <div className="flex justify-between items-center text-sm pt-2 border-t border-gray-600">
                    <div>
                        Page {page + 1} of {Math.max(1, Math.ceil(total / limit))}
                    </div>
                    <div className="flex gap-2">
                        <button
                            disabled={page === 0}
                            onClick={() => setPage(p => Math.max(0, p - 1))}
                            className={`px-3 py-1 rounded bg-gray-600 text-white ${page === 0 ? 'opacity-50 cursor-not-allowed' : 'hover:bg-gray-500'}`}
                        >
                            Prev
                        </button>
                        <button
                            disabled={(page + 1) * limit >= total}
                            onClick={() => setPage(p => p + 1)}
                            className={`px-3 py-1 rounded bg-gray-600 text-white ${(page + 1) * limit >= total ? 'opacity-50 cursor-not-allowed' : 'hover:bg-gray-500'}`}
                        >
                            Next
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}
