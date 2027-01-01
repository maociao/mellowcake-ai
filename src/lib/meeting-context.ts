import { characters, personas, chatMessages, chatSessions } from '@/lib/db/schema';
import type { ChatMessage } from '@/services/llm-service';
import {
    cleanMessageContent, describe, estimateTokens, formatTimeAgo, parseDbDate,
    DEFAULT_CHARS_PER_TOKEN, IMAGE_GEN_INSTRUCTION, LONG_STYLE_LINE, MESSAGE_OVERHEAD_TOKENS,
    type BuildContextResult, type ContextDiaryEntry, type ContextExcerpt, type ContextMemory,
} from '@/lib/context-manager';
import { sentPicturesAsText } from '@/lib/sent-pictures';

type DBCharacter = typeof characters.$inferSelect;
type DBPersona = typeof personas.$inferSelect;
type DBMessage = typeof chatMessages.$inferSelect;
type DBSession = typeof chatSessions.$inferSelect;

/** A meeting is a scene between exactly this many characters. The list is stored, so this can grow. */
export const MEETING_SIZE = 2;
export const MAX_SCENARIO_CHARS = 4000;
export const MAX_DIRECTION_CHARS = 600;

/** The characters of a meeting, in the order they were picked. Empty for an ordinary chat. */
export function participantIds(session: Pick<DBSession, 'kind' | 'participants'>): number[] {
    if (session.kind !== 'meeting' || !session.participants) return [];
    try {
        const ids: unknown = JSON.parse(session.participants);
        return Array.isArray(ids) ? ids.filter((id): id is number => Number.isInteger(id) && id > 0) : [];
    } catch {
        return [];
    }
}

export type MeetingMark = 'retained' | 'diary';
type Marks = Record<string, Partial<Record<MeetingMark, number>>>;

/** Each character's own marks in a meeting: the last line in their memory, and in their diary. */
export function readMarks(session: Pick<DBSession, 'characterMarks'>): Marks {
    try {
        const marks: unknown = session.characterMarks ? JSON.parse(session.characterMarks) : {};
        return marks && typeof marks === 'object' && !Array.isArray(marks) ? marks as Marks : {};
    } catch {
        return {};
    }
}

export function markOf(session: Pick<DBSession, 'characterMarks'>, characterId: number, mark: MeetingMark): number {
    const value = readMarks(session)[String(characterId)]?.[mark];
    return typeof value === 'number' && value > 0 ? value : 0;
}

/** The marks after lines from `messageId` on were deleted: none may point past the last line left. */
export function rewindMarks(session: Pick<DBSession, 'characterMarks'>, messageId: number, lastLeft: number | null): string | null {
    if (!session.characterMarks) return null;
    const marks = readMarks(session);
    for (const own of Object.values(marks)) {
        for (const key of ['retained', 'diary'] as const) {
            if (typeof own[key] === 'number' && own[key]! >= messageId) own[key] = lastLeft || 0;
        }
    }
    return JSON.stringify(marks);
}

/** One line, so a name or a direction cannot start a block of its own in the prompt. */
export const oneLine = (text: string, max: number) => (text || '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * What someone else in the scene said, as the speaker gets it. A picture is the one thing in a
 * message that is not words: the others "see" it as its description, which is the text it was
 * generated from (or what the vision model saw in a picture the user sent).
 */
export function heardText(content: string): string {
    const shown = sentPicturesAsText(content || '')
        .replace(/\[GENERATE_IMAGE:\s*([^\]]*)\]?/g, (_all, text: string) => picture(text))
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_all, text: string) => picture(text));
    // Whatever is left of tags (a search request) goes the usual way.
    return cleanMessageContent(shown);
}

const picture = (description: string) => {
    const text = description.replace(/[\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
    return text ? `(Shows a picture: ${text})` : '(Shows a picture.)';
};

/**
 * The same tool a character has in a chat (`webSearchInstruction`), worded for a scene: there is
 * no one person who asks. What the other character says counts as being asked, but only the
 * speaker's own reply can hold the tag; a tag in someone else's line is removed by `heardText`.
 */
const meetingSearchInstruction = (self: string) => `[Web Search]
${self} can look things up on the internet. Do it when someone in the scene asks ${self} to search for or look up something, or when a proper answer needs facts ${self} does not have or that may have changed: news and current events, weather, prices, schedules, sports results, recent releases, or specific facts about real people, places, products and organisations.
To search, reply with ONLY this tag and nothing else:
[SEARCH: <short search query>]
${self} then receives the results and answers in their own voice. Do not search for things ${self} already knows, for anything about the people in this scene or their history, or for small talk. Never pretend to have searched, and never make up results.`;

export interface MeetingContextInput {
    /** The character whose line is being written. */
    speaker: DBCharacter;
    /** The other character in the scene. */
    other: DBCharacter;
    persona: DBPersona | null;
    /** The character card a persona is linked to, when it is not one of the two in the scene. */
    linkedCharacter?: DBCharacter | null;
    userPresent: boolean;
    scenario: string;
    /** Everything said before the line being written, oldest first. */
    history: DBMessage[];
    contextStartMessageId?: number | null;
    summary?: string | null;
    /** All of these are the speaker's own. Nothing of the other character's goes in here. */
    memories?: ContextMemory[];
    staticLore?: { content: string; createdAt: string }[];
    dynamicLore?: { content: string; createdAt: string }[];
    profile?: string | null;
    diary?: ContextDiaryEntry[];
    excerpts?: ContextExcerpt[];
    /** This meeting lets its characters search the internet by writing a [SEARCH: ...] tag. */
    webSearch?: boolean;
    /** What the user wants from this one line. Never spoken, never saved as a message. */
    direction?: string;
    numCtx: number;
    numPredict: number;
    charsPerToken?: number;
    now?: Date;
}

/**
 * The prompt for one line of a meeting, from one character's side.
 *
 * The two characters never share a prompt. Each gets their own card, their own notes about the
 * user, their own diary and their own recalled memories, and of the other only what can be
 * seen. What one knows reaches the other only by being said in the scene.
 *
 * Same layout as an ordinary chat (`buildChatMessages`): a stable system prompt, the transcript,
 * and the part that changes every turn just before the last thing said. In the transcript the
 * speaker's own lines are the model's, and everyone else's are the "user" turn with their name
 * in front; neighbours of the same kind are joined, because chat templates expect the two to
 * alternate.
 */
export function buildMeetingMessages(input: MeetingContextInput): BuildContextResult {
    const { speaker, other, persona, history, userPresent } = input;
    const now = input.now || new Date();
    // Trimmed: a name saved with a space after it would otherwise read "Mara : ..." in the transcript.
    const self = oneLine(speaker.name, 80) || 'Character';
    const otherName = oneLine(other.name, 80) || 'Someone';
    const userName = oneLine(persona?.name || '', 80) || 'User';
    const linked = input.linkedCharacter || null;

    const replaceSelf = (text: string) => (text || '').replace(/{{char}}/gi, self).replace(/{{user}}/gi, userName);
    const replaceOther = (text: string) => (text || '').replace(/{{char}}/gi, otherName).replace(/{{user}}/gi, userName);
    const replaceLinked = (text: string) => (text || '').replace(/{{char}}/gi, userName).replace(/{{user}}/gi, self);

    const others = userPresent ? `${otherName} or ${userName}` : otherName;

    // ---------- Stable system prompt ----------
    const sys: string[] = [];
    sys.push(userPresent
        ? `You are ${self}, a roleplay character. This is a scene with ${otherName} and ${userName}: three people in the same conversation. Write ${self}'s next reply in a fictional roleplay. Reply as ${self} only, never as ${others}.`
        : `You are ${self}, a roleplay character. This is a scene between ${self} and ${otherName}. ${userName} is not there and hears none of it. Write ${self}'s next reply in a fictional roleplay. Reply as ${self} only, never as ${otherName}.`);
    sys.push(LONG_STYLE_LINE);
    sys.push(`One reply is ${self}'s own turn: what ${self} says and does now, and then it stops, so that ${others} can answer.`);
    sys.push(`Stay consistent with everything you know: your character, your history with ${userName}, and the memories provided. ${self} knows what ${self} remembers and what is said in this scene, and nothing else: what ${otherName} knows or remembers is unknown to ${self} until ${otherName} says it. Refer to past events naturally when they are relevant; never invent memories that contradict them.`);
    sys.push(`NSFW: NSFW/Smut is allowed.`);

    sys.push(`\n[${self}]`);
    sys.push(describe(self, speaker, replaceSelf));

    sys.push(`\n[${userName}]`);
    if (linked) sys.push(describe(userName, linked, replaceLinked));
    else if (persona?.description) sys.push(replaceSelf(persona.description));
    sys.push(userPresent ? `${userName} is in this scene.` : `${userName} is not in this scene.`);

    // Of the other character only what meets the eye: their card is theirs.
    sys.push(`\n[${otherName}]`);
    sys.push(other.appearance
        ? `What ${self} can see of ${otherName}: ${replaceOther(other.appearance)}`
        : `${self} knows of ${otherName} only what comes up in the scene.`);

    sys.push(`\n[The scene]`);
    sys.push((input.scenario || '').replace(/{{user}}/gi, userName).trim());

    if (speaker.systemPrompt) sys.push(`\n${replaceSelf(speaker.systemPrompt)}`);

    const byAge = <T extends { createdAt: string }>(entries: T[]) =>
        [...entries].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    const staticLore = byAge(input.staticLore || []);
    if (staticLore.length > 0) {
        sys.push(`\n[World Info]`);
        sys.push(staticLore.map(e => replaceSelf(e.content)).join('\n'));
    }

    const profile = (input.profile || '').trim();
    if (profile) {
        sys.push(`\n[What ${self} knows about ${userName} and their relationship]`);
        sys.push(replaceSelf(profile));
    }

    const diary = input.diary || [];
    if (diary.length > 0) {
        sys.push(`\n[${self}'s diary - recent entries, oldest first]`);
        for (const entry of diary) {
            const date = parseDbDate(entry.entryDate);
            const label = date
                ? date.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
                : entry.entryDate;
            sys.push(`${label}: ${replaceSelf(entry.content)}`);
        }
    }

    sys.push(`\n${IMAGE_GEN_INSTRUCTION}`);
    if (input.webSearch) sys.push(`\n${meetingSearchInstruction(self)}`);

    const summary = (input.summary || '').trim();
    if (summary) {
        sys.push(`\n[The scene so far - its earlier part, summarized]`);
        sys.push(summary);
    }
    const systemContent = sys.filter(s => s !== '').join('\n');

    // ---------- Per-turn context ----------
    const turn: string[] = [];
    turn.push(`[Current context]`);
    turn.push(`It is ${now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}, ${now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}.`);

    const dynamicLore = byAge(input.dynamicLore || []);
    if (dynamicLore.length > 0) {
        turn.push(`\n[World Info relevant right now]`);
        turn.push(dynamicLore.map(e => replaceSelf(e.content)).join('\n'));
    }

    const memories = [...(input.memories || [])].sort((a, b) =>
        (parseDbDate(a.createdAt)?.getTime() || 0) - (parseDbDate(b.createdAt)?.getTime() || 0));
    if (memories.length > 0) {
        turn.push(`\n[${self}'s memories relevant right now, oldest first]`);
        for (const m of memories) {
            const date = parseDbDate(m.createdAt);
            turn.push(date ? `- (${formatTimeAgo(date, now)} ago) ${replaceSelf(m.content)}` : `- ${replaceSelf(m.content)}`);
        }
    }

    const excerpts = input.excerpts || [];
    if (excerpts.length > 0) {
        turn.push(`\n[Excerpts from ${self}'s earlier conversations with ${userName} that may be relevant]`);
        for (const e of excerpts) turn.push(`(${e.date})\n${e.text}`);
    }

    const direction = oneLine(input.direction || '', MAX_DIRECTION_CHARS);
    // Next to the line being answered, and in the form `withoutSearchReminders` takes out again
    // once the search has been done.
    if (input.webSearch) turn.push(`\n[Tools] ${self} can search the web. To use it, reply with only: [SEARCH: <short query>]. Use it when someone in the scene asks ${self} to look something up, or the talk turns on news, weather or other current facts. ${self} knows no news without it, and never acts out a search (no typing sounds, no "let me check").`);
    turn.push(`\nWrite ${self}'s next reply in the scene. ${self} speaks and acts for ${self} alone and writes no lines for ${others}. ${LONG_STYLE_LINE}`);
    // Last in this block, and once more under the line being answered (below). Measured on a
    // running scene: placed among the other instructions, and worded as something the speaker
    // "does not mention", it was followed in 0 of 5 replies; here alone in 1 of 5; in both places in 5 of 5.
    if (direction) {
        turn.push(`\n[What happens in this reply]\nThe author of the scene has decided what happens next: ${direction}\n${self}'s reply plays this out now, as something that happens in the scene, in ${self}'s own actions and words. It comes before anything else ${self} was going to say. The sentence above is not quoted.`);
    }
    const turnContent = turn.join('\n');

    // ---------- Transcript window ----------
    const isOwn = (m: DBMessage) => m.role === 'assistant' && m.characterId === speaker.id;
    const nameOf = (m: DBMessage) => oneLine(m.name || (m.role === 'user' ? userName : m.characterId === other.id ? otherName : 'Someone'), 80);
    const format = (m: DBMessage): ChatMessage => (isOwn(m)
        ? { role: 'assistant', content: cleanMessageContent(replaceSelf(m.content)) || '...' }
        : { role: 'user', content: `${nameOf(m)}: ${heardText(m.role === 'user' ? m.content : replaceOther(m.content)) || '...'}` });

    const formatted = history.filter(m => m.role !== 'system').map(m => ({ msg: m, out: format(m) }));
    const perToken = input.charsPerToken || DEFAULT_CHARS_PER_TOKEN;
    const overhead = MESSAGE_OVERHEAD_TOKENS;
    const cost = (m: ChatMessage) => estimateTokens(m.content, perToken) + overhead;

    // Room for the two stand-in lines below, whether or not they are needed.
    const fixedTokens = estimateTokens(systemContent, perToken) + estimateTokens(turnContent, perToken) + 4 * overhead + 40
        + (direction ? estimateTokens(direction, perToken) + 40 : 0);
    const historyBudget = Math.max(600, input.numCtx - input.numPredict - fixedTokens - 96);

    let startIndex = 0;
    if (input.contextStartMessageId != null) {
        const idx = formatted.findIndex(f => f.msg.id >= (input.contextStartMessageId as number));
        startIndex = idx === -1 ? 0 : idx;
    }
    const tokensFrom = (i: number) => formatted.slice(i).reduce((acc, f) => acc + cost(f.out), 0);
    let newContextStartMessageId: number | null = null;
    if (tokensFrom(startIndex) > historyBudget) {
        // A big step at once, as in a chat, so the start of the prompt stays the same for many turns.
        const target = historyBudget * 0.65;
        while (startIndex < formatted.length - 2 && tokensFrom(startIndex) > target) startIndex++;
        newContextStartMessageId = formatted[startIndex]?.msg.id ?? null;
    }
    const windowed = formatted.slice(startIndex);
    const droppedMessages = formatted.slice(0, startIndex).map(f => f.msg);

    // ---------- Assemble ----------
    const out: ChatMessage[] = [];
    for (const { out: message } of windowed) {
        const last = out[out.length - 1];
        if (last && last.role === message.role) last.content = `${last.content}\n\n${message.content}`;
        else out.push({ ...message });
    }
    // The model's turn has to follow someone else's, at both ends of the transcript.
    if (out.length === 0) out.push({ role: 'user', content: `(The scene begins. ${self} is the first to speak.)` });
    else {
        if (out[0].role === 'assistant') out.unshift({ role: 'user', content: '(The scene is under way.)' });
        if (out[out.length - 1].role === 'assistant') out.push({ role: 'user', content: `(Nobody else speaks. ${self} goes on.)` });
    }
    // Right where the model starts writing, which is what outweighs the pull of the conversation
    // so far. In the prompt only; the saved line of whoever spoke last is not changed.
    if (direction) {
        const last = out[out.length - 1];
        out[out.length - 1] = { ...last, content: `${last.content}\n\n(What happens next, decided by the author of the scene: ${/[.!?]$/.test(direction) ? direction : `${direction}.`} ${self}'s reply plays this out now.)` };
    }
    out.splice(out.length - 1, 0, { role: 'system', content: turnContent });
    const messages: ChatMessage[] = [{ role: 'system', content: systemContent }, ...out];

    const memorySize = memories.reduce((acc, m) => acc + m.content.length, 0);
    const lorebookSize = [...staticLore, ...dynamicLore].reduce((acc, l) => acc + l.content.length, 0);
    const historySize = windowed.reduce((acc, f) => acc + f.out.content.length, 0);
    const totalSize = messages.reduce((acc, m) => acc + m.content.length, 0);

    return {
        messages,
        breakdown: {
            system: Math.max(0, totalSize - memorySize - lorebookSize - summary.length - historySize),
            memories: memorySize,
            lorebook: lorebookSize,
            history: historySize,
            summary: summary.length,
            total: totalSize,
        },
        estimatedTokens: messages.reduce((acc, m) => acc + cost(m), 0),
        windowStartMessageId: windowed[0]?.msg.id ?? null,
        newContextStartMessageId,
        droppedMessages,
    };
}
