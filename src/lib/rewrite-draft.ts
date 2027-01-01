import type { ChatMessage } from '@/services/llm-service';

/**
 * Rewriting what the user has typed, before it is sent, in the voice of their persona.
 *
 * The chat model is asked as an editor, not inside the roleplay: tried with the roleplay
 * prompt plus an instruction at the end, it ignored the draft and wrote the persona's next
 * scene instead. So the prompt holds only the persona, a short stretch of the conversation
 * for reference, and the draft, and the answer is forced into a JSON schema.
 */
export const MAX_DRAFT_CHARS = 4000;
const MAX_PERSONA_CHARS = 2000;
const MAX_RECENT_MESSAGES = 8;
const MAX_RECENT_CHARS = 500;

export const REWRITE_SCHEMA = {
    type: 'object',
    properties: { rewrite: { type: 'string' } },
    required: ['rewrite'],
};

/** The draft as it goes into the prompt, or null when there is nothing to rewrite or it is too long. */
export function usableDraft(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const draft = value.trim();
    return draft && draft.length <= MAX_DRAFT_CHARS ? draft : null;
}

export interface RewriteInput {
    userName: string;
    charName: string;
    /** Who the persona is, in the user's own words (and the linked character card, when there is one). */
    persona: string;
    /** The latest messages, oldest first, already cleaned of tags. */
    recent: { fromUser: boolean; text: string }[];
    draft: string;
}

// Quoted material must not be able to close its own block.
const plain = (text: string) => (text || '').replace(/[<>]/g, '');
// The draft keeps its angle brackets ("<3", "x < 5"); only its own tag is taken out.
const draftText = (text: string) => text.replace(/<\s*\/?\s*draft\s*>/gi, '');
// A name is one short line: it cannot start a line of its own in the conversation.
const oneLine = (text: string) => plain(text).replace(/\s+/g, ' ').trim();
const cut = (text: string, max: number) => text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;

export function rewritePrompt(input: RewriteInput): ChatMessage[] {
    const { persona, recent, draft } = input;
    const userName = oneLine(input.userName).slice(0, 80) || 'User';
    const charName = oneLine(input.charName).slice(0, 80) || 'the character';
    // One line per message, so text inside a message cannot pass for another speaker's line.
    const lines = recent.slice(-MAX_RECENT_MESSAGES).map(m => `${m.fromUser ? userName : charName}: ${cut(oneLine(m.text), MAX_RECENT_CHARS)}`);
    const system = `You are an editor. ${userName} is writing with ${charName} and has typed a message that is not sent yet. `
        + `Your one task is to reword that draft so it reads the way ${userName} talks. You do not take part in the conversation.`;
    const user = [
        `<persona>\n${cut(plain(persona).trim(), MAX_PERSONA_CHARS) || `${userName} (nothing more is known)`}\n</persona>`,
        lines.length ? `<conversation>\n${lines.join('\n')}\n</conversation>` : '',
        `<draft>\n${draftText(draft)}\n</draft>`,
        `Reword the draft as ${userName} would say it to ${charName} right now. The persona says who ${userName} is; ${userName}'s own lines in the conversation show how they write. The conversation is there only so the wording fits; it is not to be answered or continued.`,
        `Rules:\n`
        + `- Say what the draft says and nothing else. Every point in it stays; no new events, plans, questions, feelings or actions are added.\n`
        + `- Written as ${userName} speaking, in the first person.\n`
        + `- About as long as the draft. A draft of a few words stays a few words.\n`
        + `- What is an action in the draft (between asterisks) stays an action; speech stays speech. Do not add actions to a draft that has none.\n`
        + `- Fix spelling, grammar and punctuation along the way.\n`
        + `- If the draft already reads like ${userName}, change little.`,
        `Answer with JSON: {"rewrite": "the reworded draft"}.`,
    ].filter(Boolean).join('\n\n');
    return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

/** Tokens the answer may take: a rewrite is about as long as its draft (scripts without spaces take about a token per character). */
export function rewriteTokens(draft: string): number {
    return Math.ceil(draft.length * 0.75) + 150;
}

/**
 * The reworded text from the model's answer; null when it cannot be read, is empty, or is far
 * longer than the draft: that is no rewording, and text in the conversation may have talked the
 * model into adding to what the user is about to send.
 */
export function readRewrite(raw: string, draft: string): string | null {
    try {
        const start = (raw || '').indexOf('{');
        const data = JSON.parse(start >= 0 ? raw.slice(start) : raw);
        const text = typeof data?.rewrite === 'string' ? data.rewrite.trim() : '';
        return text && text.length <= draft.length * 2 + 200 ? text : null;
    } catch {
        return null;
    }
}
