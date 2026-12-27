#!/usr/bin/env bash
set -euo pipefail

MODEL="${OLLAMA_MODEL:-qwen2.5:0.5b}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> Log & Crash Parser Installer"

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "Error: Node.js and npm are required but not installed."
  echo "Install Node.js LTS from https://nodejs.org/ and re-run this script."
  exit 1
fi
echo "[ok] Node.js $(node -v), npm $(npm -v)"

if ! command -v ollama >/dev/null 2>&1; then
  echo "==> Ollama not found. Installing Ollama..."
  OS="$(uname -s)"
  case "$OS" in
    Linux*)
      curl -fsSL https://ollama.com/install.sh | sh
      ;;
    Darwin*)
      if command -v brew >/dev/null 2>&1; then
        brew install ollama
      else
        echo "Please install Ollama for macOS from https://ollama.com/download"
        exit 1
      fi
      ;;
    MINGW*|MSYS*|CYGWIN*)
      if command -v winget >/dev/null 2>&1; then
        winget install --id Ollama.Ollama -e --accept-source-agreements --accept-package-agreements
      else
        echo "Please install Ollama for Windows from https://ollama.com/download"
        exit 1
      fi
      ;;
    *)
      echo "Unsupported OS: $OS. Install Ollama manually from https://ollama.com/download"
      exit 1
      ;;
  esac
else
  echo "[ok] Ollama found: $(command -v ollama)"
fi

if ! curl -sf http://localhost:11434/api/tags >/dev/null 2>&1; then
  echo "==> Starting Ollama in the background..."
  nohup ollama serve >/tmp/ollama.log 2>&1 &
  sleep 3
fi

echo "==> Pulling Ollama model: $MODEL"
ollama pull "$MODEL"

if [ -f "$SCRIPT_DIR/package.json" ]; then
  echo "==> Installing npm dependencies..."
  cd "$SCRIPT_DIR"
  npm install

  echo "==> Compiling TypeScript..."
  npm run compile

  if command -v code >/dev/null 2>&1; then
    echo "==> Packaging VS Code extension..."
    npx --yes @vscode/vsce package --no-dependencies --out log-crash-parser.vsix
    echo "==> Installing extension into VS Code..."
    code --install-extension log-crash-parser.vsix --force
  else
    echo "[note] 'code' CLI not found on PATH. Open this folder in VS Code and press F5 to run."
  fi
else
  echo "[note] No package.json found in $SCRIPT_DIR. Run this script from the repository root."
fi

echo "==> Done! Ollama ($MODEL) is ready and the extension is installed."