'use client';

import { useCallback, useEffect, useState } from 'react';
import { NotificationSetup } from './NotificationSetup';

// 'loose' and 'silence' are check-ins: no set time, and the character may let one pass.
type Kind = 'fixed' | 'once' | 'loose' | 'silence';
const KIND_LABELS: Record<Kind, string> = { fixed: 'Repeats', once: 'Once', loose: 'During the day', silence: 'When I go quiet' };
const isCheckIn = (kind: Kind) => kind === 'loose' || kind === 'silence';

interface Reminder {
    id: number;
    personaId: number;
    kind: Kind;
    text: string;
    days: number[];
    time: string | null;
    at: string | null;
    perDay: number | null;
    from: string | null;
    to: string | null;
    hours: number | null;
    /** Minutes before its time that it is sent. */
    lead: number;
    waiting: boolean;
    enabled: boolean;
    createdBy: string;
    nextDueAt: string | null;
    when: string;
    recent: { id: number; sentAt: string; doneAt: string | null; passed: string | null }[];
}

interface QuietHours { enabled: boolean; start: string; end: string }

const LEADS = [0, 5, 10, 15, 30, 45, 60, 120];
const leadLabel = (minutes: number) => minutes === 0 ? 'At the time itself' : minutes % 60 === 0 ? `${minutes / 60} hour${minutes === 60 ? '' : 's'} before` : `${minutes} minutes before`;

/** A choice of how long before; a value that is not among the usual ones (set in a chat) is offered too. */
function LeadSelect({ id, value, onChange, className, disabled }: { id: string; value: number; onChange: (minutes: number) => void; className: string; disabled?: boolean }) {
    const options = LEADS.includes(value) ? LEADS : [...LEADS, value].sort((a, b) => a - b);
    return (
        <select id={id} value={value} disabled={disabled} onChange={e => onChange(Number(e.target.value))} className={className}>
            {options.map(minutes => <option key={minutes} value={minutes}>{leadLabel(minutes)}</option>)}
        </select>
    );
}

interface Draft {
    id: number | null;
    text: string;
    kind: Kind;
    days: number[];
    time: string;
    at: string;
    perDay: number;
    from: string;
    to: string;
    hours: number;
    /** Minutes before the time to send it; null follows the usual (the default for a one-off, none for a repeating one). */
    lead: number | null;
    personaId: number;
}

interface Props {
    characterId: number;
    characterName: string;
    personaId: number | null;
    personas: { id: number; name: string }[];
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAYS = [1, 2, 3, 4, 5];
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

/** A date for a "datetime-local" field: local time, to the minute. */
function localInput(date: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function shortWhen(iso: string): string {
    return new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/**
 * A character's ledger: whether it may write unprompted, what it reminds the user of and
 * when, and the hours in which nothing is sent. Reminders belong to one persona each.
 */
export function ReminderLedger({ characterId, characterName, personaId, personas }: Props) {
    const name = characterName.trim();
    const [reachOut, setReachOut] = useState(false);
    const [reminders, setReminders] = useState<Reminder[]>([]);
    const [quiet, setQuiet] = useState<QuietHours | null>(null);
    const [defaultLead, setDefaultLead] = useState(15);
    const [draft, setDraft] = useState<Draft | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [loaded, setLoaded] = useState(false);

    const load = useCallback(async () => {
        try {
            const res = await fetch(`/api/reminders?characterId=${characterId}`);
            if (!res.ok) throw new Error();
            const data = await res.json();
            setReachOut(data.reachOut);
            setReminders(data.reminders);
            setQuiet(data.quietHours);
            if (typeof data.defaultLead === 'number') setDefaultLead(data.defaultLead);
            setLoaded(true);
        } catch {
            setError('Could not load the reminders.');
        }
    }, [characterId]);

    useEffect(() => { void load(); }, [load]);

    /** Sends a change and takes the fresh list from the answer. */
    const send = async (url: string, method: string, body?: unknown): Promise<boolean> => {
        setBusy(true);
        setError('');
        try {
            const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
            if (!res.ok) {
                const text = await res.text();
                setError(text && text.length < 160 ? text : 'That could not be saved.');
                return false;
            }
            const data = await res.json();
            if (Array.isArray(data.reminders)) setReminders(data.reminders);
            if (typeof data.reachOut === 'boolean') setReachOut(data.reachOut);
            return true;
        } catch {
            setError('That could not be saved.');
            return false;
        } finally {
            setBusy(false);
        }
    };

    const newDraft = (): Draft => ({
        id: null, text: '', kind: 'fixed', days: WEEKDAYS, time: '07:30',
        at: localInput(new Date(Date.now() + 60 * 60 * 1000)), perDay: 1, from: '09:00', to: '21:00', hours: 8, lead: null, personaId: personaId || 0,
    });

    const edit = (r: Reminder): Draft => ({
        id: r.id, text: r.text, kind: r.kind, days: r.days.length ? r.days : WEEKDAYS, time: r.time || '07:30',
        at: localInput(r.at ? new Date(r.at) : new Date(Date.now() + 60 * 60 * 1000)),
        perDay: r.perDay || 1, from: r.from || '09:00', to: r.to || '21:00', hours: r.hours || 8, lead: r.lead, personaId: r.personaId,
    });

    const leadOf = (d: Draft) => d.lead ?? (d.kind === 'once' ? defaultLead : 0);

    const saveDraft = async () => {
        if (!draft) return;
        const body = {
            characterId, personaId: draft.personaId, text: draft.text, kind: draft.kind,
            ...(draft.kind === 'fixed' ? { days: draft.days, time: draft.time, lead: leadOf(draft) }
                : draft.kind === 'once' ? { at: draft.at ? new Date(draft.at).toISOString() : '', lead: leadOf(draft) }
                    : draft.kind === 'loose' ? { perDay: draft.perDay, from: draft.from, to: draft.to }
                        : { hours: draft.hours }),
        };
        const ok = draft.id === null
            ? await send('/api/reminders', 'POST', body)
            : await send(`/api/reminders/${draft.id}`, 'PUT', body);
        if (ok) setDraft(null);
    };

    const saveDefaultLead = async (minutes: number) => {
        setDefaultLead(minutes);
        await send('/api/reminders/lead', 'PUT', { minutes });
    };

    const saveQuiet = async (next: QuietHours) => {
        setQuiet(next);
        await send('/api/reminders/quiet-hours', 'PUT', next);
    };

    const personaName = (id: number) => personas.find(p => p.id === id)?.name || (id ? 'a deleted persona' : 'no persona');
    const field = 'bg-gray-700 rounded p-2 text-white text-sm';
    const sameDays = (a: number[], b: number[]) => a.length === b.length && a.every(d => b.includes(d));

    // A one-off that has gone out (or was given up) has nothing left to do.
    const isPast = (r: Reminder) => r.kind === 'once' && !r.nextDueAt && (r.enabled || r.recent.length > 0);
    const current = reminders.filter(r => !isPast(r));
    const past = reminders.filter(isPast);

    const deletePast = async () => {
        if (!window.confirm(`Delete ${past.length === 1 ? 'the past reminder' : `all ${past.length} past reminders`} and their history?`)) return;
        for (const r of past) {
            if (!await send(`/api/reminders/${r.id}`, 'DELETE')) break;
        }
    };

    const item = (r: Reminder) => (
                        <li key={r.id} className={`bg-gray-700/60 rounded p-3 ${r.enabled ? '' : 'opacity-60'}`}>
                            <div className="flex items-start justify-between gap-3">
                                <div className="min-w-0">
                                    <div className="text-sm text-white break-words">{r.text}</div>
                                    <div className="text-xs text-gray-400 mt-0.5">
                                        {r.when} · for {personaName(r.personaId)}
                                        {r.createdBy === 'chat' && ' · set in a chat'}
                                    </div>
                                    <div className="text-xs text-gray-400 mt-0.5">
                                        {!r.enabled ? 'Paused'
                                            : r.waiting ? `Waiting until you write to ${name}: the last check-ins went unanswered`
                                                : !r.nextDueAt ? 'Finished'
                                                    // The moment of a check-in is not announced; that is the point of it.
                                                    : isCheckIn(r.kind) ? `Next: ${new Date(r.nextDueAt).toDateString() === new Date().toDateString() ? 'later today' : new Date(r.nextDueAt).toLocaleDateString('en-US', { weekday: 'long' })}`
                                                        : `Next: ${shortWhen(r.nextDueAt)}`}
                                    </div>
                                </div>
                                <div className="flex shrink-0 gap-1 text-xs">
                                    <button type="button" disabled={busy} onClick={() => send(`/api/reminders/${r.id}`, 'PUT', { enabled: !r.enabled })} className="px-2 py-1 rounded bg-gray-600 hover:bg-gray-500 text-white">{r.enabled ? 'Pause' : 'Resume'}</button>
                                    <button type="button" disabled={busy} onClick={() => setDraft(edit(r))} className="px-2 py-1 rounded bg-gray-600 hover:bg-gray-500 text-white">Edit</button>
                                    <button type="button" disabled={busy} onClick={() => { if (window.confirm(`Delete the reminder "${r.text}" and its history?`)) void send(`/api/reminders/${r.id}`, 'DELETE'); }} className="px-2 py-1 rounded bg-gray-600 hover:bg-red-600 text-white">Delete</button>
                                </div>
                            </div>
                            {r.recent[0]?.passed && (
                                <div className="mt-2 text-xs text-gray-400">{name} let the last one pass ({shortWhen(r.recent[0].sentAt)}): {r.recent[0].passed}</div>
                            )}
                            {r.recent.length > 0 && (
                                <div className="mt-2 flex items-center gap-1.5 text-xs text-gray-400">
                                    <span>Recent:</span>
                                    {[...r.recent].reverse().map(run => (
                                        <span
                                            key={run.id}
                                            title={`${shortWhen(run.sentAt)}: ${run.passed ? `let pass (${run.passed})` : isCheckIn(r.kind) ? 'sent' : run.doneAt ? 'done' : 'not marked done'}`}
                                            className={`inline-block h-3 w-3 rounded-full ${run.passed ? 'border border-dashed border-gray-500' : isCheckIn(r.kind) ? 'bg-blue-400' : run.doneAt ? 'bg-green-500' : 'border border-gray-400'}`}
                                        />
                                    ))}
                                    {isCheckIn(r.kind)
                                        ? <span>{r.recent.filter(run => !run.passed).length} sent{r.recent.some(run => run.passed) ? `, ${r.recent.filter(run => run.passed).length} let pass` : ''}</span>
                                        : <span>{r.recent.filter(run => run.doneAt).length} of {r.recent.length} done</span>}
                                </div>
                            )}
                        </li>
    );

    if (!loaded) return <p className="text-sm text-gray-400">{error || 'Loading...'}</p>;

    return (
        <div className="space-y-5">
            {/* The switch: nothing is ever sent for a character that has it off. */}
            <div className="bg-gray-700/60 rounded p-3 flex items-center justify-between gap-3">
                <div className="min-w-0">
                    <div className="text-sm font-medium text-gray-200">{name} can message me</div>
                    <div className="text-xs text-gray-400">
                        {reachOut ? `${name} writes to you when a reminder below is due, or to check in.` : `Off: ${name} never writes first, and the reminders below wait.`}
                    </div>
                </div>
                <button
                    type="button"
                    role="switch"
                    aria-checked={reachOut}
                    aria-label={`${name} can message me`}
                    disabled={busy}
                    onClick={() => send('/api/reminders/reach-out', 'PUT', { characterId, on: !reachOut })}
                    className={`w-11 h-6 shrink-0 rounded-full relative transition-colors ${reachOut ? 'bg-green-500' : 'bg-gray-500'}`}
                >
                    <span className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white transition-transform ${reachOut ? 'translate-x-5' : ''}`} />
                </button>
            </div>

            <NotificationSetup />

            {error && <p className="text-sm text-red-400" role="alert">{error}</p>}

            {/* How far ahead one-off reminders arrive: one setting for every character. */}
            <div className="bg-gray-700/60 rounded p-3">
                <label htmlFor="default-lead" className="block text-sm font-medium text-gray-200">One-off reminders are sent</label>
                <div className="mt-2">
                    <LeadSelect id="default-lead" value={defaultLead} disabled={busy} onChange={saveDefaultLead} className={field} />
                </div>
                <p className="text-xs text-gray-400 mt-2">Applies to every character, for reminders added from now on; each reminder can have its own. Repeating reminders come at the time itself unless you choose otherwise.</p>
            </div>

            {/* Quiet hours are one setting for every character. */}
            {quiet && (
                <div className="bg-gray-700/60 rounded p-3">
                    <label className="flex items-center gap-2 text-sm font-medium text-gray-200">
                        <input type="checkbox" checked={quiet.enabled} onChange={e => saveQuiet({ ...quiet, enabled: e.target.checked })} className="h-4 w-4" />
                        Quiet hours
                    </label>
                    <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-gray-300">
                        <label htmlFor="quiet-start">From</label>
                        <input id="quiet-start" type="time" disabled={!quiet.enabled} value={quiet.start} onChange={e => e.target.value && saveQuiet({ ...quiet, start: e.target.value })} className={`${field} disabled:opacity-50`} />
                        <label htmlFor="quiet-end">to</label>
                        <input id="quiet-end" type="time" disabled={!quiet.enabled} value={quiet.end} onChange={e => e.target.value && saveQuiet({ ...quiet, end: e.target.value })} className={`${field} disabled:opacity-50`} />
                    </div>
                    <p className="text-xs text-gray-400 mt-2">Applies to every character. A reminder that falls in these hours is sent once they end.</p>
                </div>
            )}

            {/* The ledger */}
            <div>
                <div className="flex items-center justify-between mb-2">
                    <h3 className="text-sm font-semibold text-gray-300">Reminders and check-ins</h3>
                    {!draft && <button type="button" onClick={() => setDraft(newDraft())} className="px-3 py-1.5 rounded text-sm bg-blue-600 hover:bg-blue-500 text-white">Add</button>}
                </div>

                {current.length === 0 && !draft && (
                    <p className="text-sm text-gray-400">{past.length > 0 ? 'Nothing coming up.' : 'Nothing yet.'} Add something for {name} to remind you of, such as squats every weekday morning.</p>
                )}

                <ul className="space-y-2">
                    {current.map(item)}
                </ul>

                {/* One-offs that have gone out are kept for their history, folded away so the list stays short. */}
                {past.length > 0 && (
                    <details className="mt-3">
                        <summary className="cursor-pointer text-sm text-gray-400 hover:text-gray-200">Past one-off reminders ({past.length})</summary>
                        <div className="mt-2 flex justify-end">
                            <button type="button" disabled={busy} onClick={deletePast} className="px-2 py-1 rounded text-xs bg-gray-600 hover:bg-red-600 text-white">Delete all {past.length}</button>
                        </div>
                        <ul className="mt-2 space-y-2">
                            {past.map(item)}
                        </ul>
                    </details>
                )}

                {draft && (
                    <form onSubmit={e => { e.preventDefault(); void saveDraft(); }} className="mt-3 bg-gray-700/40 border border-gray-600 rounded p-3 space-y-3">
                        <div>
                            <label htmlFor="reminder-text" className="block text-xs font-medium text-gray-400 mb-1">{isCheckIn(draft.kind) ? `What should ${name} check in about?` : `What should ${name} remind you of?`}</label>
                            <input id="reminder-text" autoFocus maxLength={300} value={draft.text} onChange={e => setDraft({ ...draft, text: e.target.value })} placeholder={isCheckIn(draft.kind) ? 'See how my day is going' : 'Do your squats'} className={`${field} w-full`} />
                        </div>

                        <div className="flex flex-wrap gap-2 text-sm">
                            {(['fixed', 'once', 'loose', 'silence'] as const).map(kind => (
                                <button key={kind} type="button" aria-pressed={draft.kind === kind} onClick={() => setDraft({ ...draft, kind })} className={`px-3 py-1.5 rounded ${draft.kind === kind ? 'bg-blue-600 text-white' : 'bg-gray-700 text-gray-300'}`}>
                                    {KIND_LABELS[kind]}
                                </button>
                            ))}
                        </div>

                        {draft.kind === 'fixed' ? (
                            <>
                                <div>
                                    <div className="flex flex-wrap gap-1.5">
                                        {DAYS.map((label, day) => {
                                            const on = draft.days.includes(day);
                                            return (
                                                <button key={day} type="button" aria-pressed={on} onClick={() => setDraft({ ...draft, days: on ? draft.days.filter(d => d !== day) : [...draft.days, day].sort() })} className={`w-11 py-1.5 rounded text-xs ${on ? 'bg-blue-600 text-white' : 'bg-gray-700 text-gray-300'}`}>
                                                    {label}
                                                </button>
                                            );
                                        })}
                                    </div>
                                    <div className="mt-1.5 flex gap-3 text-xs">
                                        <button type="button" onClick={() => setDraft({ ...draft, days: WEEKDAYS })} className={`underline ${sameDays(draft.days, WEEKDAYS) ? 'text-white' : 'text-gray-400'}`}>Weekdays</button>
                                        <button type="button" onClick={() => setDraft({ ...draft, days: EVERY_DAY })} className={`underline ${sameDays(draft.days, EVERY_DAY) ? 'text-white' : 'text-gray-400'}`}>Every day</button>
                                    </div>
                                </div>
                                <div>
                                    <label htmlFor="reminder-time" className="block text-xs font-medium text-gray-400 mb-1">At</label>
                                    <input id="reminder-time" type="time" required value={draft.time} onChange={e => setDraft({ ...draft, time: e.target.value })} className={field} />
                                </div>
                                <div>
                                    <label htmlFor="reminder-lead" className="block text-xs font-medium text-gray-400 mb-1">Send it</label>
                                    <LeadSelect id="reminder-lead" value={leadOf(draft)} onChange={lead => setDraft({ ...draft, lead })} className={field} />
                                </div>
                            </>
                        ) : draft.kind === 'loose' ? (
                            <div className="space-y-2">
                                <div className="flex flex-wrap items-end gap-3">
                                    <div>
                                        <label htmlFor="reminder-per-day" className="block text-xs font-medium text-gray-400 mb-1">How often</label>
                                        <select id="reminder-per-day" value={draft.perDay} onChange={e => setDraft({ ...draft, perDay: Number(e.target.value) })} className={field}>
                                            <option value={1}>About once a day</option>
                                            <option value={2}>About twice a day</option>
                                            <option value={3}>About three times a day</option>
                                            <option value={4}>About four times a day</option>
                                        </select>
                                    </div>
                                    <div>
                                        <label htmlFor="reminder-from" className="block text-xs font-medium text-gray-400 mb-1">Between</label>
                                        <input id="reminder-from" type="time" required value={draft.from} onChange={e => setDraft({ ...draft, from: e.target.value })} className={field} />
                                    </div>
                                    <div>
                                        <label htmlFor="reminder-to" className="block text-xs font-medium text-gray-400 mb-1">and</label>
                                        <input id="reminder-to" type="time" required value={draft.to} onChange={e => setDraft({ ...draft, to: e.target.value })} className={field} />
                                    </div>
                                </div>
                                <p className="text-xs text-gray-500">The app picks a different moment each time, and {name} may let one pass when it is a bad time. Each check-in you leave unanswered doubles the wait; after three, {name} waits until you write.</p>
                            </div>
                        ) : draft.kind === 'silence' ? (
                            <div className="space-y-2">
                                <div>
                                    <label htmlFor="reminder-hours" className="block text-xs font-medium text-gray-400 mb-1">After how many hours without a message from you</label>
                                    <input id="reminder-hours" type="number" required min={1} max={336} step={0.5} value={draft.hours} onChange={e => setDraft({ ...draft, hours: Number(e.target.value) })} className={`${field} w-24`} />
                                </div>
                                <p className="text-xs text-gray-500">Counted from your last message to {name}. Quiet hours still apply, and {name} may let one pass when it is a bad time. Each check-in you leave unanswered doubles the wait; after three, {name} waits until you write.</p>
                            </div>
                        ) : (
                            <>
                                <div>
                                    <label htmlFor="reminder-at" className="block text-xs font-medium text-gray-400 mb-1">When</label>
                                    <input id="reminder-at" type="datetime-local" required value={draft.at} onChange={e => setDraft({ ...draft, at: e.target.value })} className={field} />
                                </div>
                                <div>
                                    <label htmlFor="reminder-lead" className="block text-xs font-medium text-gray-400 mb-1">Send it</label>
                                    <LeadSelect id="reminder-lead" value={leadOf(draft)} onChange={lead => setDraft({ ...draft, lead })} className={field} />
                                </div>
                            </>
                        )}

                        <div>
                            <label htmlFor="reminder-persona" className="block text-xs font-medium text-gray-400 mb-1">For</label>
                            <select id="reminder-persona" value={draft.personaId} onChange={e => setDraft({ ...draft, personaId: Number(e.target.value) })} className={field}>
                                <option value={0}>No persona</option>
                                {personas.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                            </select>
                            <p className="text-xs text-gray-500 mt-1">{name} writes in the most recent chat with this persona.</p>
                        </div>

                        <div className="flex justify-end gap-2">
                            <button type="button" onClick={() => { setDraft(null); setError(''); }} className="px-3 py-1.5 rounded text-sm bg-gray-600 hover:bg-gray-500 text-white">Cancel</button>
                            <button type="submit" disabled={busy || !draft.text.trim() || (draft.kind === 'fixed' && draft.days.length === 0)} className="px-3 py-1.5 rounded text-sm bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50">
                                {draft.id === null ? 'Add' : 'Save'}
                            </button>
                        </div>
                    </form>
                )}
            </div>
        </div>
    );
}
