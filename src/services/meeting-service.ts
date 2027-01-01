import { desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { db } from '@/lib/db';
import { characters, chatMessages, chatSessions, personas } from '@/lib/db/schema';
import { cleanMessageContent } from '@/lib/context-manager';
import { buildMeetingMessages, heardText, oneLine, participantIds, MAX_DIRECTION_CHARS, MAX_SCENARIO_CHARS, MEETING_SIZE } from '@/lib/meeting-context';
import { characterService } from './character-service';
import { chatService } from './chat-service';
import { diaryService } from './diary-service';
import { excerptService } from './excerpt-service';
import { getContextLimit } from './llm-service';
import { lorebookService } from './lorebook-service';
import { memoryService } from './memory-service';
import { meetingCast } from './meeting-memory';
import { personaService } from './persona-service';
import { profileService } from './profile-service';
import { measuredCharsPerToken, noteChatActivity, type PreparedContext } from './chat-pipeline';
import { Logger } from '@/lib/logger';
import { CONFIG } from '@/config';

type Session = typeof chatSessions.$inferSelect;
type Character = typeof characters.$inferSelect;
type Persona = typeof personas.$inferSelect;
type Message = typeof chatMessages.$inferSelect;

/** What the pages need of a character in a meeting. Not its card: that stays on the server. */
export type CastMember = Pick<Character, 'id' | 'name' | 'avatarPath' | 'appearance'>;
const castMember = (c: Character): CastMember => ({ id: c.id, name: c.name, avatarPath: c.avatarPath, appearance: c.appearance });

export class MeetingError extends Error {
    constructor(message: string, public status: number = 400) { super(message); }
}

const lorebookNames = (character: Character): string[] => {
    try {
        const names: unknown = character.lorebooks ? JSON.parse(character.lorebooks) : [];
        return Array.isArray(names) ? names.filter((n): n is string => typeof n === 'string') : [];
    } catch {
        return [];
    }
};

/** One turn at a time per meeting: two lines written at once would each miss the other. */
const busy: Set<number> = ((globalThis as Record<string, unknown>).__mellowcakeMeetingTurns ??= new Set<number>()) as Set<number>;

export const meetingService = {
    async create(input: { characterIds: unknown; personaId?: unknown; scenario: unknown; userPresent?: unknown; webSearch?: unknown; name?: unknown }): Promise<Session> {
        const ids = Array.isArray(input.characterIds) ? input.characterIds.map(Number) : [];
        if (ids.length !== MEETING_SIZE || ids.some(id => !Number.isInteger(id) || id <= 0) || new Set(ids).size !== ids.length) {
            throw new MeetingError(`A meeting is between ${MEETING_SIZE} different characters`);
        }
        const found = await db.select({ id: characters.id }).from(characters).where(inArray(characters.id, ids));
        if (found.length !== ids.length) throw new MeetingError('One of the characters does not exist', 404);

        const scenario = typeof input.scenario === 'string' ? input.scenario.trim() : '';
        if (!scenario) throw new MeetingError('Say what the scene is');
        if (scenario.length > MAX_SCENARIO_CHARS) throw new MeetingError(`The scene is described in at most ${MAX_SCENARIO_CHARS} characters`);

        let personaId: number | null = null;
        if (input.personaId != null && input.personaId !== '') {
            const persona = await personaService.getById(Number(input.personaId));
            if (!persona) throw new MeetingError('That persona does not exist', 404);
            // A persona that speaks as one of the two would put that character in the scene twice.
            if (persona.characterId && ids.includes(persona.characterId)) throw new MeetingError('That persona is one of the two characters; pick another persona');
            personaId = persona.id;
        }

        const [session] = await db.insert(chatSessions).values({
            characterId: ids[0],
            personaId,
            kind: 'meeting',
            participants: JSON.stringify(ids),
            scenario,
            userPresent: input.userPresent !== false,
            webSearch: input.webSearch === true,
            name: typeof input.name === 'string' && input.name.trim() ? oneLine(input.name, 80) : null,
        }).returning();
        Logger.info(`[Meetings] Meeting ${session.id} created for characters ${ids.join(' and ')}`);
        return session;
    },

    /** The meeting, or null when there is none with that id (an ordinary chat is not one). */
    async get(id: number): Promise<Session | null> {
        const session = await chatService.getSessionById(id);
        return session?.kind === 'meeting' ? session : null;
    },

    async list() {
        const sessions = await db.select().from(chatSessions).where(eq(chatSessions.kind, 'meeting')).orderBy(desc(chatSessions.updatedAt));
        const everyone = await db.select().from(characters);
        return sessions.map(session => ({
            id: session.id,
            name: session.name,
            scenario: session.scenario,
            userPresent: session.userPresent !== false,
            webSearch: session.webSearch === true,
            updatedAt: session.updatedAt,
            cast: participantIds(session).map(id => everyone.find(c => c.id === id)).filter((c): c is Character => !!c).map(castMember),
        }));
    },

    /** The persona of the most recent conversation of any kind: the likeliest "you" for a new meeting. */
    async lastPersonaId(): Promise<number | null> {
        const [row] = await db.select({ personaId: chatSessions.personaId }).from(chatSessions)
            .where(isNotNull(chatSessions.personaId)).orderBy(desc(chatSessions.updatedAt)).limit(1);
        return row?.personaId ?? null;
    },

    async view(id: number) {
        const session = await this.get(id);
        if (!session) return null;
        const cast = await meetingCast(session);
        const persona = session.personaId ? (await personaService.getById(session.personaId)) || null : null;
        return {
            session,
            cast: cast.map(castMember),
            persona: persona ? { id: persona.id, name: persona.name, avatarPath: persona.avatarPath, description: persona.description } : null,
            messages: await chatService.getMessages(id),
            webSearchAvailable: CONFIG.WEB_SEARCH,
        };
    },

    async update(id: number, changes: { name?: unknown; scenario?: unknown; userPresent?: unknown; webSearch?: unknown }): Promise<Session | null> {
        const session = await this.get(id);
        if (!session) return null;
        const set: Partial<typeof chatSessions.$inferInsert> = {};
        if (typeof changes.name === 'string') set.name = oneLine(changes.name, 80) || null;
        if (typeof changes.scenario === 'string') {
            const scenario = changes.scenario.trim();
            if (!scenario) throw new MeetingError('Say what the scene is');
            if (scenario.length > MAX_SCENARIO_CHARS) throw new MeetingError(`The scene is described in at most ${MAX_SCENARIO_CHARS} characters`);
            set.scenario = scenario;
        }
        if (typeof changes.userPresent === 'boolean') set.userPresent = changes.userPresent;
        if (typeof changes.webSearch === 'boolean') set.webSearch = changes.webSearch;
        if (Object.keys(set).length === 0) return session;
        const [row] = await db.update(chatSessions).set(set).where(eq(chatSessions.id, id)).returning();
        return row;
    },

    /** Marks the meeting as writing a line. False when it already is. */
    begin(id: number): boolean {
        if (busy.has(id)) return false;
        busy.add(id);
        return true;
    },
    end(id: number) {
        busy.delete(id);
    },

    /** The direction for a line, cut to one line of reasonable length; '' when there is none. */
    direction(value: unknown): string {
        return typeof value === 'string' ? oneLine(value, MAX_DIRECTION_CHARS) : '';
    },

    /**
     * Everything between "we have the transcript" and "we can ask the model" for one line.
     * Whatever is private to a character is fetched for the speaker only.
     */
    async prepare(input: {
        session: Session; speaker: Character; other: Character; persona: Persona | null;
        history: Message[]; direction?: string; numPredict: number; model: string;
    }): Promise<PreparedContext> {
        const { session, speaker, other, persona, history } = input;

        // What the speaker is answering: the last things the others said, and a little of their own.
        const lastOwn = [...history].reverse().find(m => m.role === 'assistant' && m.characterId === speaker.id);
        const lastOthers = history.filter(m => !(m.role === 'assistant' && m.characterId === speaker.id)).slice(-2);
        const heard = lastOthers.map(m => heardText(m.content)).join('\n').slice(-600);
        const query = [lastOwn ? cleanMessageContent(lastOwn.content).slice(-300) : '', heard, input.direction || '']
            .filter(Boolean).join('\n') || session.scenario || '';

        const names = lorebookNames(speaker);
        // Checked here and not only when the meeting is made: the persona can be linked to one of the
        // two afterwards, and that card must not be handed to the other as a description of the user.
        const linkedCharacter = persona?.characterId && !participantIds(session).includes(persona.characterId)
            ? (await characterService.getById(persona.characterId)) || null
            : null;

        const [recall, staticLore, dynamicLore, profile, diary] = await Promise.all([
            memoryService.recallForContext(speaker.id, query),
            names.length > 0 ? lorebookService.getAlwaysIncluded(names) : Promise.resolve([]),
            names.length > 0 ? lorebookService.scan(history.slice(-4).map(m => m.content).join('\n'), names) : Promise.resolve([]),
            profileService.getContent(speaker.id, persona?.id),
            diaryService.recentForContext(speaker.id),
        ]);
        const excerpts = heard ? excerptService.search(speaker.id, heard, session.id, 0) : [];

        // A line from before the window is being written again: the summary tells of what came
        // after it, so the line is written from the transcript alone.
        const lastId = history[history.length - 1]?.id ?? 0;
        const early = session.contextStartMessageId != null && lastId < session.contextStartMessageId;

        // Per meeting, and only where the server has search switched on at all.
        const webSearch = CONFIG.WEB_SEARCH && session.webSearch === true;

        noteChatActivity();
        const numCtx = await getContextLimit(input.model);
        const charsPerToken = measuredCharsPerToken(input.model);
        const built = buildMeetingMessages({
            speaker, other, persona, linkedCharacter,
            userPresent: session.userPresent !== false,
            scenario: session.scenario || '',
            history,
            contextStartMessageId: early ? null : session.contextStartMessageId,
            summary: early ? null : session.summary,
            memories: recall.memories,
            staticLore, dynamicLore, profile, diary, excerpts,
            direction: input.direction,
            webSearch,
            numCtx, charsPerToken, numPredict: input.numPredict,
        });
        return {
            ...built, numCtx, charsPerToken, linkedCharacter, memoryCount: recall.memories.length,
            passFallbackMessages: null, webSearch, reminders: false,
            // Whom the speaker answers, as the note under search results puts it ("Reply to ... as ...").
            userName: session.userPresent !== false ? `${oneLine(other.name, 80)} and ${oneLine(persona?.name || '', 80) || 'User'}` : oneLine(other.name, 80),
            selfName: oneLine(speaker.name, 80), numPredict: input.numPredict,
        };
    },
};
