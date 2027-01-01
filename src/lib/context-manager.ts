import { sentPicturesAsText } from '@/lib/sent-pictures';
import { characters, personas, chatMessages } from '@/lib/db/schema';
import type { ChatMessage } from '@/services/llm-service';

type DBCharacter = typeof characters.$inferSelect;
type DBPersona = typeof personas.$inferSelect;
type DBMessage = typeof chatMessages.$inferSelect & { name?: string | null };

export interface ContextMemory {
    content: string;
    createdAt?: string | null;
    score?: number;
}

export interface ContextDiaryEntry {
    content: string;
    entryDate: string;
}

export interface ContextExcerpt {
    date: string;
    text: string;
}

export interface BuildContextInput {
    mode: 'chat' | 'impersonate';
    character: DBCharacter;
    persona: DBPersona | null;
    linkedCharacter?: DBCharacter | null;
    history: DBMessage[];
    /** First message id that should still be sent verbatim (persisted window start). */
    contextStartMessageId?: number | null;
    summary?: string | null;
    memories?: ContextMemory[];
    staticLore?: { content: string; createdAt: string }[];
    dynamicLore?: { content: string; createdAt: string }[];
    profile?: string | null;
    diary?: ContextDiaryEntry[];
    excerpts?: ContextExcerpt[];
    /** e.g. "3 days" - time since the previous conversation, when it is worth mentioning. */
    lastSeenGap?: string | null;
    responseStyle?: 'short' | 'long';
    numCtx: number;
    numPredict: number;
    /** Measured characters per token for this model (`charsPerTokenFrom`); the cautious default when left out. */
    charsPerToken?: number;
    /** How to prompt when the history ends on the character's own message. Default 'continue'. */
    passStyle?: 'continue' | 'nudge';
    /** The character writes unprompted (a reminder): why, and how the message should read. */
    reachOut?: string;
    /** The character may set reminders in this chat; the ones it keeps for this persona, described. */
    reminderTool?: { kept: string[] };
    /** Voice call: replies are spoken aloud, so they must be short and contain speech only. */
    callMode?: boolean;
    /** The character may ask for an internet search by writing a [SEARCH: ...] tag. */
    webSearch?: boolean;
    now?: Date;
}

export interface ContextBreakdown {
    system: number;
    memories: number;
    lorebook: number;
    history: number;
    summary: number;
    total: number;
}

export interface BuildContextResult {
    messages: ChatMessage[];
    breakdown: ContextBreakdown;
    estimatedTokens: number;
    /** Id of the first history message that made it into the prompt. */
    windowStartMessageId: number | null;
    /** Set when history overflowed the budget: persist this as the new window start. */
    newContextStartMessageId: number | null;
    /** Messages that were left out of the prompt (already or newly outside the window). */
    droppedMessages: DBMessage[];
}

/** Used until enough prompts have been measured: safe for dense text, about a third too high for English roleplay. */
export const DEFAULT_CHARS_PER_TOKEN = 3.2;
/** Tokens counted per message for the model's template, here and in `charsPerTokenFrom`. */
export const MESSAGE_OVERHEAD_TOKENS = 8;
const MAX_CHARS_PER_TOKEN = 4.6;
const MEASURED_MARGIN = 0.93;
const SAMPLES_NEEDED = 5;

/**
 * Token estimate from the length of a text. The prompt is cut to fit the context window on this
 * number, so it must not come out low; `charsPerToken` is what `charsPerTokenFrom` measured, or
 * the cautious default.
 */
export function estimateTokens(text: string, charsPerToken: number = DEFAULT_CHARS_PER_TOKEN): number {
    return Math.ceil((text || '').length / charsPerToken);
}

/** One prompt Ollama has counted: its length, how many messages it had, and the tokens it came to. */
export interface PromptSample { chars: number; messages: number; tokens: number; limit: number }

/**
 * Characters per token as recent prompts actually measured, for `estimateTokens`. It takes the
 * densest of the samples and a margin below that. It stays at the default with too few samples,
 * and whenever one of them filled the window (that prompt was cut by Ollama, so its count says
 * nothing, and the estimate that let it happen was too low).
 */
export function charsPerTokenFrom(samples: PromptSample[]): number {
    const usable = samples.filter(s => s.chars > 2000 && s.tokens > 0 && s.messages > 0 && s.limit > 0);
    if (usable.length < SAMPLES_NEEDED) return DEFAULT_CHARS_PER_TOKEN;
    if (usable.some(s => s.tokens >= s.limit - 8)) return DEFAULT_CHARS_PER_TOKEN;
    // A count far below what any text comes to is not a count of the whole prompt.
    if (usable.some(s => s.chars / s.tokens > 6)) return DEFAULT_CHARS_PER_TOKEN;
    let lowest = Infinity;
    for (const s of usable) {
        const textTokens = s.tokens - MESSAGE_OVERHEAD_TOKENS * s.messages;
        if (textTokens <= 0) return DEFAULT_CHARS_PER_TOKEN;
        lowest = Math.min(lowest, s.chars / textTokens);
    }
    return Math.min(MAX_CHARS_PER_TOKEN, Math.max(DEFAULT_CHARS_PER_TOKEN, lowest * MEASURED_MARGIN));
}

/** SQLite CURRENT_TIMESTAMP is UTC without a zone marker; ISO strings pass through. */
export function parseDbDate(value: string | null | undefined): Date | null {
    if (!value) return null;
    const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value.replace(' ', 'T') + 'Z' : value;
    const date = new Date(iso);
    return isNaN(date.getTime()) ? null : date;
}

export function formatTimeAgo(date: Date, now: Date = new Date()): string {
    const diffMin = Math.floor((now.getTime() - date.getTime()) / 60000);
    const diffHour = Math.floor(diffMin / 60);
    const diffDay = Math.floor(diffHour / 24);
    const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
    if (diffDay >= 365) return plural(Math.floor(diffDay / 365), 'year');
    if (diffDay >= 60) return plural(Math.floor(diffDay / 30), 'month');
    if (diffDay >= 14) return plural(Math.floor(diffDay / 7), 'week');
    if (diffDay >= 1) return plural(diffDay, 'day');
    if (diffHour >= 1) return plural(diffHour, 'hour');
    if (diffMin >= 1) return plural(diffMin, 'minute');
    return 'moments';
}

export function cleanMessageContent(content: string): string {
    // A picture the user sent stays in the text as a description of what it shows.
    return sentPicturesAsText(content || '')
        .replace(/\[GENERATE_IMAGE:.*?\]/g, '') // generation tags
        .replace(/\[SEARCH:[^\]\n]*\]?/gi, '') // search requests
        .replace(/!\[.*?\]\(.*?\)/g, '') // markdown images
        .trim();
}

/** How a long-form reply is written; shared with meetings (meeting-context.ts). */
export const LONG_STYLE_LINE = `Responses are usually short and conversational. When the moment needs more (an explanation, several points, a scene that has to play out), take the room and finish the thought; never start a list you cannot finish. Italicize actions and descriptions with asterisks, and avoid quotation marks. Use markdown. Use ellipses (...) for pauses and commas for natural breaks in speech to convey emotion.`;

export const IMAGE_GEN_INSTRUCTION = `[Image Generation]
You can generate an image to illustrate the current scene, an object, or your appearance. To do this, include the following tag at the end of your response:
[GENERATE_IMAGE: <very detailed visual description of characters, clothing, objects, setting, and lighting>]
Use this feature when the user asks for a picture OR on your own initiative if the moment merits a visual aid (e.g. changing clothes, entering a new location, showing an item). Use commas to separate details and parentheses to group related details. Do not use character names, just use descriptions of their appearance. Do not ask for permission, just do it.`;

const SEARCH_CALL_TAIL = ' If answering needs a web search, reply with only [SEARCH: <query>] instead.';

/**
 * The prompt for the answer that follows a search: the late reminders are taken out again,
 * since the search has been done and they would only invite another tag. The full instructions
 * in the system prompt stay, so the start of the prompt is unchanged and Ollama can reuse it.
 */
export function withoutSearchReminders<T extends { role: string; content: string }>(messages: T[]): T[] {
    return messages.map(m => ({
        ...m,
        content: m.content.replace(/\n*\[Tools\] [^\n]*\[SEARCH:[^\n]*/g, '').split(SEARCH_CALL_TAIL).join(''),
    }));
}

/** Repeated late in the prompt; see where it is used. */
const webSearchReminder = (userName: string, charName: string) =>
    `[Tools] ${charName} can search the web. To use it, reply with only: [SEARCH: <short query>]. Use it whenever ${userName} asks to look something up or asks about news, weather or other current facts. ${charName} knows no news without it, and never acts out a search (no typing sounds, no "let me check").`;

const webSearchInstruction = (userName: string) => `[Web Search]
You can look things up on the internet. Do it when ${userName} asks you to search for or look up something, or when a proper answer needs facts you do not have or that may have changed: news and current events, weather, prices, schedules, sports results, recent releases, or specific facts about real people, places, products and organisations.
To search, reply with ONLY this tag and nothing else:
[SEARCH: <short search query>]
You then receive the results and answer ${userName} in your own voice. Do not search for things you already know, for anything about yourself, your relationship or this story, or for small talk. Never pretend to have searched, and never make up results.`;

/**
 * Tells the character it has reminders, and which. It is not asked to do anything to set one:
 * the server works that out from the conversation afterwards (reminderService.detect).
 */
const reminderToolInstruction = (userName: string, charName: string, kept: string[]) => `[Reminders]
${charName} can keep reminders for ${userName} and message ${userName} when one is due: on a schedule ("every weekday at 7:30") or once ("tomorrow at 3 pm"). When ${userName} asks for one and gives a time, ${charName} simply agrees in their own words and it is set up automatically; the same goes for stopping one. A reminder needs a day and a time: if ${userName} gives none, ${charName} asks for it.
${kept.length > 0 ? `Reminders ${charName} keeps for ${userName} now:\n${kept.map(line => `- ${line}`).join('\n')}` : `${charName} keeps no reminders for ${userName} yet.`}`;

export function describe(name: string, c: DBCharacter, replace: (t: string) => string): string {
    const parts: string[] = [];
    if (c.appearance) parts.push(`${name}'s appearance: ${replace(c.appearance)}`);
    if (c.personality) parts.push(`${name}'s personality: ${replace(c.personality)}`);
    if (c.description) parts.push(replace(c.description));
    return parts.join('\n');
}

export const contextManager = {
    /**
     * Builds the message list for /api/chat.
     *
     * Layout is chosen so the long, stable part of the prompt stays byte-identical
     * between turns (Ollama reuses its KV cache for an unchanged prefix):
     *
     *   system     - instructions, character, persona, scenario, always-on lore,
     *                relationship profile, diary, story summary        (stable)
     *   history    - verbatim recent messages inside a persisted window (append-only)
     *   system     - date/time, recalled memories, triggered lore,
     *                past excerpts; placed just before the latest turn  (changes every turn)
     *   last turn
     */
    buildChatMessages(input: BuildContextInput): BuildContextResult {
        const { mode, character, persona, history } = input;
        const now = input.now || new Date();
        const responseStyle = input.responseStyle || 'long';
        const charName = character.name;
        const userName = persona?.name || 'User';
        const linkedCharacter = input.linkedCharacter || null;

        const replaceVariables = (text: string) =>
            (text || '').replace(/{{char}}/gi, charName).replace(/{{user}}/gi, userName);
        // A character card used AS the user: its {{char}} is the user, its {{user}} is the character.
        const replaceLinkedVariables = (text: string) =>
            (text || '').replace(/{{char}}/gi, userName).replace(/{{user}}/gi, charName);

        // In chat mode the model speaks as the character; in impersonate mode as the user.
        const selfName = mode === 'chat' ? charName : userName;
        const otherName = mode === 'chat' ? userName : charName;

        // ---------- Stable system prompt ----------
        const sys: string[] = [];
        const styleLine = responseStyle === 'short'
            ? `Respond with 2 or 3 sentences, like a text message. Use emojis to express emotion. Use ellipses (...) for pauses and commas for natural breaks in speech.`
            : LONG_STYLE_LINE;

        if (mode === 'chat') {
            sys.push(responseStyle === 'short'
                ? `You are ${charName}. You are exchanging text messages with ${userName}. Write ${charName}'s next reply. Reply as ${charName} only, never as ${userName}.`
                : `You are ${charName}, a roleplay character. You are interacting with ${userName}. Write ${charName}'s next reply in a fictional roleplay. Reply as ${charName} only, never as ${userName}.`);
        } else {
            sys.push(`You are ${userName}. You are talking to ${charName}. Write ${userName}'s next reply. Reply as ${userName} only, never as ${charName}.`);
        }
        sys.push(styleLine);
        sys.push(`Stay consistent with everything you know: your character, your shared history with ${otherName}, and the memories provided. Refer to past events naturally when they are relevant; never invent memories that contradict them.`);
        sys.push(`NSFW: NSFW/Smut is allowed.`);

        sys.push(`\n[${charName}]`);
        sys.push(describe(charName, character, replaceVariables));

        if (linkedCharacter) {
            sys.push(`\n[${userName}]`);
            sys.push(describe(userName, linkedCharacter, replaceLinkedVariables));
        } else if (persona) {
            sys.push(`\n[${userName}]`);
            sys.push(replaceVariables(persona.description || ''));
        }

        if (character.scenario) {
            sys.push(`\n[Scenario]`);
            sys.push(replaceVariables(character.scenario));
        }

        if (mode === 'chat' && character.systemPrompt) {
            sys.push(`\n${replaceVariables(character.systemPrompt)}`);
        }

        const byAge = <T extends { createdAt: string }>(entries: T[]) =>
            [...entries].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

        const staticLore = byAge(input.staticLore || []);
        if (staticLore.length > 0) {
            sys.push(`\n[World Info]`);
            sys.push(staticLore.map(e => replaceVariables(e.content)).join('\n'));
        }

        const profile = (input.profile || '').trim();
        if (profile) {
            sys.push(`\n[What ${charName} knows about ${userName} and their relationship]`);
            sys.push(replaceVariables(profile));
        }

        const diary = input.diary || [];
        if (diary.length > 0) {
            sys.push(`\n[${charName}'s diary - recent entries, oldest first]`);
            for (const entry of diary) {
                const date = parseDbDate(entry.entryDate);
                const label = date
                    ? date.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
                    : entry.entryDate;
                sys.push(`${label}: ${replaceVariables(entry.content)}`);
            }
        }

        // No pictures during a voice call.
        // No pictures in a call, nor with a message the character sends unprompted.
        if (mode === 'chat' && !input.callMode && !input.reachOut) sys.push(`\n${IMAGE_GEN_INSTRUCTION}`);
        if (mode === 'chat' && input.webSearch) sys.push(`\n${webSearchInstruction(userName)}`);
        const remindersOn = mode === 'chat' && !!input.reminderTool && !input.reachOut;
        if (remindersOn) sys.push(`\n${reminderToolInstruction(userName, charName, input.reminderTool!.kept)}`);

        const summary = (input.summary || '').trim();
        if (summary) {
            sys.push(`\n[The story so far - earlier parts of this conversation, summarized]`);
            sys.push(summary);
        }

        const systemContent = sys.filter(s => s !== '').join('\n');

        // ---------- Per-turn context (changes every turn; injected late) ----------
        const turn: string[] = [];
        turn.push(`[Current context]`);
        turn.push(`It is ${now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}, ${now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}.`);
        if (input.lastSeenGap) {
            turn.push(`${charName} and ${userName} last talked ${input.lastSeenGap} ago. If it has been a while, it is natural to acknowledge it or ask about what happened in the meantime.`);
        }

        const dynamicLore = byAge(input.dynamicLore || []);
        if (dynamicLore.length > 0) {
            turn.push(`\n[World Info relevant right now]`);
            turn.push(dynamicLore.map(e => replaceVariables(e.content)).join('\n'));
        }

        const memories = [...(input.memories || [])].sort((a, b) =>
            (parseDbDate(a.createdAt)?.getTime() || 0) - (parseDbDate(b.createdAt)?.getTime() || 0));
        if (memories.length > 0) {
            turn.push(`\n[${mode === 'chat' ? charName : userName}'s memories relevant right now, oldest first]`);
            for (const m of memories) {
                const date = parseDbDate(m.createdAt);
                turn.push(date ? `- (${formatTimeAgo(date, now)} ago) ${replaceVariables(m.content)}` : `- ${replaceVariables(m.content)}`);
            }
        }

        const excerpts = input.excerpts || [];
        if (excerpts.length > 0) {
            turn.push(`\n[Excerpts from earlier conversations that may be relevant]`);
            for (const e of excerpts) turn.push(`(${e.date})\n${e.text}`);
        }

        // Pass turn: the user said nothing after the character's last message, so the character
        // carries on by itself. Detected from the history, so regenerating such a reply works too.
        //  - 'continue' (default): the prompt simply ends on the character's last message and the
        //    model carries on from it. No extra instructions, which keeps it from restating itself.
        //  - 'nudge': for when the model has nothing to add that way (it considers its message
        //    finished). A stand-in for the silent turn makes it react to the silence instead.
        const lastInHistory = history[history.length - 1];
        const passTurn = mode === 'chat' && lastInHistory?.role === 'assistant';
        const nudge = passTurn && input.passStyle === 'nudge';
        if (input.reachOut && mode === 'chat') {
            turn.push(`\n${input.reachOut}`);
        } else if (nudge) {
            turn.push(`\n${userName} gave no reply. Write what ${charName} says or does next. Mention the silence briefly at most, then move things forward. Never repeat sentences from ${charName}'s earlier messages, and do not speak or act for ${userName}. ${styleLine}`);
        } else if (input.callMode && mode === 'chat') {
            // Placed here, late in the prompt, so it outweighs the written style of the history.
            turn.push(`\n${charName} and ${userName} are now talking on a live voice call. ${userName} hears only what ${charName} says out loud; actions and narration written between asterisks are not heard. Keep it conversational, with at most one brief action between asterisks. Most replies are one to three short, natural spoken sentences. When what ${userName} asked for needs more (an explanation, a story, advice, a recap, several options), ${charName} takes the room to answer it properly, in plain spoken sentences, and does not pad it. Everything ${userName} needs to know must be in the spoken words. No emojis, no markdown, no lists. ${userName}'s words come from speech recognition and may contain small mistakes; go by what was most likely meant.${remindersOn ? ` When ${charName} agrees to a reminder, ${charName} says the day and the time back in the same breath, so ${userName} hears what was understood.` : ''}`);
        } else {
            turn.push(`\nContinue the conversation as ${selfName}. ${styleLine}`);
        }
        // The full search instructions sit in the system prompt, far above a long history, where
        // the model loses sight of them and acts out a search instead ("*typing sounds*"). A short
        // reminder next to the message being answered is what makes it use the tag.
        const searchOn = mode === 'chat' && input.webSearch === true && !passTurn;
        if (searchOn) turn.push(`\n${webSearchReminder(userName, charName)}`);
        const turnContent = turn.join('\n');
        // Chat templates expect the user to speak before the model does; this stand-in is never saved.
        const passNudge: ChatMessage | null = passTurn
            ? { role: 'user', content: input.reachOut ? `(${userName} has not written. ${charName} sends a message.)` : `(${userName} stays silent.)` }
            : null;

        // ---------- History window ----------
        const formatMessage = (msg: DBMessage): ChatMessage => {
            let content = cleanMessageContent(replaceVariables(msg.content)) || '...';
            const fromUser = msg.role === 'user';
            if (mode === 'chat') {
                // Name prefix on user turns supports several personas in one chat.
                if (fromUser) content = `${msg.name || userName}: ${content}`;
                return { role: fromUser ? 'user' : 'assistant', content };
            }
            // Impersonation: the model plays the user, so roles are swapped.
            if (!fromUser) content = `${charName}: ${content}`;
            return { role: fromUser ? 'assistant' : 'user', content };
        };

        const formatted = history.map(m => ({ msg: m, out: formatMessage(m) }));
        const overhead = MESSAGE_OVERHEAD_TOKENS;
        const perToken = input.charsPerToken || DEFAULT_CHARS_PER_TOKEN;
        const cost = (m: ChatMessage) => estimateTokens(m.content, perToken) + overhead;

        const fixedTokens = estimateTokens(systemContent, perToken) + estimateTokens(turnContent, perToken) + 2 * overhead + (passNudge ? cost(passNudge) : 0);
        const historyBudget = Math.max(600, input.numCtx - input.numPredict - fixedTokens - 96);

        let startIndex = 0;
        if (input.contextStartMessageId != null) {
            const idx = formatted.findIndex(f => f.msg.id >= (input.contextStartMessageId as number));
            // If the window start is past everything we were given (e.g. regenerating an old
            // message), fall back to the whole list and let the budget trim it.
            startIndex = idx === -1 ? 0 : idx;
        }

        const tokensFrom = (i: number) => formatted.slice(i).reduce((acc, f) => acc + cost(f.out), 0);
        let newContextStartMessageId: number | null = null;
        if (tokensFrom(startIndex) > historyBudget) {
            // Overflow: drop a big chunk at once (down to ~65% of budget) rather than sliding by one
            // message per turn, so the prompt prefix stays cacheable for many turns afterwards.
            const target = historyBudget * 0.65;
            while (startIndex < formatted.length - 2 && tokensFrom(startIndex) > target) startIndex++;
            // Never start the window on a reply to a message that was cut.
            while (startIndex < formatted.length - 1 && formatted[startIndex].msg.role !== 'user') startIndex++;
            newContextStartMessageId = formatted[startIndex]?.msg.id ?? null;
        }

        const windowed = formatted.slice(startIndex);
        const droppedMessages = formatted.slice(0, startIndex).map(f => f.msg);

        // ---------- Assemble ----------
        const messages: ChatMessage[] = [{ role: 'system', content: systemContent }];
        const out = windowed.map(f => f.out);

        if (history.length === 0 && character.firstMessage) {
            out.push({
                role: mode === 'chat' ? 'assistant' : 'user',
                content: (mode === 'chat' ? '' : `${charName}: `) + replaceVariables(character.firstMessage),
            });
        }

        if (passNudge && (nudge || input.reachOut)) out.push(passNudge);

        // Insert the per-turn block just before the latest turn from the other party.
        const otherRole = 'user'; // in both modes the party we answer is mapped to "user"
        let insertAt = out.length;
        for (let i = out.length - 1; i >= 0; i--) {
            if (out[i].role === otherRole) {
                insertAt = i;
                break;
            }
        }
        // Call mode: a character card written in *action* style pulls hard towards narration, so the
        // reminder is repeated right where the model starts writing. Prompt only, never saved.
        if (input.callMode && mode === 'chat' && !passTurn && out[insertAt]) {
            out[insertAt] = {
                ...out[insertAt],
                content: `${out[insertAt].content}\n\n(Voice call. Spoken words, at most one brief action between asterisks. One to three sentences unless what was just asked needs a longer answer, then stop.${searchOn ? SEARCH_CALL_TAIL : ''})`,
            };
        }
        out.splice(insertAt, 0, { role: 'system', content: turnContent });
        messages.push(...out);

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
    },
};
