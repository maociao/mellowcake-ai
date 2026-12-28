import os
import sys
import shutil
import uuid
import traceback
from fastapi import FastAPI, UploadFile, File, Form, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel
import time
import numpy as np
import torch
import uvicorn

# Add F5-TTS to path
sys.path.append(os.path.join(os.path.dirname(__file__), "F5-TTS/src"))

from f5_tts.api import F5TTS

app = FastAPI()

# Global variable for the model
tts = None

def load_model():
    global tts
    if tts is None:
        print("Loading F5-TTS model...")
        device = "cuda" if torch.cuda.is_available() else "cpu"
        print(f"Using device: {device}")
        try:
            tts = F5TTS(device=device)
            print("F5-TTS model loaded successfully.")
        except Exception as e:
            print(f"Error loading model: {e}")
            traceback.print_exc()
            sys.exit(1)

UPLOAD_DIR = "uploads"
OUTPUT_DIR = "outputs"
os.makedirs(UPLOAD_DIR, exist_ok=True)
os.makedirs(OUTPUT_DIR, exist_ok=True)

# Speed multipliers for the first try and the retries.
SPEED_FACTORS = [1.0, 1.02, 0.98, 1.04]
MAX_ATTEMPTS = len(SPEED_FACTORS)

def audio_problem(wav):
    """Returns a description if the generated audio is unusable, otherwise None."""
    samples = np.asarray(wav, dtype=np.float32).reshape(-1)
    if samples.size == 0:
        return "no samples"
    if not np.isfinite(samples).all():
        return "contains NaN or infinite values"
    if float(np.abs(samples).max()) < 1e-4:
        return "silent"
    return None

@app.on_event("startup")
async def startup_event():
    load_model()

@app.post("/generate")
async def generate_tts(
    text: str = Form(...),
    reference_audio: UploadFile = File(...),
    reference_text: str = Form(""),
    speed: float = Form(1.0),
    nfe_step: int = Form(32),
):
    try:
        # Save reference audio
        ref_filename = f"{uuid.uuid4()}_{reference_audio.filename}"
        ref_path = os.path.join(UPLOAD_DIR, ref_filename)
        with open(ref_path, "wb") as buffer:
            shutil.copyfileobj(reference_audio.file, buffer)

        # Generate output filename
        out_filename = f"{uuid.uuid4()}.wav"
        out_path = os.path.join(OUTPUT_DIR, out_filename)

        print(f"Generating TTS for text: {text[:50]}...")
        print(f"Reference audio: {ref_path}")
        print(f"Reference text: {reference_text}")
        print(f"Speed: {speed}, steps: {nfe_step}")

        # Infer. On this GPU the model returns audio made entirely of invalid numbers (NaN) for
        # certain clip lengths; it is saved as a flat signal and plays as silence. The failure
        # depends on the length, not on chance, so a retry at the same speed fails again. Each
        # retry therefore changes the speed by a few percent, which changes the length.
        problem = None
        for attempt, factor in enumerate(SPEED_FACTORS, start=1):
            wav, sr, spec = tts.infer(
                ref_file=ref_path,
                ref_text=reference_text,
                gen_text=text,
                file_wave=out_path,
                speed=speed * factor,
                # Sampling steps: generation time is proportional to this. 32 is the model's
                # default; call mode asks for fewer to answer faster.
                nfe_step=max(4, min(nfe_step, 64)),
            )
            problem = audio_problem(wav)
            if problem is None:
                if attempt > 1:
                    print(f"Attempt {attempt} succeeded at speed {speed * factor:.3f}")
                break
            print(f"Blank audio on attempt {attempt}/{MAX_ATTEMPTS} (speed {speed * factor:.3f}): {problem}")
            if torch.cuda.is_available():
                torch.cuda.empty_cache()

        if problem is not None:
            if os.path.exists(out_path):
                os.remove(out_path)
            raise RuntimeError(f"TTS produced blank audio {MAX_ATTEMPTS} times in a row ({problem})")

        return FileResponse(out_path, media_type="audio/wav", filename="generated.wav")

    except Exception as e:
        print(f"Error generating TTS: {e}")
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=str(e))

# --- Speech to text (call mode) ---
# Whisper runs on the CPU so it takes no GPU memory away from the chat and voice models.
# It is loaded on first use. Fetch the model beforehand with ./download_whisper.sh.
WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "small.en")
WHISPER_THREADS = int(os.environ.get("WHISPER_THREADS", "8"))
stt = None

def load_stt():
    global stt
    if stt is None:
        from faster_whisper import WhisperModel
        # Prefer the copy fetched by download_whisper.sh; otherwise faster-whisper downloads it.
        local_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "models", f"faster-whisper-{WHISPER_MODEL}")
        source = local_dir if os.path.exists(os.path.join(local_dir, "model.bin")) else WHISPER_MODEL
        print(f"Loading Whisper model {source} on CPU...")
        stt = WhisperModel(source, device="cpu", compute_type="int8", cpu_threads=WHISPER_THREADS)
        print("Whisper model loaded.")
    return stt

@app.post("/transcribe")
def transcribe(audio: UploadFile = File(...), language: str = Form("")):
    """Returns the words spoken in an audio clip (any format ffmpeg can read)."""
    path = os.path.join(UPLOAD_DIR, f"stt_{uuid.uuid4()}")
    try:
        with open(path, "wb") as buffer:
            shutil.copyfileobj(audio.file, buffer)
        model = load_stt()
        started = time.time()
        # English-only models take no language; others detect it unless one is given.
        lang = None if WHISPER_MODEL.endswith(".en") else (language or None)
        segments, info = model.transcribe(
            path,
            language=lang,
            beam_size=5,
            vad_filter=True,                    # skip silence, which Whisper otherwise "hears" words in
            condition_on_previous_text=False,
        )
        text = " ".join(s.text.strip() for s in segments if s.no_speech_prob < 0.6).strip()
        elapsed = time.time() - started
        print(f"Transcribed {info.duration:.1f}s of audio in {elapsed:.1f}s: {text[:80]}")
        return {"text": text, "duration": info.duration, "seconds": elapsed}
    except Exception as e:
        print(f"Error transcribing: {e}")
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        if os.path.exists(path):
            os.remove(path)

if __name__ == "__main__":
    # Local only by default: the service has no login of its own, and the app calls it on this machine.
    # Set TTS_HOST=0.0.0.0 only if the app runs on another machine, behind a firewall.
    uvicorn.run(app, host=os.environ.get("TTS_HOST", "127.0.0.1"), port=8000)
