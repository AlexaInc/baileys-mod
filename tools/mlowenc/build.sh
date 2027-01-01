#!/bin/sh
# Rebuild the bundled mlowenc binaries (pure Go, no cgo — cross-compiles anywhere).
# Requires Go >= 1.25 (GOTOOLCHAIN=go1.25.0 auto-downloads it when missing).
set -e
cd "$(dirname "$0")"
export GOTOOLCHAIN="${GOTOOLCHAIN:-go1.25.0}" CGO_ENABLED=0
mkdir -p bin
go build -trimpath -ldflags="-s -w" -o bin/mlowenc .
GOOS=windows GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o bin/mlowenc.exe .
echo "built bin/mlowenc and bin/mlowenc.exe"
