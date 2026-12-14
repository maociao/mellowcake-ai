# Mellowcake AI - Project Context & Rules

## Project Overview
Mellowcake AI is a sophisticated AI character chat application built as a Progressive Web App (PWA). It integrates:
- **LLM**: Ollama for character roleplay.
- **Memory**: **Hindsight** (Graph+Vector) for persistent, human-like memory.
- **Voice**: F5-TTS for high-quality speech synthesis (configured for AMD ROCm, adaptable for others).
- **Visuals**: ComfyUI for generating character images and videos dynamically.
- **World Building**: A Lorebook system for context-aware injections.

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
- `hindsight_service/`: Hindsight memory engine (FastAPI).
- `drizzle/`: Database migration files.
- `scripts/`: Utilities (`migrate-memories.ts`, `manage-memories.ts`, `sync-banks.ts`).
- `tts_service/`: Python-based F5-TTS server.

## Development Rules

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
  - Layout: stable system prompt (character, persona, always-on lore, relationship profile, diary, summary) → history window → a per-turn system block (date/time, recalled memories, triggered lore, past excerpts) just before the latest message. Keeping the volatile part late lets Ollama reuse its prompt cache.
- **Messages are never deleted to save context.** `chat_sessions.context_start_message_id` marks where the verbatim window starts; messages before it are folded into the rolling `summary` (`summarized_up_to_message_id`).
- **Layers**:
  - Relationship profile (`relationship_profiles`, `profile-service.ts`): always in context, rewritten by the utility model every 3 user turns, user-editable.
  - Diary (`diary_entries`, `diary-service.ts`): one entry per finished conversation sitting (quiet for 3h), last 3 in context.
  - Hindsight (`memory-service.ts`): `retainTranscript` sends each slice of conversation exactly once (`last_retained_message_id`); `recallForContext` injects only the top few results.
  - Past excerpts (`excerpt-service.ts`): SQLite FTS5 over `chat_messages`.
- **Streaming**: chat endpoints return NDJSON (`token` / `done` / `error` events); pass `stream: false` for a plain JSON response. Client helper: `src/lib/stream-client.ts`.
- **Schema changes**: edit `src/lib/db/schema.ts` AND add an idempotent step to `ensureSchema()` in `src/lib/db/index.ts` (additive only).
- **Reprocessing**: `scripts/manage-memories.ts reprocess` regenerates Hindsight memories from stored chat sessions using original timestamps.
- **Backups**: `scripts/backup.sh` includes a `pg_dump` of the Hindsight database (`hindsight.pgdump`).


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
  - **ComfyUI**: External service (port 8188).
  - Code interacting with these services must handle timeouts and connection failures gracefully.

### 5. File & Directory naming
- **React Components**: PascalCase (e.g., `ChatWindow.tsx`).
- **Utilities/Functions**: camelCase (e.g., `formatDate.ts`).
- **Directories**: kebab-case (e.g., `src/components/chat-ui`).
