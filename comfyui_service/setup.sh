#!/bin/bash

# Ensure we are in the script's directory
cd "$(dirname "$0")"

if [ ! -d "venv" ]; then
    echo "Creating virtual environment..."
    python3 -m venv venv
else
    echo "Virtual environment already exists."
fi

source venv/bin/activate

echo "Installing installer requirements..."
pip install -r requirements.txt

echo "Running installation script..."
python install.py

echo "Setup complete! You can now run ./start.sh"
