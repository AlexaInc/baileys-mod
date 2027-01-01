# mlowenc (bundled)

Native WhatsApp **MLow** audio encoder used by baileys-mod's calling stack.
Modern WhatsApp clients negotiate MLow — without this encoder no audio RTP
flows, the relay closes the media leg right after accept, and the call dies
silent. That's why the binary is **bundled in this repo**: no third-party
download or manual build step is needed to place real calls.

## Layout

| Path | What |
| --- | --- |
| `bin/mlowenc` | Linux x86-64 binary (statically linked) |
| `bin/mlowenc.exe` | Windows x86-64 binary |
| `main.go` | Source (pure Go; wraps `github.com/purpshell/meowcaller/mlow`) |
| `build.sh` / `build.ps1` | Rebuild both binaries from source |

## How the library finds it

`lib/Utils/call-media.js` resolves the encoder in this order:

1. `CALL_MLOWENC` env var (explicit override, any OS)
2. Bundled binary for your platform: `tools/mlowenc/bin/mlowenc[.exe]`
3. `mlowenc` on `PATH`

So `git clone` → `npm install` → `npm run test:call:real` just works.
Note: when installing from npm, the `bin/` binaries are included via the
`files` field in `package.json`.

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
./build.sh        # Linux/macOS — builds bin/mlowenc + bin/mlowenc.exe
# or on Windows PowerShell:
./build.ps1
```

The encoder core is the pure-Go MLow implementation from
[purpshell/meowcaller](https://github.com/purpshell/meowcaller) (pinned in
`go.mod`); the shim here only adapts its stdin/stdout framing.
