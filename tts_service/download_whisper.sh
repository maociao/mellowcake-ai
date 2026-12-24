#!/bin/bash
# Downloads the Whisper speech-to-text model used by call mode into tts_service/models/.
# Run once (it resumes if interrupted):  ./download_whisper.sh
# The TTS service uses this folder when it exists; otherwise it asks Hugging Face on first use.
set -euo pipefail
cd "$(dirname "$0")"

MODEL="${WHISPER_MODEL:-small.en}"
REPO="Systran/faster-whisper-${MODEL}"
DEST="models/faster-whisper-${MODEL}"
mkdir -p "$DEST"

for file in config.json tokenizer.json vocabulary.txt model.bin; do
    # The small files are fetched whole; only the large model is worth resuming.
    if [ "$file" != "model.bin" ] && [ -s "$DEST/$file" ]; then
        continue
    fi
    echo "Downloading $file..."
    curl --fail --location --retry 20 --retry-delay 5 --retry-all-errors --continue-at - \
        --output "$DEST/$file" "https://huggingface.co/${REPO}/resolve/main/${file}"
done

# Known checksum of the default model; a partial or damaged download fails here.
if [ "$MODEL" = "small.en" ]; then
    echo "62b2a45b05ee59acb4a5341b33ee35e041395d378d418a18acfe4c9e768ee37a  $DEST/model.bin" | sha256sum --check
fi
echo "Whisper model ready in tts_service/$DEST"
