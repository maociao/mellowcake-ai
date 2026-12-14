'use client';

import { useEffect, useMemo, useState } from 'react';
import { Logger } from '@/lib/logger';

export function MemoryEditor({ characterId }: { characterId: number }) {
    const [memories, setMemories] = useState<any[]>([]);
    const [viewingGroup, setViewingGroup] = useState<any | null>(null);
    const [loading, setLoading] = useState(true);
    const [isCreating, setIsCreating] = useState(false);
    const [importing, setImporting] = useState(false);
    const [newContent, setNewContent] = useState('');

    // Pagination & Search
    const [page, setPage] = useState(0);
    const [total, setTotal] = useState(0);
    const [searchQuery, setSearchQuery] = useState('');
    const [debouncedQuery, setDebouncedQuery] = useState('');
    const limit = 10;

    // Debounce Search
    useEffect(() => {
        const handler = setTimeout(() => {
            setDebouncedQuery(searchQuery);
        }, 500);
        return () => clearTimeout(handler);
    }, [searchQuery]);

    // Reset page on search change
    useEffect(() => {
        setPage(0);
    }, [debouncedQuery]);

    useEffect(() => {
        fetchMemories();
    }, [characterId, page, debouncedQuery]);

    const fetchMemories = async () => {
        setLoading(true);
        try {
            const queryParams = new URLSearchParams({
                characterId: characterId.toString(),
                limit: limit.toString(),
                offset: (page * limit).toString(),
                search: debouncedQuery
            });
            const res = await fetch(`/api/memories?${queryParams}`);
            if (res.ok) {
                const data = await res.json();
                // Handle both new format { memories, total } and legacy array just in case
                if (Array.isArray(data)) {
                    setMemories(data);
                    setTotal(data.length);
                } else {
                    setMemories(data.memories || []);
                    setTotal(data.total || 0);
                }
            }
        } catch (e) {
            Logger.error('Fetch memories error:', e);
        } finally {
            setLoading(false);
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

    const deleteMemory = async (id: string | number) => {
        if (!confirm('Delete this grouped memory document?')) return;
        try {
            const res = await fetch(`/api/memories/${id}?characterId=${characterId}&mode=document`, { method: 'DELETE' });
            if (res.ok) fetchMemories();
        } catch (e) {
            Logger.error('Delete memory error:', e);
        }
    };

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

    // Grouping Logic: Group by documentId. If missing, treat as single item.
    const groupedMemories = useMemo(() => {
        const groups: { [key: string]: any[] } = {};
        memories.forEach(mem => {
            const key = mem.documentId || mem.id;
            if (!groups[key]) groups[key] = [];
            groups[key].push(mem);
        });
        return Object.values(groups).map(items => ({
            id: items[0].documentId || items[0].id,
            items,
            isDocument: !!items[0].documentId,
            primaryContent: items[0].content, // Show first item's content
            timestamp: items[0].createdAt
        }));
    }, [memories]);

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
                    placeholder="Search / Filter memories..."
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

            <div className="space-y-2 max-h-60 overflow-y-auto">
                {loading ? <p className="text-gray-400">Loading...</p> : groupedMemories.map((group: any) => (
                    <div key={group.id} className="bg-gray-700 p-3 rounded flex justify-between items-start group">
                        <div className="flex-1">
                            <div className="text-sm text-white mb-1">
                                {group.items.length > 1 && (
                                    <span className="bg-blue-900 text-blue-200 text-xs px-1.5 py-0.5 rounded mr-2">
                                        {group.items.length} chunks
                                    </span>
                                )}
                                {group.primaryContent}
                            </div>

                            <div className="text-[10px] text-gray-500 flex gap-2 items-center">
                                <span>{new Date(group.timestamp).toLocaleString()}</span>
                                {group.items.length > 1 && (
                                    <button
                                        onClick={() => setViewingGroup(group)}
                                        className="text-blue-400 hover:text-blue-300 hover:underline italic bg-transparent border-0 p-0 cursor-pointer"
                                    >
                                        + {group.items.length - 1} related memories
                                    </button>
                                )}
                            </div>
                        </div>

                        {/* ONLY show delete button if it's a document (has chunk_id/documentId) */}
                        {group.isDocument && (
                            <button
                                onClick={() => deleteMemory(group.id)}
                                className="text-red-400 hover:text-red-300 md:opacity-0 md:group-hover:opacity-100 transition-opacity p-2 ml-2"
                                title="Delete entire conversation/document"
                            >
                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0" />
                                </svg>
                            </button>
                        )}
                    </div>
                ))}
                {!loading && groupedMemories.length === 0 && <p className="text-gray-500 text-center">No memories found.</p>}
            </div>

            {/* Pagination Controls */}
            {!loading && total > 0 && (
                <div className="flex justify-between items-center text-sm pt-2 border-t border-gray-600">
                    <div>
                        Showing {page * limit + 1}-{Math.min((page + 1) * limit, total)} of {total}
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
            {/* View Group Modal */}
            {viewingGroup && (
                <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
                    <div className="bg-gray-800 rounded-lg p-6 max-w-2xl w-full shadow-xl border border-gray-700 max-h-[80vh] flex flex-col">
                        <div className="flex justify-between items-center mb-4">
                            <h3 className="text-lg font-bold text-white">
                                Related Memories ({viewingGroup.items.length})
                            </h3>
                            <button
                                onClick={() => setViewingGroup(null)}
                                className="text-gray-400 hover:text-white"
                            >
                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                                </svg>
                            </button>
                        </div>

                        <div className="flex-1 overflow-y-auto space-y-2 pr-2">
                            {viewingGroup.items.map((mem: any) => (
                                <div key={mem.id} className="bg-gray-700/50 p-3 rounded border border-gray-600">
                                    <p className="text-sm text-gray-200 whitespace-pre-wrap">{mem.content}</p>
                                    <p className="text-[10px] text-gray-500 mt-1">{new Date(mem.createdAt).toLocaleString()}</p>
                                </div>
                            ))}
                        </div>

                        <div className="mt-4 flex justify-end">
                            <button
                                onClick={() => setViewingGroup(null)}
                                className="bg-gray-600 hover:bg-gray-500 text-white px-4 py-2 rounded text-sm"
                            >
                                Close
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
