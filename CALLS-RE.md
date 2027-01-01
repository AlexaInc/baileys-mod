# WhatsApp Web calling — reverse-engineering notes and baileys-mod implementation

Scope: WhatsApp Web / multi-device call protocol as observed at the WABinary WebSocket
boundary, the WhatsApp Web VoIP WASM (`whatsapp.wasm`, ~9.4 MB, Emscripten), and the
independent Go/Rust reconstructions (`meowcaller`, `whatsapp-rust`, `WaCalls`). Everything
here is mapped onto `@alexainc/baileys-mod` v7.3.2 (`lib/Utils/call-media.js`,
`lib/Socket/messages-recv.js`) with the gaps found and filled in this pass.

---

## 1. Stack and where to look

WhatsApp calls are **two planes joined by one key**:

| Plane | Transport | Protection | What runs on it |
|---|---|---|---|
| Signaling | Same Noise-XX-encrypted WebSocket as messaging (`wss://web.whatsapp.com/ws/chat`) | Noise link + Signal per-device `<enc>` | `<call>` stanza family: `offer`, `preaccept`, `accept`, `mute_v2`, `transport`, `relaylatency`, `terminate`, `reject`, `group_info`, `enc_rekey` |
| Media | UDP → DTLS 1.2 → SCTP → pre-negotiated DataChannel (id 0) to a Meta relay on `:3480` | E2E-SRTP (WARP profile) + HBH relay auth | RTP (PT 120 audio, PT 97 video, PT 119 app-data), RTCP, custom STUN dialect |

The WebSocket never carries media. Call control is just another top-level WABinary node
(`tag: "call"`), so instrumentation at `sock.ws.on("CB:call", node)` sees every stanza.
The media side is not visible there: it lives in the Web client's VoIP WASM and a JS
adapter (`WAWebVoipWebWasmLoader.js`). Historically the call UI was gated by ABProps
(`enable_web_calling`, `enable_web_group_calling`, `web_voip_call_tab_new_call`,
`calling_lid_version`), so the WASM was only fetched when those flags were enabled [2].
The WASM wants **base64-encoded WAP binary child nodes**, not Baileys' parsed
`status: "offer"` event; outbound WASM callbacks emit WAP bytes that JS wraps in
`<call to=...>` and sends [2].

Provenance matters: wacrg grades signaling as `review`/`probable`, media internals as
`probable`/`speculative` until corroborated by a second independent technique [1][3].
The byte-level facts below are pinned by known-answer tests in `meowcaller` / `whatsapp-rust`
and by live captures documented in those repos.

---

## 2. Encoding and decoding

### 2.1 WABinary frame layer
`lib/WABinary/encode.js` / `decode.js` implement the compact binary XML-like format:
tag + attributes + children/bytes, string-token dictionaries (1-byte and 4×256
2-byte token tables), `NIBBLE_8` for phone numbers, `HEX_8`, `JID_PAIR`, `LIST_8/16`,
`BINARY_8/20/32`. Frames ride inside Noise transport encryption [4]. The call stack
reuses `encodeBinaryNode`/`decodeBinaryNode` verbatim — WASM signaling is a WAP node
in a base64 string; there is no second serializer.

### 2.2 Transport endpoints
`<te2>`, `<te>` and `<rte>` carry **raw packed big-endian bytes in node content**,
not `ip=`/`port=` attributes:
* 6 bytes: IPv4 (4) + port (2)
* 18 bytes: IPv6 (16) + port (2)

Example: `te2 = nfAJMw2W` → `9d f0 09 33 0d 96` → `157.240.9.51:3478`
[2][7]. `decodeEndpoint()` in `call-media.js` handles both; `extractCandidates()`
walks the offer tree and now sorts direct/`srflx` before relays and IPv4 before IPv6
(fixed in this pass — previously document order put relays first).

### 2.3 The Signal-encrypted call key
One 32-byte `callKey` per 1:1 call, minted by the **caller** [1][3]. For every target
device the caller encrypts `proto.Message { call: { callKey } }` with the existing
Signal session (`type="pkmsg"` for a fresh session, `type="msg"` for an existing one),
`<encopt keygen="2">` selects the v2 keying path [1][3]. Single-device callee: bare
`<enc>` directly in `<offer>`. Multi-device: `<destination><to jid="..."><enc .../></to>...`.

Callee decode path (`decryptCallKey` in `messages-recv.js`):
1. find `<enc>` addressed to our device JID (LID or PN),
2. `signalRepository.decryptMessage({ jid, type, ciphertext })` using the same
   double-ratchet sessions as messages,
3. `unpadRandomMax16(plaintext)` → `proto.Message.decode(...)` → `msg.call.callKey` (32 B).

**Ratchet dedupe is mandatory.** WhatsApp retransmits `<offer>` (offline + live copies).
A second `decryptMessage` on the same ciphertext throws `MessageCounterError`. The
mod memoizes the key per `call-id` (including in-flight promises), merges duplicate
offers without overwriting a good key, and suppresses the duplicate `call` event
while still acking the stanza [7].

---

## 3. Signaling grammar and call flows

### 3.1 Offer (`SIG-01`, `SIG-02`)
`<call id="<stanza-id>" to="<callee-lid>">` wrapping:
```
<offer call-id="<32-hex>" call-creator="<creator-jid>">
  [privacy]
  <audio enc="opus" rate="8000"/>
  <audio enc="opus" rate="16000"/>
  [<video/>]                       # presence ⇒ video call, no attributes required
  <net medium="3"/>
  <capability ver="1">01 05 f7 09 e0 bb 13</capability>   # byte 5 high bit = MLow on
  <destination><to jid="..."><enc .../></to>...</destination>  |  <enc .../>
  <encopt keygen="2"/>
  [<device-identity>]
</offer>
```
Child order is load-bearing: a mis-ordered offer gets **error 439** [1].
`offerCall()` in `messages-recv.js` follows this order exactly. Calls route over LID
JIDs (`<user>:<device>@lid`); `offerCall` resolves the peer's PN→LID via
`lidMapping.getLIDForPN` first.

### 3.2 Ringing, accept, deferral (`SIG-03`, `SIG-04`, `SIG-13`)
Real callees send `<preaccept>` as soon as the call is displayed — that is what makes
the caller start emitting transport/candidates [7]. In baileys-mod this is done
automatically on the first `<offer>` (`preacceptCall`).

The actual `<accept>` releases on the caller's first `<mute_v2>` (wacrg `SIG-13`),
with a timeout fallback; `acceptCall(..., { deferToMuteV2: false })` sends it
immediately fortesting. Captured web-client accept shape:
```
<call to="<caller>" id="<stanza-id>">
  <accept call-id="..." call-creator="..." count="0">
    <relay peer_pid="1" self_pid="2"><participant pid="2" jid="<our-device-lid>"/> ...</relay>
    <audio enc="opus" rate="16000"/>
    [<video/>]
    <net medium="2"/>
    <encopt keygen="2"/>
    <capability ver="1">01 05 f7 09 e0 bb 13</capability>
    [<metadata .../>]
  </accept>
</call>
```
`<relay><participant jid=...>` announces the answering device: the caller rekeys its
receive path to that participant ID [7]. `acceptCall`'s default `useRelay: 'echo'`
copies the server-validated offer `<relay>` block and swaps only the `<participant>`;
a fabricated minimal relay block gets the accept dropped by the server [7].

Other actions: `<reject>` (two attrs, empty — no preaccept/accept), `<terminate>`
(optional `reason`, `duration`, `audio_duration`, optional `<destination>` fan-out),
`<transport>` (candidates / `net medium=2`), `<relaylatency>` (`latency = 0x02000000 + rtt_ms`),
`<mute_v2 mute-state="...">`. Every `<call>` gets a transport `<ack>`; `<offer>` also
gets `<receipt><offer call-id=... call-creator=.../></receipt>` correlated by the
stanza `id` (`SIG-07`) [1].

### 3.3 Answering end to end
1. `CB:call` → `handleCall` parses action child, maps status, dedupes `<offer>`,
   decrypts `callKey` once, auto-sends offer `<receipt>` + `<preaccept>`, emits `call`.
2. `sock.acceptCall(call.id, call.from)` → stores deferred accept, waits for
   `<mute_v2>` (or `deferToMuteV2:false`), sends `<accept>` with the answering
   device in `<relay><participant>`; returns the caller's real `callKey`.
3. `sock.connectCall(call.id, call.from, audioInput, opts)` → waits for `callKey`
   + authoritative `<relay>` block, opens the DTLS/SCTP DataChannel, sends STUN
   allocate + ping, starts the 60 ms audio / 33 ms video RTP loops.
4. `<terminate>` / `<reject>` / `<timeout>` → `stopCallMedia(call.id)` closes the
   session and deletes cached key material.

---

## 4. Group calls

Group calls extend the 1:1 signaling with `<group_info>` rosters and a **shared
32-byte epoch** rather than a per-device offer key [6][8]:

* Initial `<offer>` carries `<net medium="3">` + `<group_info>` (no media key);
  the server answers `<ack class="call">` with a `<group_info><relay>` whose relay
  is authoritative. `offer_notice` with `type="group"` and `media="audio|video"`
  announces an ongoing group call to members [1][6].
* The epoch arrives as `<enc_rekey>` (Signal `DecryptDM` → `proto.Message.call.callKey`,
  32 B) sent to every connected device. Roster changes set `group_info rekey="1"`,
  designating a participant to mint and Signal-fan-out a fresh epoch [6][7][8].
* Every participant derives SRTP/SRTCP send keys from the epoch with its **own
  normalized device ID** as HKDF `info`, and each peer's recv keys from that peer's
  normalized ID [8]. SSRCs are derived from `(call-id, participant ID, slot)`;
  audio is slot 0, video slot 2, app-data slot 6, plus HBH FEC slots 7/8 [4][6].
* Media on the relay is wrapped in a **0x09 forwarding header**; inbound packets
  are de-framed, demuxed by SSRC, and decrypted with that participant's keys [6].
  Relay allocate advertises sender/receiver subscriptions for the roster's PIDs.
* `CALLS.md` [7] documents a live-verified split between two relay blocks: the
  offer's "announcement" `<relay>` (`auth_token`/`token`/`key`, Web ICE ufrag =
  base64(auth_token), port 3480) and the per-leg `<group_update>` relay block
  (c01-family Android allocate path, 187–193-byte `te2` tokens — too long for a
  WebRTC ufrag). Mixing them produces one-way or dead calls; `setGroupRelay()`
  keeps the per-leg block separate.

baileys-mod entry points: `getCallInfo(groupJid)`, `getActiveGroupCalls()`,
`joinGroupCall(groupJid, audioInput, opts)`, and the `enc_rekey` / `group_update`
handlers in `messages-recv.js` (rekey duty implemented).

---

## 5. Media transport and crypto

### 5.1 Relay channel
The relay only speaks DTLS/SCTP/DataChannel, not plain UDP RTP. `WACallMediaSession`:
1. picks the endpoint from `<relay>` (`_pickEndpoint`: prefer non-FNA `:3480`
   with `authTokenId`, avoid the FNA inbound-offer-only relay — using it gives
   one-way audio [7]),
2. builds a synthetic SDP with the fixed relay DTLS fingerprint
   `F9:CA:0C:98:...` and opens `RTCPeerConnection` + pre-negotiated DataChannel,
3. sends STUN **Allocate (0x0003)** with XOR-RELAYED-ADDRESS, 0x40xx protobuf
   attributes (relay token, stream descriptors, sender/receiver subscriptions),
   MESSAGE-INTEGRITY and FINGERPRINT [3][7],
4. sends WhatsApp **Ping (0x0801)** (Pong = 0x0802), repeated with re-allocate at
   1 Hz; answers relay consent Binding Requests (0x0001) with Binding Success
   (0x0101). Plain STUN Binding probes flip the relay into ICE-consent mode and
   prevent bridging [7],
5. sends compound SRTCP SR+SDES every 1.5 s.

### 5.2 E2E-SRTP (WARP)
From the 32-byte `callKey` and the sender's normalized participant ID [3][7]:

```
master(46) = HKDF-SHA256(salt = 32×0x00, IKM = callKey[0..32], info = participantLid)
SRTP:  cipherKey = AES-CM(masterKey, masterSalt, label 0x00, 16)
       authKey   = AES-CM(masterKey, masterSalt, label 0x01, 20)
       salt      = AES-CM(masterKey, masterSalt, label 0x02, 14)
SRTCP: labels 0x03 / 0x04 / 0x05
AES-CM PRF: IV = masterSalt(14) zero-padded to 16, IV[7] ^= label
E2E RTP IV: salt right-aligned at offset 2 in 16B, SSRC XOR into bytes 4..7,
            48-bit ROC||SEQ XOR into bytes 8..13, last 2 bytes zero
payload = AES-128-CTR(cipherKey, IV, plaintext)
WARP MI tag = HMAC-SHA1(authKey, RTP packet || roc_be32)[0..4]   (4 bytes)
```
`deriveE2eMaster`, `aesCmKdf`, `buildE2eRtpIV`, `cryptPayload`, `computeWarpMITag`
in `call-media.js` are KAT-pinned to `meowcaller/srtp/testdata/kats.json` and RFC 3711
§B.3 / RFC 5869 vectors (26 passing tests). ROC uses RFC 3711 §3.3.1 guess-index and
only commits after tag verification [3]. The HBH label block (`hbh srtp key`,
`uplink/downlink hbh srtcp key|salt`, `warp auth key|salt`, `e2e sframe key`) sits
next to `derive_hbh_srtp_key` in the WASM [2][7]; SFrame (AES-GCM) is a separate
per-frame E2EE layer whose exact deployment is still being pinned by wacrg [1].

### 5.3 Audio
* PT 120 (121 also seen on rx), 16 kHz mono **Opus SILK WB, 60 ms frames**
  (TOC `0x58`, ~87–102 B), 960 samples/tick, 16-byte RTP header with 0xdebe stub
  (X=0). DTX frames use a 20-byte header with extension word `0x30010000`.
* MLow (Meta's proprietary 16 kHz codec, 0x48/0x50 TOC family) is negotiated via
  capability byte 5; native MLow requires an external encoder (`CALL_MLOWENC`),
  otherwise standard Opus is used [1][7].
* Outbound: FFmpeg decodes any input (file/URL/device) to Ogg Opus, `OggOpusDemuxer`
  extracts whole frames (never fixed-size slicing), `_tick()` paces at 60 ms.
* Inbound: `_onRelayPacket` authenticates and decrypts RTP, emits `rtp` with
  `{ header, payload, participantId, verified, groupWrapped }`.

### 5.4 Video — implemented in this pass
Framing from `meowcaller/rtp` / WaCalls / `whatsapp-rust` [3]:
* PT **97**, H.264 Constrained Baseline in Annex B, 90 kHz clock, stride
  `round(duration_ms * 90)` (default 3000 = 30 fps); sequence starts at 1.
* All packets of one access unit share a timestamp; **marker on the last packet**;
  frame number (first packet only), transport sequence, and `MediaFrameInfo`
  (`0x08` IDR / `0x20` delta, low 2 bits = CVO display orientation clockwise
  quarter turns) ride in a one-byte-header **0xdebe video extension**.
* Extension layout: `30|frameInfo(1|3B) 51+bw(2B) 61+shortOffset(2B) 91+transportSeq(2B)`,
  zero-padded to 4 bytes → **28-byte header** (32 bytes when frame number present).
* The complete compacted Annex-B access unit (SPS/PPS/SEI + VCL, AUDs stripped) is
  treated as one NAL and fragmented with RFC 6184 **FU-A** into ≤800-byte payloads
  (S/E bits on first/last fragment); small NALs go as single-NAL payloads.
* Encrypted as a second WARP pipeline on `videoSsrc` (`slot 2`),
  with its own send ROC tracker and E2E-SRTP keys from the same callKey.

`WACallMediaSession` now exposes `sendVideoFrame`, `streamVideo`, `stopVideo`,
`streamMedia`, `_startFfmpegVideo` (FFmpeg → Annex-B → `H264AnnexBFrameSplitter` →
33 ms pacing), presets `144p…1080p`, and `connectCall`/`joinGroupCall` honor
`videoInput`, `videoQuality`, `{ audio, video }` and `{ audio: false }`.

---

## 6. Changes to baileys-mod in this pass

| File | Change |
|---|---|
| `lib/Utils/call-media.js` | Added `encodeVideoRtpExtension`, `VideoRtpStream`, `splitAnnexB`, `auHasIdr`, `compactAnnexB`, `packageH264Nalu`, `H264AnnexBFrameSplitter`, `DEFAULT_VIDEO_QUALITY`, `VIDEO_PRESETS`; video header support in `encodeRtpHeader`; `WACallMediaSession.sendVideoFrame/streamVideo/stopVideo/streamMedia` + independent video ROC/SSRC/ffmpeg pipeline; `extractCandidates` sorting; removed hardcoded `/home/user/opus_mlow/mlowenc` (now `CALL_MLOWENC` or PATH) and hardcoded `/home/user/wa-web-study/*.jsonl` capture files (now `CALL_CAPTURE_DIR`, off by default). |
| `lib/Socket/messages-recv.js` | `connectCall` now resolves audio/video sources from string input, `{ audio, video }`, `videoInput`, `videoQuality`, `audio: false`, for both fresh and reused live sessions; `joinGroupCall` inherits via option pass-through. |
| `tests/call.test.js` | Repaired 15 stale tests left behind by the upstream WARP/E2E rewrite (deferred `<accept>` semantics, eager `<preaccept>`, DataChannel/STUN allocate path, E2E-SRTP/WARP crypto); 26/26 pass. |
| `tests/call-video.test.cjs`, `tests/call-connect.test.cjs` | 13 new tests: extension/header bytes, PT-97 sequencer, Annex-B splitting across 1-byte chunks, FU-A reassembly, WARP-authenticated video frame round-trip, `connectCall` media wiring; 13/13 pass. |

Verification commands (Node 20.20.2, this sandbox):
```
NODE_OPTIONS=--max-old-space-size=900 npx jest tests/call.test.js --runInBand --forceExit --silent
node tests/call-video.test.cjs
node tests/call-connect.test.cjs
```
`NODE_OPTIONS` is only needed in this 2 GB sandbox; plain `jest` OOMs transforming
`WAProto` without a heap cap.

**Not verified:** no live WhatsApp account/relay in this environment, so the video
send path is pinned to the recovered framing and local KATs but has not been
observed on a live call; upstream notes the same caveat for MLow native encoding
and group rekey orchestration [7]. `ffmpeg` and the external `mlowenc` binary are
not installed here, so FFmpeg transcode was not executed.

---

## Primary sources

1. [1] WhatsApp Calls Research Group — normative spec (SIG-01…SIG-15, crypto, encodings, relay), https://wacrg.org/ ; call key https://wacrg.org/spec/crypto/call-key/ ; methodology https://wacrg.org/methodology/
2. [2] Salman Ansari, *Reverse engineering WhatsApp calls* (ABProps gating, WASM loader, WAP base64, encrypted call key), https://hisalman.in/blog/reverse-engineering-whatsapp-calls
3. [3] purpshell/meowcaller — Go reference + `rtp` package + datasheets (`srtp-warp`, `srtp-e2e`, `group-media-key-epoch`, `group-media-receive`), https://github.com/purpshell/meowcaller ; https://pkg.go.dev/github.com/purpshell/meowcaller/rtp
4. [4] VALLEY-STUDIOS/valley-baileys — pure-JS call stack (signaling, WARP, group roster/epoch, forwarding header), https://github.com/VALLEY-STUDIOS/valley-baileys
5. [5] IarChep/baileys-cpp — independent C++ port with voice/video (DTLS/SCTP, MLow, H.264 Annex B), https://github.com/IarChep/baileys-cpp
6. [6] WhiskeySockets/Baileys v7.2.0 release notes (`baileys-voip`, `setCallStanzaHandler`), https://baileys.wiki/release-notes/v7-2-0
7. [7] AlexaInc/baileys-mod `CALLS.md` (live-verified relay/rekey/capability notes), https://github.com/AlexaInc/baileys-mod/blob/main/CALLS.md
8. [8] meowcaller `datasheets/group-media-key-epoch.md` / `group-media-receive.md` (epoch distribution, PID assignment, SSRC derivation), https://github.com/purpshell/meowcaller/tree/main/datasheets
