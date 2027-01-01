# Call support (voice calls + media streaming)

> Part of **[@alexainc/baileys-mod](https://github.com/Alexainc/baileys-mod)** — author: **hansaka@alexainc**

This library adds first-class WhatsApp **call media** support directly in the
source. No external module — the API is part of the socket.

## API

```js
sock.ev.on('call', async (calls) => {
  for (const call of calls) {
    if (call.status === 'offer') {
      console.log('incoming call from', call.from)
      console.log('decrypted media key:', call.callKeyHex)  // 32-byte callKey

      // 1) accept (signaling). Sends <preaccept> then <accept>, and returns
      //    the call's REAL media key (the one the caller minted).
      const { callKey, callKeyHex } = await sock.acceptCall(call.id, call.from)

      // 2) connect the UDP/ICE media transport and stream audio
      const session = await sock.connectCall(call.id, call.from, 'welcome.mp3')

      // inbound media frames (SRTP/RTP)
      session.on('rtp', ({ data, from }) => { /* decode if needed */ })
    }

    if (['terminate','reject','timeout'].includes(call.status)) {
      sock.stopCallMedia(call.id)
    }
  }
})
```

### The media key comes from the caller — you never generate it

A WhatsApp call has exactly **one** media key. The **caller** mints it and ships
it to each of the callee's devices inside the offer's `<enc>` node (a Signal
ciphertext wrapping `proto.Message.call.callKey`). The callee decrypts it — it
must never invent its own.

`acceptCall` therefore returns the decrypted offer key:

```js
const res = await sock.acceptCall(call.id, call.from)
res.callKey       // Buffer(32) | null   <- the real key
res.callKeyHex    // hex string   | null
res.isVideo       // answered as video?
```

`callKey` is `null` only when the offer was never observed (e.g. the process
restarted mid-call) or its `<enc>` could not be decrypted with any known Signal
session. Signaling is still sent in that case, but media cannot be decrypted.

The same key is attached to the `call` event and is carried onto **every**
subsequent event for that call (`ringing`, `preaccept`, `accept`, `transport`),
so you can read `call.callKeyHex` at any point in the call's lifetime.

### Duplicate offer stanzas are de-duplicated for you

WhatsApp retransmits the `<offer>` stanza (duplicate delivery, offline + live
copies). Since the offer's `<enc>` ciphertext can be consumed by the Signal
ratchet **exactly once**, a second decrypt attempt throws `MessageCounterError
("Key used already or never filled")`. The library therefore:

- decrypts the media key **once per call-id** and memoizes it (offer handling,
  `acceptCall()` late-decrypt and `connectCall()` all share the result);
- **merges** retransmissions into the cached offer — a keyless duplicate can
  never overwrite the recovered key;
- emits the `offer` event **only for the first copy**. Retransmitted offers are
  still acked (which stops the server redelivering) but never reach your
  listener, so your answer logic cannot fire twice and send duplicate
  `<preaccept>`/`<accept>` stanzas.

For outgoing calls, `offerCall()` keeps the media key **you** minted in the
same cache, so `connectCall()` works on outgoing calls too — and the key is
also returned directly: `const { id, callKeyHex } = await sock.offerCall(jid)`.

### `acceptCall(callId, callFrom, opts?)`

| Option | Default | Meaning |
|---|---|---|
| `isVideo` | the offer's own type | answer as a video call |
| `preaccept` | `true` | send `<preaccept>` before `<accept>`, like a real client |

Real clients send `<preaccept>` the moment the call is displayed, *before*
`<accept>`. It is what makes the caller start sending media candidates, so
skipping it is a common reason an accept "succeeds" but no audio ever flows.

### Methods (on the socket)

| Method | Description |
|---|---|
| `acceptCall(callId, callFrom, opts?)` | Answer a call (`<preaccept>` + `<accept>`); returns the caller's real media key. |
| `preacceptCall(callId, callFrom, isVideo?)` | Send `<preaccept>` on its own ("I'm ringing"). |
| `rejectCall(callId, callFrom)` | Decline a call. |
| `terminateCall(callId, callFrom, reason?)` | Hang up / cancel. |
| `offerCall(toJid, isVideo?)` | Place an outgoing call. |
| `decryptCallKey(offerNode, callFrom)` | Decrypt the 32-byte media key. |
| `connectCall(callId, callFrom, audioInput?, opts?)` | Open UDP/ICE transport, optionally stream audio. Returns a `WACallMediaSession`. |
| `getCallMediaSession(callId)` | Get the live session. |
| `stopCallMedia(callId)` | Tear down the transport. |
| `getCallInfo(groupJid, opts?)` | Get an ongoing **group voice chat** by JID (pytgcalls `get_group_call`). |
| `getActiveGroupCalls()` | List all discovered active group calls. |
| `joinGroupCall(groupJid, audioInput?, opts?)` | Join a group voice chat + stream audio (pytgcalls `join_group_call`). |

### `call` event extras (on `offer`)

- `call.offerNode` — raw offer node.
- `call.callKey` / `call.callKeyHex` — decrypted media key.

## Group calls / music-stream bots (pytgcalls style)

Join an **ongoing group voice chat by JID** — no call invite required — the same
way `pytgcalls`/`ntgcalls` expose `get_group_call` + `join_group_call`:

```js
// one-shot: discover the group call, join it, and stream audio
const session = await sock.joinGroupCall('123456789-987654@g.us', 'song.mp3')

// or do it in two steps
const info = await sock.getCallInfo('123456789-987654@g.us')
// => { callId, callCreator, callKeyHex, groupJid, source: 'cache' | 'query', ... }
if (info?.callId) {
  await sock.acceptCall(info.callId, info.callCreator)
  await sock.connectCall(info.callId, info.callCreator, 'song.mp3')
}

// list everything currently active
console.log(sock.getActiveGroupCalls())
```

**How discovery works**

1. **Passive cache** — whenever the bot (being a member of the group) observes a
   group-call `offer`/`offer_notice`, it is indexed by `groupJid` in an internal
   registry. `getCallInfo(jid)` returns it instantly. This is the most reliable
   path and mirrors how pytgcalls tracks active chats.
2. **Active query** — if nothing is cached, `getCallInfo` queries WhatsApp's
   `@call` endpoint for the group's current call state and returns the raw
   response under `.raw` plus any `callId`/`callCreator` it can extract.

> **Note for publishers:** WhatsApp's group-call query/response node shape isn't
> publicly documented and varies by client version. The passive-cache path is
> solid; the active `@call` query is best-effort — inspect `info.raw` and adjust
> the query/parse in `getCallInfo` to match what your WA version returns. The
> media transport after join is identical to 1:1 calls.

**How group media actually comes up (verified live)**

Group calls use **two different relay blocks**, and mixing them up is fatal:

- The **offer's "announcement" `<relay>` block** (its own relay + `auth_token` +
  `token` + `key`) is the *web client's ICE credential set*. The joiner's
  DataChannel/ICE leg connects to that relay (`:3480`) with
  `ice-ufrag = base64(auth_token)` (or the token) and `ice-pwd = <key>` —
  verified with live STUN probes (binding SUCCESS) against multiple relays.
- The **per-leg `<group_update>` relay block** (c01-family relays, 187–193-byte
  te2 tokens — *too long for a libwebrtc ufrag*, and its `<key>` is NOT a valid
  ICE MI key) is the *Android allocate-path* credential set
  (meowcaller `ApplyWithSubscriptions`). It is kept separately
  (`session.setGroupRelay`) and only used if an allocate error points at one of
  its relays.

On top of that, a joining client must handle the **rekey duty**: a
`group_update` whose `group_info` carries `rekey="1"` designates *the joiner* to
mint the next media epoch — generate a fresh 32-byte key, Signal-encrypt it as
`<enc_rekey>` to every connected participant device, and install it locally.
Ignoring it leaves the call unkeyed and the creator tears it down ~1 min in.


### `WACallMediaSession` events & methods

```js
session.on('connected', (pair) => {})         // ICE pair selected {ip, port}
session.on('rtp', ({ data, from }) => {})     // inbound media packet
session.on('trackEnd', ({ kind, skipped }) => {}) // 'audio'|'video' finished/skipped
session.on('closed', () => {})                // transport torn down

// audio (custom quality optional)
session.streamAudio(input, { codec, bitrate, sampleRate, channels, frameDuration })
session.stopAudio()         // stop current audio track WITHOUT leaving the call

// video (custom quality optional; preset or explicit dims)
session.streamVideo(input, { preset: '720p' })
session.streamVideo(input, { codec, bitrate, width, height, fps })
session.stopVideo()         // stop current video track

// both at once from one file
session.streamMedia(input, { audio: {...}, video: { preset: '480p' } })
session.close()             // leave the call / tear down transport
```

#### Audio quality presets (music vs speech)

`streamAudio` / `dialCall` / `connectCall` accept `audioQuality: { preset: '...' }` (per-track in queue mode too). The default stays speech-optimized; the `music*` presets force the CELT-escape path (standard Opus carried inside MLow-profile packets), which is far clearer for songs:

| preset | shape | use |
|---|---|---|
| `speech` (default) | SILK-WB 16 kHz mono, 16k (native MLow encoder for MLow peers) | voice |
| `speech-hd` | SILK-WB 16 kHz mono, 32k (non-MLow peers; MLow peers keep native) | voice, cleaner |
| `music` | CELT-WB 16 kHz mono, 24k | songs, minimal bandwidth |
| `music-plus` | CELT-WB 16 kHz mono, 32k | songs |
| `music-hd` | CELT-FB 48 kHz mono, 64k | songs, clear (live-verified 2027-01-01) |
| `music-hd-96` | CELT-FB 48 kHz mono, 96k | songs, top mono tier |
| `music-stereo` | CELT-FB 48 kHz stereo, 64k | songs, stereo on a budget |
| `music-max` | CELT-FB 48 kHz stereo, 96k | songs, stereo |
| `music-max-128` | CELT-FB 48 kHz stereo, 128k | songs, experimental top tier |

```js
await sock.dialCall(number, 'song.mp3', { audioQuality: { preset: 'music-hd' } })
session.streamAudio(next, { preset: 'music-max' })                    // per-track also works in queues
session.append({ audio: 'song.mp3', audioQuality: { preset: 'music' } })
```

Explicit fields override the preset field-by-field. Env equivalents for a whole bot: `CALL_AUDIO_PRESET=music-hd`, or the legacy knobs `CALL_OPUS_ESCAPE=1` + `CALL_OPUS_BITRATE` / `CALL_OPUS_SAMPLE_RATE` (and `CALL_NATIVE_MLOW=0` also forces escape). Exported helpers: `AUDIO_QUALITY_PRESETS`, `resolveAudioQuality(audioQuality?, env?)`.

### Playback queue (append / pause / skip)

`WACallMediaSession` carries an NTGCalls-style FIFO queue:

- `append(track)` / `enqueue(track)` — track = path or `{audio, video, audioQuality, videoQuality, title}`; starts immediately when idle.
- Natural advance: ffmpeg EOF marks the source ended; the send tick advances when the frame queue is drained (all decoded frames sent) — never mid-track.
- `pause()` swaps the source to generated silence and remembers the played offset (`positionSec`); `resume()` re-opens the file with ffmpeg input-seek (`-ss offset`) — pipe/URL sources that can't seek restart from the beginning.
- `skip()` cuts the current track immediately (queued frames dropped) and plays the next; `clearQueue()` drops upcoming only; `stopQueue()` halts to silence. `getQueue()` returns `{paused, current (+positionSec), upcoming, length}`; `trackStart`/`queueUpdate` events fire on changes.
- Manual `streamAudio()`/`stopAudio()` exit queue mode (legacy behavior preserved). Paired per-track `video` starts/stops with its track.
- `seek(sec)` / `seekBack(sec=10)` / `seekForward(sec=10)` re-open the source with ffmpeg input-seek at the new offset (while paused, only the resume offset moves); seeking past the end advances the queue naturally.
- M3U: `append('file.m3u')` enqueues a whole local playlist (sync parse, `#EXTINF` titles, relative resolution); `appendM3U(urlOrPath)` is the async form for http(s) URLs. Playlists containing `#EXT-X-` (HLS) are treated as a single stream input, not a track list. Parser exported as `parseM3UPlaylist(text, base?)`.

## Multiple simultaneous calls

The session layer is multi-call by construction (NTGCalls-style): `callMediaSessions` is a `Map` keyed by `callId`, and every `WACallMediaSession` owns its UDP socket, DTLS/DataChannel transport, persistent `mlowenc` process, and ffmpeg audio/video pipelines. Nothing media-related is a module-level singleton, so N calls stream concurrently and independently:

- `dialCall` / `dialVideoCall` per target, `answerCall` / `answerVideoCall` per incoming call (incl. call-waiting), `joinCall` / `joinVideoCall` for groups — all can be live at once, mixed freely.
- `getCallMediaSession(callId)` / `stopCallMedia(callId)` / `hangupCall(callId, from)` operate per call; hanging one up leaves the rest untouched.
- `dialCall` defers real media until the callee's `<accept>` (connect runs on the generated-silence source meanwhile). Pre-accept content streaming is received by the relay (clean RRs!) but the phone stays silent — live-verified 2027-01-01.
- Sender E2E keys derive from `selfParticipantId` (device form) for both caller and answerer; the `<lid>:0` caller form was A/B-tested and produces phone silence.
- Cost model: per call 1× mlowenc + 1× ffmpeg audio (+1× ffmpeg per video stream). Audio multi-call is cheap; multi-video is encode-CPU-bound.
- Live-verified 2027-01-01: two simultaneous outgoing 1:1 voice calls (different audio per phone, both accepted, ~35s concurrent), then one hung up while the other kept streaming (packet counters: A frozen, B still climbing).


## Example: music bot

A complete, runnable group music bot with a per-group queue is in
[`examples/music-bot.js`](examples/music-bot.js):

```
!play <url|file>   queue a track; joins the voice chat if needed
!skip              skip the current track
!stop              stop, clear queue, leave the voice chat
!queue             show the queue
!ping              health check
```

```bash
node examples/music-bot.js                       # QR login
WA_NUMBER=94XXXXXXXXX node examples/music-bot.js --pairing
```

It uses `getCallInfo` → `joinGroupCall` → `streamAudio`, advancing the queue on
the `trackEnd` event — exactly the pytgcalls/ntgcalls bot pattern.

## How media works

WhatsApp calls use **ICE over UDP**:

1. The offer carries transport **candidates**. They are **not** `ip=`/`port=`
   attributes — WhatsApp packs each endpoint as raw big-endian bytes in the
   node's *content*:

   | Node | Meaning | Payload |
   |---|---|---|
   | `<rte>` | the peer's own reflexive endpoint (direct P2P) | 6 B = IPv4 + port |
   | `<te2>` / `<te>` inside `<relay>` | Meta relay servers | 6 B v4, or 18 B = IPv6 + port |
   | `<relay><token>` | relay auth token | opaque blob |

   For example `te2` = `nfAJMw2W` (base64) decodes to
   `9d f0 09 33 0d 96` → **157.240.9.51:3478**, and
   `KgMogPIoAMP6zrAMAAABdw2W` → **[2a03:2880:f228:c3:face:b00c:0:177]:3478**.

   `extractCandidates()` parses both this binary form and the attribute form,
   preferring `rte` (direct) over relays and IPv4 over IPv6.
2. We run STUN binding connectivity checks (**retransmitted** every 300 ms,
   since single-shot UDP checks against a relay are routinely lost); when both
   peers are reachable, media flows **directly device-to-device**, otherwise via
   WhatsApp **relay** candidates. The `<relay><token>` is attached to the
   binding request.
3. Audio is **Opus over RTP**, payload-encrypted (SRTP-style, AES-CTR) using
   keys derived from the call's media key.
4. `connectCall(...)` runs FFmpeg to transcode any input (`file`, URL, pipe,
   device) to Opus 48k and pumps 20 ms RTP packets to the selected peer.
   FFmpeg emits **Ogg**, which is demuxed so that each RTP payload is exactly
   one Opus frame — slicing the raw byte stream into fixed-size chunks (as a
   naive implementation does) cuts through frame boundaries and produces audio
   no decoder can read.

Implementation: [`lib/Utils/call-media.js`](lib/Utils/call-media.js)
(`WACallMediaSession`, `extractCandidates`, `callKdf`, `buildBinding`,
`parseStun`). The transport (UDP sockets, ICE binding, RTP framing, SRTP, Opus
pump) is implemented and unit-tested over loopback.

### What is verified, and what still isn't

**Verified** (covered by `tests/call.test.js`, 23 tests):

- signaling: `<preaccept>` → `<accept>` stanza shape, LID/PN self-addressing,
  acking malformed call nodes;
- the media key is decrypted from the offer's `<enc>` (unpadded, then
  `proto.Message.call.callKey`) and returned by `acceptCall`;
- candidate parsing against **real captured** `te2`/`rte` payloads;
- ICE binding + retransmission and RTP delivery against a mock relay over
  loopback;
- the media KDF and SRTP layer against **official RFC test vectors**
  (RFC 5869 HKDF TC1/TC3, RFC 3711 §B.3 session-key derivation);
- the Ogg→Opus demuxer yields byte-exact frames.

### Where the crypto comes from

The derivation is **not guessed** — it was recovered from WhatsApp Web's VoIP
WASM binary (`whatsapp.wasm`, ~9.4 MB, shipped by
[`baileys-caller`](https://github.com/SheIITear/baileys-caller)):

- the labels are a contiguous block of null-terminated C strings sitting beside
  the `derive_hbh_srtp_key` symbol: `hbh srtp key`, `hbh srtp salt`,
  `uplink/downlink hbh srtcp key|salt`, `warp auth key|salt`, `e2e sframe key`;
- the KDF is **HKDF-SHA256**, not a bare HMAC. The binary imports
  `hkdf_extract_and_expand_js`, whose JS side is
  `cryptoHkdfExtractWithSaltAndExpand({ key_, salt_, info_, length })` →
  `WACryptoHkdfSync.hkdf(key, salt, info, length)`. The **label is the `info`
  parameter** and the call key is the input keying material;
- the cipher suite is `AES_CM_128_HMAC_SHA1_80` (also present in the binary), so
  each stream needs a 16-byte master key + 14-byte master salt, from which RFC
  3711 §4.3.1 session keys (cipher / auth / salt) are derived, with a 10-byte
  auth tag and a 48-bit ROC‖SEQ packet index.

```js
const { callKdf, CALL_KDF_LABELS } = require('@alexainc/baileys-mod')
const srtpKey  = callKdf(callKey, CALL_KDF_LABELS.SRTP_KEY, 16)   // HKDF info
const srtpSalt = callKdf(callKey, CALL_KDF_LABELS.SRTP_SALT, 14)
```

> **Remaining caveat:** the crypto primitives and labels are now confirmed
> correct, and packets are well-formed SRTP. What has *not* been exercised is a
> full handshake against live WhatsApp infrastructure — that needs a real
> account and unfiltered UDP, neither of which exists in CI. Expect to iterate
> on relay/`warp` binding details the first time you point this at production.

## WhatsApp Web version code

The bundled WhatsApp Web version (`lib/Defaults/baileys-version.json`, used as the default connection `version`) is **[2, 3000, 1060740457]** — the same code official Baileys 7.4.0 bundles (2026-12-31). It was previously 1043853937, which risked `405 Connection Failure` loops as WhatsApp retired older client revisions (upstream issue WhiskeySockets/Baileys#2987).

- `fetchLatestBaileysVersion()` fetches the official upstream JSON (`WhiskeySockets/Baileys/master/src/Defaults/baileys-version.json`, kept in sync with `packages/baileys` upstream). It previously pointed at a third-party fork returning an ancient `[2, 3000, 1030831524]`.
- `fetchLatestWaWebVersion()` fetches the live client revision from `web.whatsapp.com/sw.js` (1061327623 at update time) for bleeding-edge sessions.
- Note: official Baileys 7.4.0 is a new ESM/Rust-core (protococktail + libsignal) codebase; this mod remains on the pre-7.4 CommonJS base with native call media, with only the version code (and version-fetch URL) synced. A full 7.4.0 port + call-media re-integration is a separate project.

## Group sender-key identity & call-timeout guard (2027-01-01 fixes)

Two field failures fixed together:

- **Group messages stuck on "Waiting for this message"** — the group sender key in Signal storage is keyed by `(group, sender identity)`, but `sender-key-memory` (which devices already received distribution) was keyed by bare device JID. When a group migrated PN→LID addressing (all live groups are now `lid` mode) or the bot re-paired, a *new* sender key was created but never distributed, because the memory map claimed every device already had it. The map is now scoped by sender identity (`${groupSenderIdentity}|${deviceJid}`); legacy bare keys never match, so the next group message re-distributes once and self-migrates.
- **LID-group stanza rejection (ack `421`)** — with distribution actually attempted, the server rejected the whole group stanza when `<participants><to>` nodes carried **PN** device JIDs while the stanza said `addressing_mode='lid'`. Because sender-key-memory was persisted *before* the server ack, the rejection also poisoned the map (later sends skipped distribution: skmsg-only stanzas phones can't decrypt, plus failing retries). Fixed on three sides: (1) distribution node JIDs are rewritten PN→LID (device preserved) for LID groups — encryption still uses the proven PN sessions; (2) a real error ack now rolls back (`sender-key-memory` cleared for that group, success acks no longer log a misleading "bad ack"); (3) a local `sendNode` throw rolls back the same way. Live-verified: ack with `phash`/`count` and no `error`, message readable in the LID group. (DM sends were unaffected and worked throughout.)
- **Calls dropping ~45s in with `<terminate reason="timeout">`** — any timeout stanza tore down the media session and emitted a `timeout` call event, even when the call was established with live peer media (the phone kept sending `transport` keepalives afterwards). Now a timeout arriving on an established call (connected session + peer media within 15s, via `_lastMediaInAt`) is logged as spurious and ignored: session kept, no timeout event. Real ringing timeouts (no peer media yet) and reject/terminate still tear down. Raw terminal nodes are logged (`[MOD] terminal call node (raw)`).
- **Deferred-accept race (incoming calls)** — a caller's `<mute_v2>` arriving *before* `acceptCall` registered its pending accept was lost, delaying `<accept>` to the 60s safety timer while the caller ringing-times-out at ~45s. `muteV2Seen` now remembers early mute_v2 arrivals and releases the accept immediately; the safety default is 20s. Transport type-3 replies also survive offer-cache expiry (live session fallback + TTL touch on the 5-minute call-offer cache).

## Requirements

- `ffmpeg` on `PATH` (for `streamAudio`/`streamVideo`/`connectCall`).
- Native MLow encoder (optional, only for MLow-profile peers): set
  `CALL_MLOWENC=/path/to/mlowenc` or put `mlowenc` on `PATH`.
- `CALL_CAPTURE_DIR=/path/to/dir` enables JSONL wire-frame capture (off by default).
- Relay legs without web ICE credentials (caller-ack / per-leg blocks:
  193-byte tokens, no `auth_token`, te2 `:3478`) use the **native DTLS
  transport** — bare DTLS to the relay's `:3480` web port (falling back to
  the te2 port), SCTP + pre-negotiated DataChannel, WA allocate inside the
  channel; libwebrtc's local ICE handshake is satisfied by a loopback
  forwarder. Set `CALL_TURN_CREDS_FILE=/path/to/turn-creds.json`
  (`{urls, username, credential}`, TCP urls) or
  `CALL_TURN_SERVER="url1,url2|user|pass"` to tunnel that DTLS through
  TURN-over-TCP when direct UDP egress is unavailable. Live-verified
  2027-01-01: outgoing 1:1 call answered, relay allocate SUCCESS on
  `57.144.221.54:3480`, E2E-SRTP audio both ways.
- MLow send-path invariants (live-verified 2027-01-01, callee-confirmed
  clear audio): speech RTP headers are **X=1, 16-byte** profile-stub shape
  (X=0 shifts the peer's payload parse by 4 bytes → PLC skips); the native
  MLow encoder is **persistent for the whole session** (never restarted per
  source — predictive state must stay continuous) and encoded-but-unsent
  frames are **never discarded** on source switches (silence is generated
  with `-re` so the queue cannot run ahead).

For the full protocol reverse-engineering notes (WABinary, Signal callKey,
`<call>` stanza grammar, group epoch/rekey, WARP/E2E-SRTP, PT-97 H.264 framing),
see [`CALLS-RE.md`](CALLS-RE.md).

## Custom qualities (pytgcalls style)

Pass a `quality` object to override any FFmpeg parameter. Audio defaults:
`{ codec:'libopus', bitrate:'32k', sampleRate:48000, channels:1, frameDuration:20 }`.
Video defaults: `{ codec:'libvpx', bitrate:'500k', width:640, height:360, fps:30 }`,
or use a named `preset`: `144p`, `240p`, `360p`, `480p`, `720p`, `1080p`.

```js
// high-quality stereo audio
session.streamAudio('song.flac', { bitrate: '128k', channels: 2 })

// 720p 30fps video at 1.5 Mbps
session.streamVideo('clip.mp4', { preset: '720p', bitrate: '1500k', fps: 30 })

// connectCall / joinGroupCall accept the same options:
await sock.connectCall(callId, callFrom,
  { audio: 'song.mp3', video: 'clip.mp4', videoQuality: { preset: '480p' } })

await sock.joinGroupCall(groupJid, 'song.mp3',
  { audioQuality: { bitrate: '64k' }, videoInput: 'clip.mp4', videoQuality: { preset: '360p' } })
```

Audio and video are separate RTP streams (Opus PT 120 / H.264 PT 97, 90 kHz
video clock with the 0xdebe video extension and RFC 6184 FU-A fragmentation) with
independent SSRCs, send ROCs and sequence spaces, so you can start/stop each
independently. `connectCall` and `joinGroupCall` accept `videoInput`,
`videoQuality`, `{ audio, video }` and `{ audio: false }`.

## ⚠️ Note

Automating calls can get a number banned. Test with a throwaway number.
