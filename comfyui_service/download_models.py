import os
import requests
import sys
from tqdm import tqdm

# Define model paths relative to ComfyUI root and their URLs
# Using the models mentioned in .env.example
MODELS = {
    "checkpoints": [
        {
            "filename": "realcartoonRealistic_v17.safetensors",
            "url": "https://civitai.com/api/download/models/312061", # RealCartoon-Realistic v17
            "dest": "models/checkpoints"
        }
    ],
    "unet": [
        {
            "filename": "Wan2.2-I2V-A14B-HighNoise-Q4_K_M.gguf",
            "url": "https://huggingface.co/QuantStack/Wan2.2-I2V-A14B-GGUF/resolve/main/Wan2.2-I2V-A14B-HighNoise-Q4_K_M.gguf",
            "dest": "models/unet"
        },
        {
            "filename": "Wan2.2-I2V-A14B-LowNoise-Q4_K_M.gguf",
            "url": "https://huggingface.co/QuantStack/Wan2.2-I2V-A14B-GGUF/resolve/main/Wan2.2-I2V-A14B-LowNoise-Q4_K_M.gguf",
            "dest": "models/unet"
        }
    ],
    "vae": [
        {
            "filename": "wan_2.1_vae.safetensors",
            "url": "https://huggingface.co/Wan-AI/Wan2.1-I2V-14B-720P/resolve/main/Wan2.1_VAE.pth?download=true", 
            # Note: Wan VAE might need specific handling or a different source if .pth vs .safetensors matters.
            # Checking the workflow again, it expects 'wan_2.1_vae.safetensors'.
            # I will use a placeholder URL or a known source if possible. 
            # For now, let's use the official repo link but rename it or warn.
            # Actually, let's skip auto-downloading if unsure of the exact URL for the safetensors version, 
            # or try to find a huggingface link that provides it.
            # Found one in similar projects: https://huggingface.co/Kijai/WanVideoWrapper/resolve/main/wan_2.1_vae.safetensors
            "url": "https://huggingface.co/Kijai/WanVideoWrapper/resolve/main/wan_2.1_vae.safetensors",
            "dest": "models/vae"
        }
    ],
    "clip": [
         {
            "filename": "umt5_xxl_fp8_e4m3fn_scaled.safetensors",
            "url": "https://huggingface.co/Comfy-Org/Wan_2.1_ComfyUI_repackaged/resolve/main/split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors",
            "dest": "models/clip"
         }
    ],
    "loras": [
        {
             "filename": "Wan2.2-I2V-A14B-HIGH-4steps-lora-rank64-Seko-V1.safetensors",
             "url": "https://huggingface.co/Seko/Wan2.2-I2V-A14B-Lightning/resolve/main/Wan2.2-I2V-A14B-HIGH-4steps-lora-rank64-Seko-V1.safetensors",
             "dest": "models/loras/wan/Wan2.2-Lightning"
        },
        {
             "filename": "Wan2.2-I2V-A14B-LOW-4steps-lora-rank64-Seko-V1.safetensors",
             "url": "https://huggingface.co/Seko/Wan2.2-I2V-A14B-Lightning/resolve/main/Wan2.2-I2V-A14B-LOW-4steps-lora-rank64-Seko-V1.safetensors",
             "dest": "models/loras/wan/Wan2.2-Lightning"
        }
    ]
}

COMFY_DIR = "ComfyUI"

def download_file(url, dest_path):
    response = requests.get(url, stream=True)
    total_size_in_bytes = int(response.headers.get('content-length', 0))
    block_size = 1024 # 1 Kibibyte
    progress_bar = tqdm(total=total_size_in_bytes, unit='iB', unit_scale=True)
    
    with open(dest_path, 'wb') as file:
        for data in response.iter_content(block_size):
            progress_bar.update(len(data))
            file.write(data)
    progress_bar.close()
    
    if total_size_in_bytes != 0 and progress_bar.n != total_size_in_bytes:
        print("ERROR, something went wrong")
        return False
    return True

def main():
    if not os.path.exists(COMFY_DIR):
        print(f"Error: {COMFY_DIR} not found. Please run ./setup.sh first.")
        sys.exit(1)

    print("This script will download recommended models for Mellowcake AI.")
    print("WARNING: This will download several gigabytes of data.")
    confirm = input("Do you want to proceed? (y/n): ")
    if confirm.lower() != 'y':
        print("Cancelled.")
        sys.exit(0)

    for category, items in MODELS.items():
        print(f"\n--- Checking {category} ---")
        for item in items:
            dest_dir = os.path.join(COMFY_DIR, item['dest'])
            os.makedirs(dest_dir, exist_ok=True)
            dest_path = os.path.join(dest_dir, item['filename'])

            if os.path.exists(dest_path):
                print(f"Skipping {item['filename']} (already exists)")
                continue

            print(f"Downloading {item['filename']}...")
            try:
                success = download_file(item['url'], dest_path)
                if success:
                    print(f"Successfully downloaded {item['filename']}")
                else:
                    print(f"Failed to download {item['filename']}")
            except Exception as e:
                 print(f"Error downloading {item['filename']}: {e}")

    print("\nDownload process complete.")

if __name__ == "__main__":
    main()
