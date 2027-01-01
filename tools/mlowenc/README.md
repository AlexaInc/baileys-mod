# mlowenc (bundled)

Native WhatsApp **MLow** audio encoder used by baileys-mod's calling stack.
Modern WhatsApp clients negotiate MLow — without this encoder no audio RTP
flows, the relay closes the media leg right after accept, and the call dies
silent. That's why the binary is **bundled in this repo**: no third-party
download or manual build step is needed to place real calls.

## Layout

| Path | What |
| --- | --- |
| `bin/linux-amd64/mlowenc`, `bin/linux-arm64/mlowenc` | Linux binaries (statically linked) |
| `bin/windows-amd64/mlowenc.exe`, `bin/windows-arm64/mlowenc.exe` | Windows binaries |
| `bin/darwin-amd64/mlowenc`, `bin/darwin-arm64/mlowenc` | macOS binaries |
| `main.go` | Source (pure Go; wraps `github.com/purpshell/meowcaller/mlow`) |
| `build.sh` / `build.ps1` | Rebuild both binaries from source |

## How the library finds it

`lib/Utils/call-media.js` resolves the encoder in this order:

1. `CALL_MLOWENC` env var (explicit override, any OS)
2. Bundled binary for your platform+arch:
   `tools/mlowenc/bin/<platform>-<arch>/mlowenc[.exe]`
   (linux/windows/darwin × amd64/arm64 — **any OS works out of the box**)
3. `mlowenc` on `PATH`

So `git clone` → `npm install` → `npm run test:call:real` just works.
Note: when installing from npm, the `bin/` binaries are included via the
`files` field in `package.json` (verified with `npm pack`).
The library (`lib/Utils/call-media.js`) resolves the right binary for the
host platform automatically — the tester script is not involved.

## Wire protocol

```
mlowenc [bitrate]        # argv[1] accepted; encoder default used
stdin : s16le PCM, 16 kHz mono, streamed continuously
stdout: per 60 ms frame: uint16-BE length + MLow frame bytes
```

## Rebuilding

Requires Go ≥ 1.25 (`GOTOOLCHAIN=go1.25.0` auto-downloads the toolchain):

```sh
cd tools/mlowenc
./build.sh        # Linux/macOS — builds all bin/<os>-<arch>/ binaries
# or on Windows PowerShell:
./build.ps1
```

The encoder core is the pure-Go MLow implementation from
[purpshell/meowcaller](https://github.com/purpshell/meowcaller) (pinned in
`go.mod`); the shim here only adapts its stdin/stdout framing.
