'use client';

/**
 * What was sent to the model for one reply, with how the context window was used. Also shows a
 * plain text (the prompt of a picture), which has no figures.
 */

interface PromptMessage { role: string; content: string }
interface Breakdown { system: number; lorebook: number; memories: number; summary: number; history: number; total: number }
interface Stored { prompt?: string; messages?: PromptMessage[]; breakdown?: Breakdown; contextLimit?: number; promptTokens?: number }

const PARTS: { key: keyof Omit<Breakdown, 'total'>; label: string; colour: string }[] = [
    { key: 'system', label: 'System', colour: 'bg-red-500' },
    { key: 'lorebook', label: 'Lorebook', colour: 'bg-green-500' },
    { key: 'memories', label: 'Memories', colour: 'bg-yellow-500' },
    { key: 'summary', label: 'Summary', colour: 'bg-purple-500' },
    { key: 'history', label: 'History', colour: 'bg-blue-500' },
];

function read(prompt: string): { text: string; stats: (Stored & { breakdown: Breakdown }) | null } {
    try {
        const parsed: Stored = JSON.parse(prompt);
        if (parsed && typeof parsed === 'object') {
            const text = parsed.prompt
                || (Array.isArray(parsed.messages) ? parsed.messages.map(m => `[${m.role}]\n${m.content}`).join('\n\n') : '');
            if (parsed.breakdown) return { text, stats: { ...parsed, breakdown: parsed.breakdown } };
            if (text) return { text, stats: null };
        }
    } catch { /* not JSON: an older reply, or a picture's prompt */ }
    return { text: prompt, stats: null };
}

export default function PromptLog({ prompt, onClose }: { prompt: string; onClose: () => void }) {
    const { text, stats } = read(prompt);
    const limit = stats?.contextLimit || 0;
    const tokens = (chars: number) => Math.round(chars / 4);

    return (
        <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Prompt log">
            <div className="bg-gray-800 rounded-2xl w-full max-w-4xl p-6 h-[80vh] flex flex-col">
                <div className="flex justify-between items-center mb-4">
                    <h2 className="text-xl font-bold">Prompt Log</h2>
                    <div className="flex items-center gap-2">
                        <button type="button" onClick={() => navigator.clipboard.writeText(text)} className="text-xs bg-gray-700 hover:bg-gray-600 px-3 py-1 rounded text-white">
                            Copy
                        </button>
                        <button type="button" onClick={onClose} className="text-gray-400 hover:text-white" aria-label="Close">
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                            </svg>
                        </button>
                    </div>
                </div>

                {stats && (
                    <div className="mb-4 bg-gray-900 p-4 rounded-lg space-y-3">
                        <div className="flex justify-between text-sm text-gray-400 mb-1">
                            <span>Context Usage</span>
                            <span>{stats.promptTokens ? stats.promptTokens : `~${tokens(stats.breakdown.total)}`} / {limit} tokens ({stats.breakdown.total} chars)</span>
                        </div>
                        <div className="w-full bg-gray-700 rounded-full h-4 overflow-hidden flex">
                            {PARTS.map(part => (
                                <div key={part.key} style={{ width: `${limit ? (tokens(stats.breakdown[part.key]) / limit) * 100 : 0}%` }}
                                    className={`${part.colour} h-full`} title={`${part.label}: ${tokens(stats.breakdown[part.key])} tokens`} />
                            ))}
                        </div>
                        <div className="flex flex-wrap gap-4 text-xs">
                            {PARTS.map(part => (
                                <div key={part.key} className="flex items-center gap-1"><div className={`w-2 h-2 rounded-full ${part.colour}`} /> {part.label}: {tokens(stats.breakdown[part.key])}</div>
                            ))}
                        </div>
                    </div>
                )}
                <pre className="flex-1 overflow-auto bg-gray-900 p-4 rounded text-xs md:text-sm font-mono whitespace-pre-wrap text-gray-300">{text}</pre>
            </div>
        </div>
    );
}
