import os
import subprocess
import json
import sys

COMFY_REPO = "https://github.com/comfyanonymous/ComfyUI.git"
COMFY_COMMIT = "master"  # Pin this if needed, e.g., a specific tag or commit hash
COMFY_DIR = "ComfyUI"

def run_command(command, cwd=None, env=None):
    try:
        subprocess.check_call(command, shell=True, cwd=cwd, env=env)
    except subprocess.CalledProcessError as e:
        print(f"Error running command: {command}")
        sys.exit(1)

def install_comfyui():
    if not os.path.exists(COMFY_DIR):
        print(f"Cloning ComfyUI from {COMFY_REPO}...")
        run_command(f"git clone {COMFY_REPO} {COMFY_DIR}")
        # run_command(f"git checkout {COMFY_COMMIT}", cwd=COMFY_DIR)
    else:
        print("ComfyUI directory already exists. Skipping clone.")

    print("Installing ComfyUI requirements...")
    run_command(f"{sys.executable} -m pip install -r requirements.txt", cwd=COMFY_DIR)

def install_custom_nodes():
    with open("custom_nodes.json", "r") as f:
        nodes = json.load(f)

    nodes_dir = os.path.join(COMFY_DIR, "custom_nodes")
    os.makedirs(nodes_dir, exist_ok=True)

    for node in nodes:
        node_name = node.get("name", node["url"].split("/")[-1])
        node_path = os.path.join(nodes_dir, node_name)
        
        if not os.path.exists(node_path):
            print(f"Cloning custom node: {node_name}...")
            run_command(f"git clone {node['url']} {node_path}")
        else:
            print(f"Custom node {node_name} already exists. Skipping clone.")

        req_path = os.path.join(node_path, "requirements.txt")
        if os.path.exists(req_path):
            print(f"Installing requirements for {node_name}...")
            run_command(f"{sys.executable} -m pip install -r requirements.txt", cwd=node_path)

if __name__ == "__main__":
    print("Starting ComfyUI Installation...")
    install_comfyui()
    install_custom_nodes()
    print("Installation Complete!")
