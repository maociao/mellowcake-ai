# Mellowcake AI - Project Context & Rules

## Project Overview
Mellowcake AI is a sophisticated AI character chat application built as a Progressive Web App (PWA). It integrates:
- **LLM**: Ollama for character roleplay.
- **Memory**: **Hindsight** (Graph+Vector) for persistent, human-like memory.
- **Voice**: F5-TTS for high-quality speech synthesis (configured for AMD ROCm, adaptable for others).
- **Visuals**: ComfyUI for generating character images and videos dynamically.
- **World Building**: A Lorebook system for context-aware injections.
- **Web search** (optional): Brave Search API and/or a local SearXNG container, so characters can look things up.

## Technology Stack
- **Framework**: Next.js 16 (App Router)
- **Library**: React 19
- **Language**: TypeScript
- **Styling**: Tailwind CSS v4
- **Database**: SQLite (via `better-sqlite3`)
- **Memory Engine**: Hindsight (Python/FastAPI)
- **ORM**: Drizzle ORM
- **State Management**: Zustand
- **PWA**: @ducanh2912/next-pwa

## Project Structure
- `src/app`: Next.js App Router pages and API routes.
- `src/components`: React UI components.
- `src/lib`: Core logic, database configuration, authentication, and utilities.
  - `src/lib/db/schema.ts`: **Source of Truth for Database Schema.**
  - `src/lib/logger.ts`: **Source of Truth for Logging.**
- `src/services`: Client-side service layers for API interaction.
- `hindsight_service/`: the Hindsight memory engine as a **pinned package**, not its code: `pyproject.toml` (the version), `uv.lock` (everything it installs, Linux, CPU PyTorch), `hindsight.env` (its settings, read by the systemd unit and `start_hindsight.sh`). Installed with `uv sync --frozen` into `hindsight_service/.venv`. Dependabot reads the lockfile, so its alerts are about what runs: keep the lockfile and the installed environment the same (after a merged update: `uv sync --frozen`, restart `hindsight`). A source copy of 0.2.1 used to be kept here while 1.3 ran from elsewhere; its lockfiles produced hundreds of alerts for code that did not run.
- `drizzle/`: Database migration files.
- `scripts/`: Utilities (`migrate-memories.ts`, `manage-memories.ts`, `sync-banks.ts`, `backup.sh`, `cleanup_orphans.js`, `setup-searxng.sh`).
- `tts_service/`: Python-based F5-TTS server.

## Development Rules

### 0. Before proposing a pull request
`main` is protected; every change goes through a pull request. A **new feature** is not finished until all three of these are done, and the pull request says what they found:
1. **Code review** of the branch against `main`, looking for real bugs (wrong logic, edge cases that will occur, races, state out of sync). Fix what is real and add a test for each fix.
2. **Security review** of the same diff: new routes behind auth, input from the browser, the model, the web or uploaded files treated as untrusted, nothing secret in the diff (the repository is public).
3. **Documentation**: `README.md` for what the user sees and has to set up, this file for how it works and the rules that keep it working.

Changes that only touch documentation do not need the two reviews. CI (type-check, lint, tests, build) and CodeQL run on every pull request and are in addition to the reviews, not instead of them.

`GEMINI.md` is a link to this file.

### 1. Logging
**Strictly Enforced**: High-quality logging is essential for debugging this multi-service architecture.
- **Server-Side**: NEVER use `console.log`, `console.error`, or `console.warn`.
  - **ALWAYS** use the `Logger` class from `@/lib/logger`.
  - usage: `Logger.info('Context', 'Message', { metadata })`
- **Client-Side**: Use `Logger` where possible. Minimal `console` usage is permitted only for temporary debugging but should be cleaned up.
- **Specialized Methods**:
  - `Logger.llm()`: For all input/output to Ollama.
  - `Logger.comfy()`: For ComfyUI workflow events.
  - `Logger.db()`: For critical database operations.

### 2. Database & Schema
- **ORM**: Drizzle ORM is used for all database interactions.
- **Schema File**: `src/lib/db/schema.ts` defines the structure.
- **Changes**:
  1. Modify `src/lib/db/schema.ts`.
  2. Run `npx drizzle-kit migrate` or `npx drizzle-kit push` (for dev prototyping).
- **Core Tables**:
  - `characters`, `personas`, `chat_sessions`, `chat_messages` (Chat Loop)
  - `voices` (TTS)
  - `lorebooks`, `lorebook_entries` (World Info)
  - `memories` (Legacy/Staging for Hindsight)

### 6. Memory & Context Architecture
- **Prompt assembly** lives in `src/lib/context-manager.ts` (`buildChatMessages`) and is orchestrated by `src/services/chat-pipeline.ts`. Routes under `src/app/api/chat/` are thin wrappers.
  - Prompts are sent to Ollama's `/api/chat` as messages so the model's own template applies. Never hand-build model-specific tokens.
  - `num_ctx` (`OLLAMA_NUM_CTX`) is sent on **every** request. Without it Ollama silently truncates the prompt to its small default.
  - **Where the model runs** (`src/services/model-placement.ts`): Ollama places a model when it loads it, from the VRAM free at that moment, and never revisits it. A chat model loaded while the card was held (ComfyUI, the utility model, or its own previous copy during a reload) sits on the CPU until it is unloaded. `restoreChatModel` reads `/api/ps` (`size_vram / size`), and below 90% unloads the model, **waits until it is gone from `/api/ps`**, and warms it again. It runs once a minute (`startPlacementWatch`, only when the chat is quiet), after `releaseComfyMemory`, and at the start of `streamReply` (`messageWaiting`). It never unloads while Ollama is answering something (`generationsInFlight` in `llm-service.ts` counts requests made through `post`; every new way of calling Ollama for a generation must go through it), and an unload Ollama puts off is not counted as a try. One check runs at a time and later callers share its result; `chatBusy` is true meanwhile, so reminders and maintenance wait. A reload that does not help is retried after 30 minutes (at once when ComfyUI has just released memory), three times at most. A request with a different `num_ctx` makes Ollama reload the model and can cause exactly this, so scripts and tests against the live Ollama must use `OLLAMA_NUM_CTX`.
  - Layout: stable system prompt (character, persona, always-on lore, relationship profile, diary, summary) → history window → a per-turn system block (date/time, recalled memories, triggered lore, past excerpts) just before the latest message. Keeping the volatile part late lets Ollama reuse its prompt cache.
- **Reply length**: `num_predict` and `trimLength` come from the browser's settings (`settings-store.ts`, defaults in `src/lib/reply-limits.ts`: 600 tokens, 2,400 characters; calls use their own in `call-speech.ts`). They are ceilings, and the prompt is what keeps replies short. At 200 tokens replies were cut mid-list. `num_predict` is also subtracted from the history budget in `buildChatMessages`. The settings store is versioned (`persist` `version` + `migrate`): change a default that existing browsers should pick up by adding a migration, as `raiseOldReplyLimits` does.
- **Messages are never deleted to save context.** `chat_sessions.context_start_message_id` marks where the verbatim window starts; messages before it are folded into the rolling `summary` (`summarized_up_to_message_id`).
- **How big a prompt is** is estimated from its length (`estimateTokens`), and the history window is cut on that estimate. The fixed figure of 3.2 characters per token was about a third too high for this chat (measured: 4.1 to 4.4), so prompts never passed 5,800 of 8,192 tokens. `measuredCharsPerToken` (`chat-pipeline.ts`) now reads the token counts Ollama reported for the model's last 20 replies (`promptTokens` in `chat_messages.prompt_used`) and `charsPerTokenFrom` (`context-manager.ts`) takes the densest of them less 7%. It returns to 3.2 with fewer than five measurements, when one of them filled the window, or when a count is implausibly low. `fitToWindow` (room for web findings) stays on 3.2 on purpose: text from the web is denser. An estimate that comes out low means Ollama silently drops the oldest messages, so keep the margins.
- **Layers**:
  - Relationship profile (`relationship_profiles`, `profile-service.ts`): always in context, rewritten by the utility model every 3 user turns, user-editable. Each of its three sections (about the user, relationship, open threads) has its own size limit (`profile-sections.ts`); a section that outgrows it is shortened by the utility model and then cut, so a long list of facts cannot push the open threads out.
  - Diary (`diary_entries`, `diary-service.ts`): one entry per finished conversation sitting (quiet for 3h), last 3 in context. Entries belong to the character, not to a persona; the relationship profile is per character and persona.
  - Hindsight (`memory-service.ts`): `retainTranscript` sends each slice of conversation exactly once (`last_retained_message_id`); `recallForContext` injects only the top few results.
    - **What is stored is a digest, not the transcript** (`src/services/memory-digest.ts`, `retainSlice` in `chat-pipeline.ts`; `MEMORY_DIGEST=false` sends the transcript as before). Hindsight's fact extraction runs on the small utility model and itemises every line whatever its retain mission says (measured: one round of 20 Questions became 29 facts). So the chat model first answers, in a JSON schema, what is worth remembering a month from now: `people`, `plans`, `changes` (lists of sentences) and `pastime` (one sentence for a game or scene). The sentences are what Hindsight gets, under the same document id. Keep the schema: asked for free text, the same model swung between retelling the conversation and answering "nothing" for a stretch that held a dinner plan.
    - The prompt asks for **particulars in the words that were used** for desires, fantasies, limits and rules, and says nothing is too explicit to note. Without that the notes came out clinical ("discussed his fantasies"), which read as censoring. The one-sentence limit is for games and scenes only. Checked: Hindsight's small model stores explicit notes unchanged.
    - An empty digest stores nothing and still moves the mark on (`retainNewMessages`); a model failure or unreadable answer leaves the mark, so the slice is tried again. A slice past 40 messages whose digest still fails is stored as the raw transcript instead of being dropped.
    - The transcript given to the model has a date line (`[Monday, December 28, 2026]`) above the first message and wherever the day changes, because a slice often spans days and the model is told to write "tonight" as a date. It is also shown the three messages before the slice (`<earlier>`, not to be noted): a slice ends on the user's message, so the reply to it opens the next slice.
    - Angle brackets are removed from the transcript and tags are defused in the notes (`defuseTags`): the text of a sent picture must not be able to close the quoted block, and a note comes back into prompts through recall.
    - `scripts/manage-memories.ts reprocess` does **not** use the digest; it still stores raw transcript windows.
    - The digest uses the **chat** model at the chat's own `num_ctx` (it is the model in memory when maintenance starts; another context size would make Ollama reload it) and runs before the utility-model work.
  - Memory editor (`MemoryEditor.tsx`, `GET /api/memories?view=groups`): Hindsight deletes per **document** (one retained slice), so the editor lists documents, each with **all** its memories (`memoryService.listGroups` / `groupOf`), never a page of single memories: grouping a page of ten hid the rest of a document and deleting removed memories that were not on screen. A group is only offered for deletion when it is `complete`, and the delete request (`mode=document`, required) carries the ids of the memories that were on screen: the route reads the group again and answers 409 without deleting when it holds anything else by then. Hindsight 0.2.1 ignores the `document_id` filter and names the document only in `chunk_id`; `groupOf` handles both. A failing Hindsight is a 502 from the groups view, never an empty list. One memory is taken out with `PATCH .../memories/{id}` `state: invalidated` (`setMemoryRemoved`, reversible, Hindsight 1.3 only). Ids from the browser go into the path of a request to Hindsight: check them with `validMemoryRef` and `encodeURIComponent` them.
  - Past excerpts (`excerpt-service.ts`): SQLite FTS5 over `chat_messages`.
- **Streaming**: chat endpoints return NDJSON (`user` / `token` / `done` / `error` events, plus `reset` and `search` when a web search runs, and `reminders` after `done` in a call); pass `stream: false` for a plain JSON response. Client helper: `src/lib/stream-client.ts`.
- **Schema changes**: edit `src/lib/db/schema.ts` AND add an idempotent step to `ensureSchema()` in `src/lib/db/index.ts` (additive only).
- **Reprocessing**: `scripts/manage-memories.ts reprocess` regenerates Hindsight memories from stored chat sessions using original timestamps.
- **Backups**: `scripts/backup.sh` includes a `pg_dump` of the Hindsight database (`hindsight.pgdump`).
- **Media files and cleanup**: two things delete unreferenced files, and both decide by looking in the database: `src/lib/storage-cleanup.ts` (in the app, after `CLEANUP_AFTER_DAYS`) and `scripts/cleanup_orphans.js` (nightly, after one hour). **A new feature that stores files must name them in a table both of these read**, or the files disappear overnight. Look pictures (`character_looks.file_path`) were lost this way once.

### 8. Pictures sent by the user
- Off unless `OLLAMA_VISION_MODEL` is set. Upload: `POST /api/chat/pictures` (stores `public/imagen-cache/sent_*.{jpg,png,webp}`, checks the file's first bytes, ignores its name). The address is then sent with the message as `pictures: [...]` to `/api/chat`.
- The chat route saves the message at once, has `llmService.describePicture` describe each picture (on the CPU by default), and rewrites the message. A sent picture is stored in the message text as `![description](/api/avatars/sent_...)`.
- **The alt text is the description, and it is the only thing the chat model gets**: `cleanMessageContent` turns it into `[Sent a picture. It shows: ...]` via `sentPicturesAsText` (`src/lib/sent-pictures.ts`). Never send the image itself to the chat model.
- Because the address is in the message text, both cleanups see the file as in use.
- Stream event: `viewing` while pictures are being described.

### 10. Idle loops
- `IdleLoops.tsx` plays the loops of **one look** end to end with two stacked players (loops of one look start and end on the same picture; loops of different looks do not, so `idleClipsByLook` in `src/lib/idle-clips.ts` never mixes them). `CallMode` uses it as the backdrop of a call; `IdlePanel.tsx` uses it in the slide-out panel of the chat page.
- `IdlePanel` renders nothing and loads no video on a screen under 1024 px, for a character without switched-on idle loops, and during a call. Closed, its players are unmounted. Open/closed is in `localStorage` (`idle-panel-open`), the look per character (`idle-panel-look-<id>`).

### 11. Rewriting a draft
- The button in the chat box sends what is typed to `POST /api/chat/impersonate` with `draft`; without `draft` that route invents the persona's next message as before. Nothing is saved either way.
- **The model is asked as an editor, outside the roleplay** (`rewritePrompt` in `src/lib/rewrite-draft.ts`): the persona's description (and its linked character card), the last 8 messages cut short, the draft, and a JSON schema for the answer. Tried first with the roleplay prompt and an instruction at the end, Cydonia ignored the draft and wrote the persona's next scene. Measured with the editor prompt: the meaning is kept, a two-word draft comes back unchanged, 1 to 2 seconds.
- It runs on the chat model at the chat's own `num_ctx` (`getContextLimit`, so Ollama does not reload it) and calls `noteChatActivity`. The next chat message pays for the prompt cache it displaced.
- An answer that cannot be read, or that is far longer than the draft (`readRewrite`), returns the draft with `rewritten: false` and the page says so. The box is read-only while a rewrite runs and the result is dropped if another chat was opened meanwhile. The text typed by the user is never lost to a rewrite.
- The draft keeps its angle brackets (`<3`); the persona text and the quoted messages lose theirs and are put on one line each, so they cannot close a block or pass for another speaker.

### 12. Meetings (two characters in one scene)
- A meeting is a `chat_sessions` row with `kind = 'meeting'`: `participants` (JSON array of character ids, exactly two for now; `character_id` is the first), `scenario`, `user_present`. Its lines are ordinary `chat_messages` rows, with `character_id` (who said it) and `direction`. That is why editing, swipes, deleting from a line, cached audio and both file cleanups work without any code of their own.
- **A meeting is not a chat, and every query for "this character's chats" must say so** (`kind = 'chat'`): the chat list, the last-seen gap, past excerpts, reminder delivery (a reminder must never be written into a meeting), the character list's last interaction, `manage-memories.ts`. `/api/chat`, `/api/chat/regenerate`, `/api/chat/impersonate`, `/api/chats/[id]/reflect` and `PATCH /api/chats/[id]` refuse a meeting; that PATCH also passes on only the fields the chat page sets. A new query on `chat_sessions` by character has to decide which it means.
- **The two characters never share a prompt** (`buildMeetingMessages` in `src/lib/meeting-context.ts`, fed by `meetingService.prepare`). For each line the speaker gets their own card, system prompt, lorebooks, relationship notes, diary, recalled memories and excerpts of their own chats; of the other character only `appearance`. What one knows reaches the other only by being said. The character's own `scenario` is left out: the meeting's scenario replaces it. A persona linked to a character card is described by that card, **unless the card is one of the two in the scene**: that is refused when the meeting is made and checked again in `prepare`, because the link can be added later.
- In the transcript the speaker's own lines are the model's (`assistant`) and everyone else's are the `user` turn with the name in front; neighbours of the same kind are joined, and a stand-in line is added when the transcript would otherwise start or end on the speaker's own line (chat templates expect alternation). The per-turn block (date, memories, lore, direction) sits just before the last thing said, as in a chat. Names are put on one line and trimmed (`oneLine`) wherever they go into a prompt.
- Pictures: the others "see" a picture as its description (`heardText`): the text a generated picture was made from, or what the vision model saw in one the user sent. The speaker's own pictures are dropped from their own lines, as in a chat. The page shows only pictures this app serves (`isOwnPicture` in `src/lib/own-picture.ts`, an allow-list: "starts with one `/`" let `/\host/...` through, which a browser reads as another site).
- `POST /api/meetings/[id]/turn` writes one line: `speakerId`, optional `say` (+ `pictures`; refused when the user is not in the scene; counts as `userWrote` for both characters), optional `direction` (one line, never spoken, stored on the line and reused when it is regenerated; it goes last in the per-turn block **and** in parentheses under the last thing said, prompt only: anywhere else the model carried on with the conversation and ignored it, measured 0 of 5 against 5 of 5), or `regenerate` (a message id). One line at a time per meeting (`meetingService.begin`/`end`, taken before the transcript is read, 409 otherwise). An empty reply is an error and saves nothing. The stop sequences are the other speakers' names, whole and first.
- The route awaits the immediate part of `runMaintenance` (window and rolling summary) before it sends `done`: in "Let them talk" the next line is asked for at once and must not be written while the utility model summarises. That loop is in the page, not on the server (closing the page ends it), and it waits for a picture to finish before the next line, since both use the graphics card.
- Web search is per meeting (`chat_sessions.web_search`, off by default, a checkbox when the meeting is made and in its *Scene* panel) and needs `WEB_SEARCH=true` on the server as well. It is the chat's own path: `streamReply` watches for the tag, and the findings ride on the last thing said in the speaker's prompt only, never in the transcript, so the other character gets what was said and not what was found. The instruction is worded for a scene (`meetingSearchInstruction`); the late reminder keeps the `[Tools] ... [SEARCH:` form that `withoutSearchReminders` removes. A tag in anyone else's line is stripped by `heardText`.
- No reminders are set from a meeting.
- **Each character has their own marks** in `chat_sessions.character_marks` (`{"<id>": {"retained": n, "diary": n}}`, `markOf` / `chatService.setCharacterMark`, rewound by `deleteMessageFrom`); the session's single marks are not used for these two. Read off the diary entries instead, a deleted entry was written again.
- **Memory afterwards** (`src/services/meeting-memory.ts`, from `runDeferredMaintenance`): the new lines are digested once from each character's side (`meetingDigestPrompt`, same JSON schema as a chat's digest) and stored in that character's own Hindsight bank. Both digests are written first (chat model), then stored (Hindsight uses the utility model). The relationship notes about the user are not updated from a meeting, and there is no periodic reflection.
- Diary: `diaryService.catchUp` also looks at the meetings a character is in and writes that character's own entry; the hourly sweep lists meeting participants too.
- The scene page (`src/app/meet/[id]/page.tsx`) follows the chat page: actions in the top right corner of a line (shown on hover on a wide screen), versions and *Regenerate* along the bottom, *View Prompt* opening `PromptLog` (`src/components/PromptLog.tsx`, shared with the chat page; it reads the `breakdown` stored in `prompt_used`), and the eye / regenerate buttons on a generated picture. Unlike a chat, any line can be written again, not only the last. Deleting asks in a pop-up (`ConfirmDialog`), never `confirm()`. Everything that changes a line after a wait (`replaceInLine`) first checks that the line still holds the text it is replacing; `processingImages` holds one entry per line being painted or repainted, and "Let them talk" waits while it is not empty.
- Deleting a character deletes the meetings it is in. Deleting a meeting does not take back what either character already remembers of it.

### 9. Reminders and notifications
- Tables: `reminders` (one persona each; `kind` is `fixed` (weekdays + time of day) or `once`; `next_due_at` is what the scheduler reads), `reminder_runs` (one row per message sent: `message_id`, `done_at`), `push_subscriptions` (one per device), and `characters.can_reach_out` (off by default; nothing is ever sent for a character without it).
- `reminderService.tick()` (`src/services/reminder-service.ts`) runs once a minute from `instrumentation.ts` and sends **at most one** due reminder. It returns without sending inside quiet hours (`settings` key `quiet_hours`), while a chat request arrived in the last 90 seconds or maintenance is running (`chatBusy` in `chat-pipeline.ts`), and it skips a reminder that is more than a day late. Missed turns collapse into one message because `next_due_at` is always recomputed from now.
- All schedule arithmetic is in `src/lib/reminder-schedule.ts`: pure functions in the server's local time that take `now` as an argument. Tests drive time with `vi.setSystemTime` and `tick(now)`.
- The message is generated with the normal prompt: `prepareContext({ reachOut })` puts the note from `reachOutNote()` in the per-turn block and leaves out the picture instruction. It is saved as an ordinary assistant message in the most recent session of that character and persona; what makes it a reminder is its `reminder_runs` row, which `GET /api/chats/[id]` returns as `reminderRuns`.
- Push: `src/services/push-service.ts` uses `web-push`. The signing keys are created on first use and kept in `settings` (`push_keys`). **`allowedEndpoint` limits subscriptions to the real push services**, because the server posts to that address. A device answering 404/410 is forgotten.
- Service worker: `public/push-sw.js` is hand-written and loaded by the generated worker (`importScripts` in `next.config.ts`); it must stay in `PUBLIC_PATHS` in `middleware.ts`. It shows the notification, posts `mellowcake-push` / `mellowcake-open` to open pages (the chat page reloads its messages), and calls `POST /api/reminders/runs/[id]` for the Done button.
- Reminders from a chat: **the chat model is not asked to write a tag** (measured: Cydonia forgot it in about half of the replies while saying "done" in character, and invented times). The system prompt only says that reminders exist and lists them (`reminderToolInstruction` in `context-manager.ts`, from `keptReminders` in `reminder-prompt.ts`). After the reply is saved, `reminderService.fromChatTurn` runs when `mentionsReminder(userText, reply)` (`src/lib/reminder-when.ts`) is true: `detect` appends an out-of-character question to the same prompt (so the prompt cache is reused, ~1-2 s) and forces the answer into a JSON schema (`format`) `{set: [{when, what}], untimed: [], stop: []}`; `parseWhen` reads `when` in code and refuses anything vague; `apply` writes the rows (`created_by = 'chat'`, `source_message_id`), skips duplicates, pauses on stop only when exactly one reminder matches (`stopped_message_id`), and returns the notes shown under the message. `plainStopRequest` covers "stop reminding me about X" when the model does not report it. When the reply itself says a reminder was set (`claimsReminderSet`) and `detect` reports nothing, it is asked once more (temperature 0.5; measured on a muddled call turn: 2 empty answers in 10); if that is empty too and the reply does not name a reminder already kept, the note is `claimed` ("said a reminder was set, but nothing was"). What the model reported is logged for every checked turn. Notes for `set` and `stopped` are rebuilt from those two columns when a chat is opened (`notesForSession`); the other notes exist only in the `done` event. Not offered to characters without `can_reach_out`. In a voice call it works the same, with two differences: the reply is being spoken as it streams, so the route emits `done` first and the notes afterwards in a `reminders` event (`CallMode` handles `done` inside the stream callback for that reason and shows the note on the call screen), and the call instruction asks the character to say the day and time back. `fromChatTurn` never throws.
- Check-ins are two more kinds of `reminders` row (`isCheckIn` in `reminder-schedule.ts`): `loose` (`per_day` times between `time` and `until`; the day's hours are cut into that many parts and `nextDue` picks a random moment in the next unused part) and `silence` (`hours` after the user's last message). Differences from reminders, all in `reminderService`:
  - `reminders.unanswered` counts check-ins sent since the user last wrote, for every check-in of that character and persona together. `nextDue(schedule, after, { unanswered, usedAt })` skips 2^n - 1 parts (loose) or waits hours x 2^n (silence) and returns null at `MAX_UNANSWERED` (3): the row then waits (`waiting` in the list).
  - `userWrote(characterId, personaId)` is called by the chat route for every real user message: it zeroes `unanswered`, restarts the silence clock, revives waiting rows and moves a loose check-in on if it was due within the hour.
  - Before writing, `passes()` asks the model with a JSON schema (`availability`, `send`, `reason`) whether this moment falls in a time the user said they are busy or away. A pass stores a `reminder_runs` row with `passed_reason` and no message, and does not count as unanswered. Unreadable answer = send.
  - A check-in more than 30 minutes late (quiet hours, server off) is re-planned, not sent; if the model cannot write it, it is skipped (no plain-text fallback). No `runId` in the push payload and no Done button.
  - From a chat they arrive in the `checkins` list of `detect` (`how`: "2 times a day" / "after 6 hours quiet", read by `parseWhen`), only when the user asked.

- **What a chat turn may change** (rules from the security review; keep them):
  - `detect` is given `built.messages`, the prompt as it was *before* a web search, never the prompt with search results in it.
  - `apply` sets only what the user or the reply named (`said`), stops only a reminder the user named (`userText`) and that shares at least half of the named words, and a check-in only when the user's own message asked. On regenerate, `userText` has picture descriptions stripped, the message before the reply must be the user's, and a reply that already set or stopped something does not do it again (`regenerated`).
  - A sent one-off (`kind = 'once'`, `next_due_at` null) is history: it does not count toward the cap and cannot be stopped.
- Lead time: a `fixed` or `once` reminder can go out before the time it is for (`reminders.lead_minutes`, null = 0; `Schedule.lead`, left out when 0). `next_due_at` is always the moment of **sending**; `eventTime(schedule, due)` gives the time the user named, and `reachOutNote` tells the character both. `nextDue` does the arithmetic: a one-off with less time left than its lead goes out at the time itself; a repeating one takes the first turn whose sending moment is still ahead, so a late tick cannot send the same turn twice. `deliver` sets a one-off's `next_due_at` to null after sending (asking `nextDue` again would return the event time and send it twice). The default (`settings` key `reminder_lead`, 15, `PUT /api/reminders/lead`) is applied when a one-off is **created** without a lead (`POST /api/reminders`, and `apply` for a chat); rows that exist keep what they have. From a chat: `detect` returns `notify` next to `when` (the time the message should arrive, next to the time of the thing), and `gapBefore` turns the two into a lead; it counts only when the user or the reply said so in words (`SAID_AHEAD`). Do not ask the model for a number of minutes: measured, Cydonia then moved `when` forward *and* gave the minutes, so the notice was applied twice. When notice was asked for and only one time comes back, the model has already worked out the earlier time, so no default is added on top. "Asked for" here is `askedForNotice`: an amount of time ahead or a heads-up in so many words, not any "before" or "early" in the two messages (a reply ending "talk to me before 2 PM" once left a reminder without its lead). "Sharp" / "not early" (`SAID_EXACT`) means no lead; "in 2 hours" (`isRelative`) and repeating reminders get none by default. Asking again with a different notice changes the reminder that is there. A one-off that has been sent stays finished when it is edited, paused or resumed (`sentOnce`); only a new time or lead starts it again.
- `tick` catches a throwing `deliver` and moves that row on (a one-off is retried every 10 minutes for an hour), so one bad row cannot block the queue or resend every minute. `deliver` gives up with `'busy'` if a chat request arrived while the message was being written (`lastChatActivity`). Deleting a persona deletes its reminders.

### 7. Web Search
- Off unless `WEB_SEARCH=true`. The system prompt then tells the model to write `[SEARCH: query]` instead of a reply (`webSearchInstruction` in `context-manager.ts`).
- `streamReply` in `chat-pipeline.ts` watches the stream for the tag (`src/lib/search-tag.ts`), stops the generation, runs `research()` (`src/services/web-search.ts`), appends the findings to the last message of that one prompt and generates again. One search per reply.
- Providers: Brave (`BRAVE_API_KEY`) first, the local SearXNG (`SEARCH_URL`) as fallback.
- **All fetching of outside pages goes through `fetchPublicPage` in `src/lib/safe-fetch.ts`** (https only, public addresses only, checked at connect time and on redirects). Never fetch a URL that came from a search result or a model with plain `fetch`.
- Text from the web is untrusted: it is passed through `defuseTags` so it cannot trigger `[SEARCH:` or `[GENERATE_IMAGE:`, and is labelled as reference material in the prompt.
- Findings are never saved to the history. Sources are stored in `chat_messages.sources`, a JSON array with one item per swipe.


### 3. Coding Standards
- **Components**:
  - Default to **Server Components**.
  - Use `"use client"` only when interactivity (hooks, event listeners) is required.
- **Styling**:
  - Use **Tailwind CSS v4** classes. Avoid custom CSS files unless absolutely necessary for complex animations.
- **State**:
  - Use **Zustand** for global client-side state (e.g., settings, active UI states).
- **Type Safety**:
  - Strict TypeScript usage. Avoid `any`. Define interfaces for all component props and API responses.

### 4. Application Architecture
- **Chat Loop**: The core loop involves fetching chat history -> assembling context (System Prompt + Lore + Hindsight Memory) -> sending to Ollama -> streaming response -> generating TTS/Images in background (optional).
- **Service Isolation**: The Next.js app acts as the orchestrator.
  - **Ollama**: External service.
  - **Hindsight**: Memory Service (port 8888).
  - **F5-TTS**: External Python service (port 8000).
  - **ComfyUI**: External service (port 8188). A second instance for video only can be set with `COMFY_VIDEO_URL`.
  - **SearXNG**: Optional Docker container (port 8890), with the Brave Search API in front of it when a key is set.
  - The app and all local services listen on 127.0.0.1 only; outside access is through the Cloudflare tunnel.
  - Code interacting with these services must handle timeouts and connection failures gracefully.

### 5. File & Directory naming
- **React Components**: PascalCase (e.g., `ChatWindow.tsx`).
- **Utilities/Functions**: camelCase (e.g., `formatDate.ts`).
- **Directories**: kebab-case (e.g., `src/components/chat-ui`).
