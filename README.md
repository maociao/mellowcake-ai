# Mellowcake AI

Mellowcake AI is a comprehensive AI character chat application featuring persistent memory, dynamic personas, and rich media integration. It combines advanced Large Language Models (LLM), Text-to-Speech (TTS), and Image/Video generation into a unified, responsive Progressive Web App (PWA).

## Why Mellowcake AI?

Experience the best in character chat (comparable to CharacterAI and others) with one critical difference: **You own it.**

- **🔒 Completely Private**: Your conversations, characters, and data stay on your hardware. No third-party servers, no data mining.
- **🚫 Censorship-Free**: Run any model you want via Ollama. No filters (unless you add them), no "I can't answer that," and no restricted topics.
- **🏠 Own Your Experience**: Hosted locally or on your own private cloud. You control the uptime, the updates, and the features.
- **✨ Premium Experience**: A polished, "wow-factor" UI that doesn't feel like a science experiment, supporting rich media, voice, and even video generation.

## Features

- **Character Chat**: Interactive chat with AI characters using **Ollama** as the backend.
- **Persistent Memory**: A layered memory system so characters stay consistent over months:
  - **Relationship profile** – always-in-context notes about you and the relationship, updated automatically and editable in the character's Memories tab.
  - **Diary** – the character writes a short entry about each conversation; recent entries are part of every prompt, whichever persona you chat as. Entries are written by an hourly check once a conversation of at least six messages has been quiet for three hours, so they do not appear right away.
  - **Fact recall** – **Hindsight**, a graph-based memory engine, supplies the few most relevant memories each turn. What goes into it is decided by the chat model: once a stretch of conversation has been quiet for two minutes it notes what is worth remembering a month from now (lasting facts about either of you, plans with their dates, decisions and changes between you, and one sentence for a game or scene), and only those notes are stored. A stretch with nothing worth keeping stores nothing. Memories can be read and deleted, one stretch of conversation at a time, in the memory editor.
  - **Verbatim recall** – full-text search quotes matching moments from old chats. Messages are never deleted; older ones are folded into a rolling summary.
  - **Memory editor** – in the character settings, Memories tab. It shows memories in groups, one per stretch of conversation, each group whole. A group is deleted whole, after a confirmation that lists everything in it; a single memory can be removed with the ✕ beside it and put back with Undo (single removal needs Hindsight 1.3). A search shows the whole group of every hit, with the hits marked.
  - **Time awareness** – the character knows today's date and how long it has been since you last talked.
- **Reminders and Notifications**: A character you allow can keep reminders for you ("squats every weekday at 7:30") and write to you when one is due. The message lands in your chat and arrives as a push notification on your phone or desktop, with a Done button.
- **Streaming Replies**: Responses appear as they are generated.
- **Pass Your Turn**: With the message box empty, the send button becomes a pass button and the character continues by itself, picking up where its last message stopped. The continuation is an ordinary message, so regenerate, swipes and voice work on it.
- **Any Ollama Model**: Prompts are sent as chat messages, so the model's own template is applied (Llama 3, Mistral, ChatML, Gemma...).
- **Dynamic Personas**: Create and manage user personas that can be linked to specific characters for tailored interactions.
- **Lorebook System**: Advanced world-building with "Lore" entries that can be injected into prompts based on context.
- **Image Generation**: Avatars and in-chat images through **ComfyUI** workflows, with an automatic face detail pass. The character can decide to send a picture on its own.
- **Web Search** (optional, off by default): A character can look things up on the internet, either because you asked or because it needs a fact it does not have (news, weather, prices, schedules...). It searches through the **Brave Search API** or a private **SearXNG** instance on your machine, reads the top pages, and answers in its own voice with the sources listed under the reply. Works in chat and in calls.
- **Send Pictures** (optional): Attach a picture from the message box, paste one, or on a phone take a photo or pick one from the gallery. A small vision model describes the picture once and the character reads that description, so it works with any chat model and costs about as much context as a long sentence. Tap a sent picture to see it large together with what the character was told it shows.
- **Reply length**: Replies are asked to be short and conversational, and to take more room when the moment needs it. Two settings (gear icon) are ceilings against a reply that runs away, not lengths to aim for: *Max Tokens* (600 by default) and *Trim Length* (2,400 characters). A reply that reaches one is cut back to its last complete sentence, so raise them if replies end mid-thought. The settings are kept per browser.
- **Call Mode**: A hands-free voice call with a character. The phone button in the message box opens it; you talk, and after a few seconds of silence what you said is transcribed and answered aloud, sentence by sentence. Speech recognition (**Whisper**) runs on the server's CPU, so it takes no GPU memory. During a call there are no pictures, replies are spoken and usually short (longer when you ask for something that needs it, such as an explanation or a story), and memory capture waits until you hang up. The call is saved in the chat, marked with a small phone label; brief actions the character writes are kept in the history but not read aloud. Needs microphone access, which browsers only allow over https (or on localhost).
- **Rewrite before sending**: The sparkle button at the left of the message box, above your persona's picture, rewords what you have typed so it reads the way your persona talks in that chat. It keeps what you said and adds nothing; it also tidies spelling and punctuation. The result replaces your text in the box and nothing is sent until you send it. The same button then puts your own wording back, until you edit the text. It uses the chat model and takes a second or two.
- **Meetings**: Two characters in one scene (*Meetings* on the start page). You pick the two, who you are, and describe the scene; you are either in it or only watching. Each character comes with their own memories of you, their own notes and diary, and sees of the other only what they look like, so one learns what the other knows about you only when it is said. You decide who speaks next and can type a line of your own (*Say*) or a direction nobody in the scene hears (*Direct*, for example "asks how they met"); *Let them talk* has them take turns for a number of lines and stops when you tell it to. Lines can be edited, rewritten, deleted and read aloud in each character's own voice, and a picture one of them makes or you send is described to the others. A meeting can allow both characters to search the internet (a checkbox when you make it, and under *Scene* later; needs web search set up on the server). Afterwards each character keeps their own notes and diary entry of the meeting, which then come up in your ordinary chats with that character. A line takes about as long as the first reply of a chat, since the model switches sides for every line.
- **Idle video beside the chat**: On a wide screen (1024 px and up) a tab at the right edge of a chat slides out a panel that plays the character's idle loops, the same ones a call shows. *Next look* switches between looks. Whether the panel is open is remembered per browser. Characters without idle loops have no tab.
- **Text-to-Speech (TTS)**: High-quality, emotive speech generation using **F5-TTS**, optimized for AMD GPUs via **ROCm**.
- **Video Generation**: Create and manage character videos using **ComfyUI** workflows directly from the interface. Video can run on a second ComfyUI on another PC (`COMFY_VIDEO_URL`), so it does not compete with the chat model for the GPU.
- **Looks and Idle Loops**: A look is a full-body picture of a character in an outfit, scene and pose you describe, made from the avatar. From a look you generate short idle loops that play behind the chat and during calls; several loops play one after another with a soft fade. Looks can be regenerated or tweaked until a loop has been made from them, and loops can be extended.
- **Face Consistency**: Chat pictures use the character's avatar as a face reference (`COMFY_FACE_WEIGHT`), so the character looks like itself from picture to picture.
- **Self-Cleaning Storage**: Recordings and pictures that no message or character uses any more are removed after `CLEANUP_AFTER_DAYS` (default 7).
- **Progressive Web App (PWA)**: Installable on mobile and desktop devices with secure, persistent authentication.
- **Responsive Design**: Modern, "wow-factor" UI built with **Next.js 16**, **React 19**, and **Tailwind CSS v4**.

## System Requirements

**Note: This project is developed and tested primarily on AMD Hardware (Ryzen + Radeon).** It offers a first-class experience for AMD users often left behind by CUDA-exclusive projects.

- **GPU**: AMD Radeon RX 7000 Series recommended (Tested heavily on **RX 7900 XT** / **XTX**).
  - **VRAM**: **20GB+ recommended**. With an 8B chat model everything (chat LLM, TTS, image generation) fits at once. A 24B chat model fills most of a 20GB card, so the app shares the GPU instead: ComfyUI models are unloaded after each generation and background memory work waits until the chat is idle (see [GPU sharing](#gpu-sharing)).
  - *Minimum*: **16GB VRAM** with an 8B chat model, though you may experience slowdowns if running all services concurrently.
- **RAM**: 32GB+ System RAM.
- **OS**: Linux (Optimized for **ROCm 6.2**).
- **Driver**: AMDGPU / ROCm 6.2+.

*NVIDIA users can run this application but will need to manually adjust the `requirements.txt` and setup scripts to install the CUDA versions of PyTorch.*

## Prerequisites

Before setting up, ensure you have the following installed:

- **Node.js**: Version 20 or higher
- **Python**: Version 3.12 and [uv](https://docs.astral.sh/uv/) (for Hindsight)
- **Ollama**: For running LLMs (local or remote). Use a current release: old versions (0.3.x) cannot load recent GGUF models.
- **ComfyUI**: For image/video generation (running locally on port 8188 by default)

## Recommended Models

For the best experience (and to match the intended design), we recommend using the following models:

- **Chat LLM** (run via Ollama), pick one:
  - [L3-8B-Stheno-v3.2](https://huggingface.co/Sao10K/L3-8B-Stheno-v3.2) – fast (about 100 tokens/s on an RX 7900 XT), 8k context, leaves room for every other service.
  - [Cydonia-24B-v4.3](https://huggingface.co/TheDrummer/Cydonia-24B-v4.3-GGUF) (`hf.co/TheDrummer/Cydonia-24B-v4.3-GGUF:Q4_K_M`, 14GB) – noticeably better writing and memory use at about 35 tokens/s. Set `OLLAMA_NUM_CTX=8192` on a 20GB card; larger contexts spill onto the CPU and become very slow.
- **Utility & Memory LLM**: `llama3.1:8b`
  - *Why?* Summaries, the relationship profile, the diary and Hindsight fact extraction need a model that follows instructions; a plain instruct model does this more reliably than a roleplay finetune.
- **Memory Embeddings**: [BAAI/bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5)
  - *Why?* High performance, low resource usage, standard for RAG.
- **Memory Reranker**: [ms-marco-MiniLM-L-6-v2](https://huggingface.co/cross-encoder/ms-marco-MiniLM-L-6-v2)
  - *Why?* Efficiently sorts relevant memories for better context.
- **Text-to-Speech**: [F5-TTS](https://huggingface.co/SWivid/F5-TTS) (Base v1)
  - *Why?* State-of-the-art zero-shot voice cloning and emotive speech.
- **Image Generation**: [RealCartoon Realistic v17](https://prompthero.com/ai-models/realcartoon-realistic-download/v17) (Stable Diffusion 1.5)
  - *Why?* Consistent semi-realistic style in about 3GB of VRAM, so it can run next to the chat model. The workflows in `comfy_workflows/` need the **ComfyUI-Impact-Pack** and **ComfyUI-Inspire-Pack** custom nodes for the face detail pass.
- **Video Generation**: [Wan 2.2 Image2Video](https://huggingface.co/QuantStack/Wan2.2-I2V-A14B-GGUF)
  - *Why?* Capable of animating static character images into convincing loops.
- **Looks** (full-body pictures for idle loops): Qwen-Image-Edit 2511 as GGUF, set with `COMFY_LOOK_UNET`, `COMFY_LOOK_CLIP` and `COMFY_LOOK_VAE`; needs the **ComfyUI-GGUF** custom nodes.
- **Face reference for chat pictures**: the **IPAdapter Plus** custom nodes with the SD 1.5 "plus face" model.

## Installation

### 1. Clone the Repository

```bash
git clone https://github.com/maociao/mellowcake-ai.git
cd mellowcake-ai
```

### 2. Frontend Setup

Install Node.js dependencies:

```bash
npm install
```

### 3. Hindsight Memory Service Setup

The memory system runs as a separate Python service, [Hindsight](https://github.com/vectorize-io/hindsight). The repository does not contain its code. `hindsight_service/pyproject.toml` names the version (1.3.2) and `hindsight_service/uv.lock` pins every package it brings with it, so the install is the same everywhere:

```bash
cd hindsight_service
uv sync --frozen        # creates hindsight_service/.venv
```

Its settings are in `hindsight_service/hindsight.env`: its own database, `llama3.1:8b` for fact extraction, an instruction to keep lasting facts rather than play-by-play narration, and observation consolidation switched off (its prompts overflow Ollama's default context with small local models). To change one, put the line in `hindsight_service/hindsight.local.env`, which is not tracked.

**Updating Hindsight.** Dependabot watches both files: it proposes a pull request when Hindsight has a new release and when one of its packages has a security fix. After merging one, run `uv sync --frozen` again and restart the service (`sudo systemctl restart hindsight`). To change the version by hand, edit it in `pyproject.toml` and run `uv lock`. The files are locked for Linux and the CPU build of PyTorch.

### 4. Environment Configuration

Rename `.env.example` file to `.env.local` file in the root directory and configure the following variables:

```bash
# Authentication
AUTH_SECRET="your-secure-random-secret-key" # Used for signing JWTs
BASIC_AUTH_USER="admin"                     # Admin username
BASIC_AUTH_PASS="password"                  # Admin password

# Chat Configuration
OLLAMA_URL=http://127.0.0.1:11434
OLLAMA_CHAT_MODEL="fluffy/l3-8b-stheno-v3.2"
# OLLAMA_UTILITY_MODEL="llama3.1:8b"  # Optional: model for summaries, profile and diary (defaults to the chat model)
OLLAMA_NUM_CTX=12288                  # Context window requested from Ollama; capped at the model's own limit. Use 8192 for a 24B model on a 20GB card
# OLLAMA_KEEP_ALIVE=30m               # How long Ollama keeps a model loaded
# OLLAMA_USE_MMAP=false               # Leave off: memory-mapped model loads crawl when free RAM is short
# OLLAMA_KEEP_ON_GPU=false            # Do not reload the chat model when it has been pushed off the graphics card
# MAINTENANCE_IDLE_SECONDS=120        # Memory/profile/diary work waits until the chat is quiet this long (0 = right away)
# MEMORY_DIGEST=false                # Store the raw conversation in long-term memory instead of the chat model's notes on it
# PERIODIC_REFLECTION=false           # Also write a reflection into the lorebook every 13 turns

# Hindsight Configuration
HINDSIGHT_API_URL=http://localhost:8888   # the service's own settings are in hindsight_service/hindsight.env

# ComfyUI Configuration
COMFYUI_ROOT="../ComfyUI" # Absolute path or relative to project root
COMFY_URL=http://127.0.0.1:8188
COMFY_IMAGE_MODEL="realcartoonRealistic_v17.safetensors"
# COMFY_FREE_AFTER_GENERATION=true    # Unload ComfyUI models from VRAM after each image/video
# COMFY_FACE_WEIGHT=0.75              # How strongly the avatar steers the face in chat pictures (0 = off)

# ComfyUI Video Configuration (Wan 2.2)
# COMFY_VIDEO_URL=http://192.168.1.50:8188   # Optional: a second ComfyUI used only for video
COMFY_VIDEO_UNET_HIGH="Wan2.2-I2V-A14B-HighNoise-Q4_K_M.gguf"
COMFY_VIDEO_UNET_LOW="Wan2.2-I2V-A14B-LowNoise-Q4_K_M.gguf"
COMFY_VIDEO_VAE="wan_2.1_vae.safetensors"
COMFY_VIDEO_CLIP="umt5_xxl_fp8_e4m3fn_scaled.safetensors"

# Voice
# TTS_URL=http://localhost:8000      # F5-TTS service (also serves speech-to-text for call mode)
# CALL_TTS_STEPS=16                   # Voice sampling steps during a call (normal playback uses 32); fewer is faster

# Pictures sent in a chat (see "Sending Pictures" below)
# OLLAMA_VISION_MODEL="gemma3:4b"  # Empty = off
# VISION_ON_CPU=true                  # Keep the vision model off the GPU

# Web search (see "Web Search" below)
WEB_SEARCH=false
# BRAVE_API_KEY=                      # Optional: Brave is asked first, SearXNG is the fallback
# SEARCH_URL=http://127.0.0.1:8890    # The local SearXNG instance

# Storage
# CLEANUP_AFTER_DAYS=7                # Unused recordings and pictures are deleted after this many days (0 = never)

# Logging & Debugging
LOG_LEVEL=info
LOG_LLM_PROMPTS=false
LOG_COMFY_WORKFLOWS=false
```

`.env.example` lists every setting with a comment.

### 5. Database Setup

Initialize the SQLite database using Drizzle Kit:

```bash
npx drizzle-kit push
```

Later schema additions are applied automatically at startup (see `ensureSchema` in `src/lib/db/index.ts`), so upgrading an existing install only needs a rebuild and restart.

### 6. TTS Service Setup

The TTS service runs as a separate Python application using F5-TTS.

```bash
cd tts_service
./setup.sh
```

For call mode, also fetch the Whisper speech-to-text model (about 480 MB, once):

```bash
./download_whisper.sh
```

**Note:** The setup script installs PyTorch with ROCm support (AMD). If you are using NVIDIA, change the torch installation command in `tts_service/setup.sh` to use the appropriate CUDA version.

**Blank audio on AMD GPUs:** with ROCm, F5-TTS returns invalid (NaN) audio for certain clip lengths, which plays as silence. The service detects this and retries with the speed changed by a few percent, which changes the length; such a clip takes longer to generate but is not silent. The app never caches a blank clip and regenerates any it finds in `public/audio-cache`.

### 7. Web Search (optional)

Characters can search the internet through [SearXNG](https://docs.searxng.org/), a search front end that runs on your own machine in Docker and listens locally only.

```bash
bash scripts/setup-searxng.sh          # installs or updates it and starts it on 127.0.0.1:8890
```

Then set `WEB_SEARCH=true` in `.env.local`, rebuild and restart. Each browser can switch it off again under Settings > Web search.

With a [Brave Search API](https://brave.com/search/api/) key in `BRAVE_API_KEY`, Brave is asked first and SearXNG is only the fallback, for when Brave fails, is over its rate limit or quota, or finds nothing. Brave's results are steadier; SearXNG depends on public search engines that can start refusing it. Without a key only SearXNG is used.

How it works: the chat model writes `[SEARCH: query]` instead of a reply; the server runs the search, reads the first few result pages, and asks the model again with what was found. One search per reply.

Things to know:
- **This is the one feature that leaves your machine.** Search queries go to Brave under your key, or to public search engines through SearXNG without an account, and the result pages are fetched from your address. Queries are written by the model from the conversation, so they can contain things you said.
- Pages are only fetched over https from public internet addresses. Addresses on this machine or your home network are refused, also after a redirect.
- What comes back is treated as reference text, not as instructions, but a model can still be misled by what it reads. Check the listed sources when it matters.
- `SEARCH_CONTEXT_CHARS` is the room the findings take in the prompt (default 4000 characters, about 1,100 tokens). Older messages are left out of that one reply when the context window would overflow.

### 8. Sending Pictures (optional)

To let users send pictures to a character, install a vision model in Ollama and name it in `.env.local`:

```bash
ollama pull gemma3:4b
# .env.local
OLLAMA_VISION_MODEL="gemma3:4b"
```

Rebuild and restart; a paperclip then appears in the message box (and a camera button on phones and tablets).

How it works: the picture is made smaller in the browser (at most 1280 pixels, which also drops the location and camera details stored in a photo), uploaded, and described by the vision model. The description is saved with the message and is what the chat model reads, now and on every later turn. The chat model never receives the picture.

Things to know:
- The character reacts to a description, so fine detail can be lost. Tap the picture to read what it was told.
- By default the vision model runs on the CPU (`VISION_ON_CPU=true`), so the chat model stays loaded on the GPU. Expect 15 to 30 seconds per picture; the page shows that the character is looking at it.
- Up to 4 pictures per message, 8 MB each, JPEG, PNG or WebP. Not available during a call.
- Pictures stay on your machine and are kept for as long as their message exists.

### 9. Reminders and Notifications

Characters can write to you first when a reminder is due. Nothing needs installing; it is part of the app and on by default (`REMINDERS=false` switches the scheduler off).

Setting it up:
1. **On each device** that should get notifications, open Settings (or a character's Reminders tab) and press **Turn on** under "Notifications on this device". The browser asks for permission once. On Android use Chrome; on a desktop the browser has to be running.
2. **For each character** that may write to you, open the character, go to the **Reminders** tab and switch on "*Name* can message me". Characters are silent until you do.
3. **Add reminders** on that tab: what it is for, which days and what time (or a single date and time), and which persona it is for.
4. **Or add a check-in**, which has no set time:
   - *During the day*: about one to four times a day between two times of day. The app picks a different moment each time.
   - *When I go quiet*: after so many hours without a message from you to that character.

Or ask in the chat. With the switch on, "check in on me once or twice a day" or "if you haven't heard from me in six hours, check on me" add a check-in (between 9 am and 9 pm unless you change it on the tab), "remind me every weekday at 7:30 to do squats", "text me in two hours to make sure I ate" or "I have an interview Thursday at 2, check in afterwards" add a reminder, and "stop reminding me about the squats" pauses one. A character can also promise one herself ("I'll check in tomorrow at nine"). What happened is shown in a small note under the reply, with an **Undo**; nothing is ever set without that note. The other way round is covered too: if the character says she has set a reminder and nothing was actually set, a note says so. A reminder needs a day and a time: "remind me to call mum sometime" sets nothing and the note says so, whatever the character answered. It works the same in a voice call: the note appears on the call screen a moment after the reply and under the message afterwards. You cannot hear the note, and the character says "done" either way, so glance at the screen or the Reminders tab when it matters.

How it behaves:
- When a reminder is due, the character writes a short message in the most recent chat with that persona, and every device that opted in gets a notification with a preview. Tapping it opens the chat.
- **A reminder for a single date and time arrives 15 minutes before it**, so "dinner tonight at 7" reaches you at 6:45 and the character says how long you still have. Change the 15 minutes under "One-off reminders are sent" on the Reminders tab (it applies to reminders added from then on), choose "Send it" for a single reminder, or say it in the chat ("remind me half an hour before"). "Text me in two hours" means in two hours, and repeating reminders come at the time itself unless you give them a lead time. If less time is left than the lead when you set it, it comes at the time itself.
- The message has a **Done** button, in the chat and on the notification. The Reminders tab shows the recent history, and the character is told how you have been doing the next time it writes.
- **Quiet hours** (10 pm to 7 am unless you change them, one setting for all characters) hold everything back. A reminder that falls in them, or while the computer was off, is sent once at the next allowed moment and worded for the actual time. One that is more than a day late is skipped.
- Nothing is sent while you are in the middle of a conversation, and at most one message goes out per minute.
- **Check-ins hold back by themselves.** Before one goes out, the character is asked whether now is a bad moment going by what you last said (in meetings until five, on a flight, asked for space); if so it is let pass, and the Reminders tab shows that and why. Each check-in you leave unanswered doubles the wait until the next, and after three in a row the character waits until you write to her. Any message from you resets that. A check-in that was held up by quiet hours or by the computer being off gets a new moment instead of arriving the minute it can. Check-ins have no Done button.

Things to know:
- The computer running the app has to be on: the chat model writes the message at the moment it is due. If the model cannot be reached, the reminder is sent as plain text.
- Notifications travel through the browser maker's push service (Google for Chrome, Mozilla for Firefox). The content is encrypted between your server and your device. `PUSH_CONTACT` is the contact address the standard requires the server to send along; the default is a placeholder.
- The preview is visible on the lock screen.
- Times follow the clock of the computer running the app.
- Reminders and check-ins belong to one persona. Deleting the persona deletes them.
- Reminders asked for in a chat are worked out by the chat model in a second, short step after the reply (about one to two seconds, only on turns that mention reminding, checking in or texting). It can misread a request: check the note, and use Undo or the Reminders tab when it is wrong. A character has at most 25 running reminders per persona.
- The signing keys for notifications are created on first use and kept in the database (`settings` table). Restoring an older database, or deleting them, means each device has to press Turn on again.

## Running the Application

### Development Mode

1. **Start the Frontend**:
   ```bash
   npm run dev
   ```
   Access the app at `http://localhost:3000`.
   The app listens on this machine only. To reach it from other devices on your network, start it with `HOST=0.0.0.0 npm start` (it then relies on its own login alone).

2. **Start the Hindsight Memory Service**:
   Open a new terminal:
   ```bash
   ./hindsight_service/start_hindsight.sh
   ```
   The Hindsight API will run on `http://localhost:8888`.

3. **Start the TTS Service**:
   Open a new terminal:
   ```bash
   cd tts_service
   ./start.sh
   ```
   The TTS API will run on `http://localhost:8000` (or specified port).

4. **External Services**:
   - Ensure **Ollama** is running.
   - Ensure **ComfyUI** is running (default: `http://127.0.0.1:8188`).

### Production & Services

For Linux environments, you can set up systemd services to run the application and ComfyUI automatically.

```bash
./scripts/setup_services.sh
```

This will install and enable:
- `mellowcake-ai.service`: Nginx/Next.js app service
- `hindsight.service`: Memory engine service
- `comfyui.service`: ComfyUI backend service
- `f5-tts.service`: F5-TTS backend service

### GPU sharing

On a single GPU the services compete for VRAM, so the app manages it:

- **Chat model stays loaded.** Memory capture, the relationship profile and the diary use the utility model, which would evict a large chat model. They run only after `MAINTENANCE_IDLE_SECONDS` without a chat request, and the chat model is loaded again afterwards.
- **Chat model stays on the graphics card.** Ollama decides where a model goes when it loads it and never moves it afterwards: loaded while something else holds the card (ComfyUI with a checkpoint, the utility model), it runs on the CPU at a fraction of the speed, even after the card is free again. The app checks once a minute, after ComfyUI releases its memory, and before each reply; a chat model with less than 90% of itself on the card is unloaded and loaded again (10 to 20 seconds). On a machine where the model is meant to run partly on the CPU it gives up after three tries; `OLLAMA_KEEP_ON_GPU=false` switches it off.
- **ComfyUI lets go.** After each image or video the app asks ComfyUI to unload its models.
- **Context is capped.** Prompts are budgeted to the smaller of `OLLAMA_NUM_CTX` and the model's own context length, so nothing is silently cut off.

### Backups

`scripts/backup.sh` archives the SQLite database, the Hindsight (pg0) databases and uploaded media to `~/backups`; run it from cron.

Before copying, it runs `scripts/cleanup_orphans.js`, which deletes files that nothing in the database refers to and that are more than an hour old: recordings, chat pictures, and leftover avatar pictures. Avatars, persona pictures and look pictures that are in use are kept. Because it runs first, a file it removes is not in that night's archive.

## Project Structure

- `src/`
  - `app/` - Next.js App Router pages and API routes.
  - `components/` - React UI components.
  - `lib/` - Shared utilities, database, and auth logic.
  - `services/` - Server-side services: LLM, chat pipeline, memory, profile, diary, lorebooks.
- `tts_service/` - Python-based F5-TTS API server.
- `hindsight_service/` - The pinned version of the Hindsight memory service (`pyproject.toml`, `uv.lock`), its settings and its start script. Not its code.
- `comfy_workflows/` - ComfyUI workflows for avatars, chat images and video, read on every request.
- `drizzle/` - Database migration files.
- `scripts/` - Utility scripts for setup and deployment.
  - `manage-memories.ts`: CLI for listing, deleting and reprocessing Hindsight memories.
  - `backup.sh`: Backup of databases and media.
  - `cleanup_orphans.js`: Removes media files nothing refers to; run by `backup.sh`.
  - `setup-searxng.sh`: Installs the local SearXNG search service in Docker (`remove` takes it away).
  - `sync-banks.ts`: Syncs Hindsight memory bank configurations for all characters.
- `public/` - Static assets, including PWA manifest and icons.

## Utility Tasks

### Memory Management ([manage-memories.ts](./scripts/manage-memories.ts))
Inspect, manage, and reprocess Hindsight memories using the CLI. Note that `reprocess` stores the raw conversation, not the chat model's notes on it, so it brings back the detailed, line-by-line kind of memories.

- **List Chat Sessions**: `npx tsx scripts/manage-memories.ts list-sessions <character_id>`
- **Reprocess Memories**: `npx tsx scripts/manage-memories.ts reprocess <character_id> <session_id>`
  - *Note*: Reprocessing scans chat history, generates new memories using the original timestamps, and intelligently handles context.
- **List Memories**: `npx tsx scripts/manage-memories.ts list <character_id>`
- **Delete Single Memory**: `npx tsx scripts/manage-memories.ts delete <character_id> <document_id>`
- **Clear All Memories**: `npx tsx scripts/manage-memories.ts clear <character_id>`
  - *Warning*: Irreversible.
- **Export Memories**: `npx tsx scripts/manage-memories.ts export <character_id> [output_file.json]`
- **Import Memories**: `npx tsx scripts/manage-memories.ts import <character_id> <input_file.json>`

### Bank Sync ([sync-banks.ts](./scripts/sync-banks.ts))
Updates the Hindsight Memory Bank configuration (Name, Personality, Dispositions) for **all** characters based on the character personalities and backgrounds in the database.
- **Run**: `npx tsx scripts/sync-banks.ts`
- *Note*: This does not delete existing memories, it only updates metadata.

## Tests and Checks

```bash
npm run typecheck       # TypeScript
npm run lint            # ESLint over src and tests
npm test                # unit and API tests (Vitest)
npm run test:coverage   # the same, with a coverage report in coverage/
npm run audit:prod      # known vulnerabilities in the packages the running app uses
```

The tests never touch `mellowcake.db` or a running service: each test file gets its own empty
database built from the `drizzle/` migrations, and the service URLs point at a closed port.
The idle-loop tests need `ffmpeg` and are skipped without it.

Every pull request runs these checks plus a production build (`.github/workflows/ci.yml`),
and CodeQL scans the code for security problems (`.github/workflows/codeql.yml`).
Dependabot opens weekly update pull requests.

## Deployment

For deploying with Cloudflare Tunnel, refer to [CLOUDFLARE_SETUP.md](./CLOUDFLARE_SETUP.md).

## Built With

- [Next.js](https://nextjs.org/)
- [React](https://react.dev/)
- [Tailwind CSS](https://tailwindcss.com/)
- [Drizzle ORM](https://orm.drizzle.team/)
- [F5-TTS](https://github.com/SWivid/F5-TTS)
- [Better-SQLite3](https://github.com/WiseLibs/better-sqlite3)
- [Hindsight](https://github.com/maociao/hindsight)
