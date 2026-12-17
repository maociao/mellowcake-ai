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
  - **Diary** – the character writes a short entry after each conversation; recent entries are part of every prompt.
  - **Fact recall** – **Hindsight**, a graph-based memory engine, supplies the few most relevant memories each turn.
  - **Verbatim recall** – full-text search quotes matching moments from old chats. Messages are never deleted; older ones are folded into a rolling summary.
  - **Time awareness** – the character knows today's date and how long it has been since you last talked.
- **Streaming Replies**: Responses appear as they are generated.
- **Any Ollama Model**: Prompts are sent as chat messages, so the model's own template is applied (Llama 3, Mistral, ChatML, Gemma...).
- **Dynamic Personas**: Create and manage user personas that can be linked to specific characters for tailored interactions.
- **Lorebook System**: Advanced world-building with "Lore" entries that can be injected into prompts based on context.
- **Text-to-Speech (TTS)**: High-quality, emotive speech generation using **F5-TTS**, optimized for AMD GPUs via **ROCm**.
- **Video Generation**: Create and manage character videos using **ComfyUI** workflows directly from the interface.
- **Progressive Web App (PWA)**: Installable on mobile and desktop devices with secure, persistent authentication.
- **Responsive Design**: Modern, "wow-factor" UI built with **Next.js 16**, **React 19**, and **Tailwind CSS v4**.

## System Requirements

**Note: This project is developed and tested primarily on AMD Hardware (Ryzen + Radeon).** It offers a first-class experience for AMD users often left behind by CUDA-exclusive projects.

- **GPU**: AMD Radeon RX 7000 Series recommended (Tested heavily on **RX 7900 XT** / **XTX**).
  - **VRAM**: **20GB+ recommended** for full concurrency (running Chat LLM, TTS model, and Image Generation simultaneously).
  - *Minimum*: **16GB VRAM** should be sufficient, though you may experience slowdowns if running all services concurrently.
- **RAM**: 32GB+ System RAM.
- **OS**: Linux (Optimized for **ROCm 6.2**).
- **Driver**: AMDGPU / ROCm 6.2+.

*NVIDIA users can run this application but will need to manually adjust the `requirements.txt` and setup scripts to install the CUDA versions of PyTorch.*

## Prerequisites

Before setting up, ensure you have the following installed:

- **Node.js**: Version 20 or higher
- **Python**: Version 3.11 or higher (for Hindsight)
- **Ollama**: For running LLMs (local or remote)
- **ComfyUI**: For image/video generation (running locally on port 8188 by default)

## Recommended Models

For the best experience (and to match the intended design), we recommend using the following models:

- **Chat & Memory LLM**: [L3-8B-Stheno-v3.2](https://huggingface.co/Sao10K/L3-8B-Stheno-v3.2) (Run via Ollama)
  - *Why?* Excellent roleplay capabilities and follows instructions well for memory extraction.
- **Memory Embeddings**: [BAAI/bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5)
  - *Why?* High performance, low resource usage, standard for RAG.
- **Memory Reranker**: [ms-marco-MiniLM-L-6-v2](https://huggingface.co/cross-encoder/ms-marco-MiniLM-L-6-v2)
  - *Why?* Efficiently sorts relevant memories for better context.
- **Text-to-Speech**: [F5-TTS](https://huggingface.co/SWivid/F5-TTS) (Base v1)
  - *Why?* State-of-the-art zero-shot voice cloning and emotive speech.
- **Image Generation**: [RealCartoon Realistic v17](https://prompthero.com/ai-models/realcartoon-realistic-download/v17)
  - *Why?* Consistent, high-quality semi-realistic anime style.
- **Video Generation**: [Wan 2.2 Image2Video](https://huggingface.co/QuantStack/Wan2.2-I2V-A14B-GGUF)
  - *Why?* Capable of animating static character images into convincing loops.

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

The memory system runs as a separate Python service.

```bash
cd hindsight_service
python3 -m venv venv
source venv/bin/activate
pip install -r hindsight-api/requirements.txt
```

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
OLLAMA_NUM_CTX=12288                  # Context window requested from Ollama on every call

# Hindsight Configuration
HINDSIGHT_API_URL=http://localhost:8888
HINDSIGHT_API_LLM_PROVIDER=ollama
HINDSIGHT_API_LLM_MODEL="fluffy/l3-8b-stheno-v3.2"
HINDSIGHT_API_LLM_BASE_URL=http://localhost:11434/v1

# ComfyUI Configuration
COMFYUI_ROOT="../ComfyUI" # Absolute path or relative to project root
COMFY_URL=http://127.0.0.1:8188
COMFY_IMAGE_MODEL="realcartoonRealistic_v17.safetensors"

# ComfyUI Video Configuration (Wan 2.1)
COMFY_VIDEO_UNET_HIGH="Wan2.2-I2V-A14B-HighNoise-Q4_K_M.gguf"
COMFY_VIDEO_UNET_LOW="Wan2.2-I2V-A14B-LowNoise-Q4_K_M.gguf"
COMFY_VIDEO_VAE="wan_2.1_vae.safetensors"
COMFY_VIDEO_CLIP="umt5_xxl_fp8_e4m3fn_scaled.safetensors"

# Logging & Debugging
LOG_LEVEL=info
LOG_LLM_PROMPTS=false
LOG_COMFY_WORKFLOWS=false
```

### 5. Database Setup

Initialize the SQLite database using Drizzle Kit:

```bash
npx drizzle-kit push
```

Later schema additions are applied automatically at startup (see `ensureSchema` in `src/lib/db/index.ts`), so upgrading an existing install only needs a rebuild and restart.

### 6. ComfyUI Service Setup (Optional)

The application includes an embedded ComfyUI service for convenience. This is **optional**. If you already have ComfyUI installed, you can skip this step, but you must manually install the required custom nodes (see `comfyui_service/custom_nodes.json`) and models.

To set up the embedded service:

```bash
cd comfyui_service
./setup.sh
```

**Optional:** You can download recommended models using the helper script:

```bash
python download_models.py
```

### 7. TTS Service Setup

The TTS service runs as a separate Python application using F5-TTS.

```bash
cd tts_service
./setup.sh
```

**Note:** The setup script installs PyTorch with ROCm support (AMD). If you are using NVIDIA, change the torch installation command in `tts_service/setup.sh` to use the appropriate CUDA version.

## Running the Application

### Development Mode

1. **Start the Frontend**:
   ```bash
   npm run dev
   ```
   Access the app at `http://localhost:3000`.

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

## Project Structure

- `src/`
  - `app/` - Next.js App Router pages and API routes.
  - `components/` - React UI components.
  - `lib/` - Shared utilities, database, and auth logic.
  - `services/` - Client-side services for API interaction.
- `tts_service/` - Python-based F5-TTS API server.
- `hindsight_service/` - Python-based Hindsight API server.
- `drizzle/` - Database migration files.
- `scripts/` - Utility scripts for setup and deployment.
  - `manage-memories.ts`: CLI for listing and deleting Hindsight memories.
  - `sync-banks.ts`: Syncs Hindsight memory bank configurations for all characters.
- `public/` - Static assets, including PWA manifest and icons.

## Utility Tasks

### Memory Management ([manage-memories.ts](./scripts/manage-memories.ts))
Inspect, manage, and reprocess Hindsight memories using the CLI.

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
