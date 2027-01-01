#!/bin/sh
# Rebuild ALL bundled mlowenc binaries (pure Go, no cgo — cross-compiles anywhere).
# Requires Go >= 1.25 (GOTOOLCHAIN=go1.25.0 auto-downloads it when missing).
# Targets: linux, windows, darwin (macOS) x amd64, arm64.
set -e
cd "$(dirname "$0")"
export GOTOOLCHAIN="${GOTOOLCHAIN:-go1.25.0}" CGO_ENABLED=0
for t in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64; do
  os=${t%/*}; arch=${t#*/}
  mkdir -p "bin/$os-$arch"
  GOOS=$os GOARCH=$arch go build -trimpath -ldflags="-s -w" -o "bin/$os-$arch/mlowenc" .
  echo "built bin/$os-$arch/mlowenc"
done
for arch in amd64 arm64; do
  mkdir -p "bin/windows-$arch"
  GOOS=windows GOARCH=$arch go build -trimpath -ldflags="-s -w" -o "bin/windows-$arch/mlowenc.exe" .
  echo "built bin/windows-$arch/mlowenc.exe"
done
