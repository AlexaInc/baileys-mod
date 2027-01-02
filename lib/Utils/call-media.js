"use strict"

const fs = require("fs")

/**
 * call-media.js — WhatsApp call media transport.
 *
 * Part of @alexainc/baileys-mod — https://github.com/Alexainc/baileys-mod
 * Author: hansaka@alexainc (media stack rework)
 *
 * IMPLEMENTS THE REAL WHATSAPP WEB MEDIA PATH (verified against the wacrg
 * protocol spec and purpshell/meowcaller reference implementation):
 *
 *   signaling ──► <relay> block (te2 endpoints, relay <key>, indexed <token>s)
 *   transport  ──► UDP ─► DTLS ─► SCTP ─► pre-negotiated DataChannel ("pre-negotiated", id 0)
 *   session    ──► STUN Allocate (0x0003) + WhatsApp consent ping (0x0801) at 1 Hz
 *   media      ──► RTP (PT 120, 16-byte WARP header, ext profile 0xdebe)
 *                  ─► E2E SRTP (AES-128-CTR, keys = HKDF(callKey, info=participant LID))
 *                  ─► 4-byte WARP MESSAGE-INTEGRITY tag (HMAC-SHA1, SRTP auth key)
 *   control    ──► compound SRTCP SR+SDES every 1500 ms (labels 0x03/0x04/0x05)
 *
 * The old implementation (plain UDP socket + STUN binding checks + SRTP keyed
 * with "hbh srtp key" labels) did not match WhatsApp's transport at all — the
 * relay only speaks DTLS/SCTP/DataChannel, and the E2E SRTP keys are
 * participant-scoped. That is why calls never produced audio.
 *
 * Crypto KATs (srtp/testdata/kats.json from meowcaller) are replayed in
 * tests/call.test.js to pin this implementation byte-for-byte.
 */

const crypto = require("crypto")
const dgram = require("dgram")
const net = require("net")
const tls = require("tls")
const path = require("path")
const { spawn } = require("child_process")
const { EventEmitter } = require("events")

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const STUN_MAGIC = 0x2112a442
const STUN_FINGERPRINT_XOR = 0x5354554e
const STUN_XOR_PORT = 0x2112
const STUN_XOR_ADDR = Buffer.from([0x21, 0x12, 0xa4, 0x42])

const STUN_MSG_BINDING_REQUEST = 0x0001
const STUN_MSG_ALLOCATE_REQUEST = 0x0003
const STUN_MSG_BINDING_SUCCESS = 0x0101
const STUN_MSG_ALLOCATE_SUCCESS = 0x0103
const STUN_MSG_ALLOCATE_ERROR = 0x0113
const STUN_MSG_WHATSAPP_PING = 0x0801
const STUN_MSG_WHATSAPP_PONG = 0x0802

const ATTR_MESSAGE_INTEGRITY = 0x0008
const ATTR_FINGERPRINT = 0x8028
const ATTR_RELAY_TOKEN = 0x4000
const ATTR_RECEIVER_SUBSCRIPTIONS = 0x4021
const ATTR_STREAM_DESCRIPTORS = 0x4024
const ATTR_WASM_RELAY_ENDPOINT = 0x0016
const ATTR_SENDER_SUBSCRIPTIONS_V2 = 0x4025
const ATTR_PARTICIPANT_COUNT = 0x805a

/** RTP payload types (WhatsApp). Audio Opus = 120 (121 also accepted on rx). */
const RTP_PT_OPUS = 120
const RTP_PT_APP_DATA = 119
const RTP_PT_H264 = 97
/** WhatsApp RTP extension profile (RFC 8285 one-word form). */
const RTP_EXT_PROFILE = 0xdebe
const RTP_VIDEO_CLOCK = 90000
const RTP_HEADER_VIDEO_SIZE = 28
/** Max H.264 RTP payload (WhatsApp / WaCalls / meowcaller). */
const VIDEO_MTU_PAYLOAD = 800
const VIDEO_FRAME_INFO_IDR = 0x08
const VIDEO_FRAME_INFO_DELTA = 0x20
const VIDEO_DEFAULT_TS_STRIDE = RTP_VIDEO_CLOCK / 30

/** Named video quality presets (pytgcalls style). */
const VIDEO_PRESETS = {
    "144p": { width: 256, height: 144, bitrate: "150k", fps: 24 },
    "240p": { width: 426, height: 240, bitrate: "300k", fps: 24 },
    "360p": { width: 640, height: 360, bitrate: "500k", fps: 30 },
    "480p": { width: 854, height: 480, bitrate: "900k", fps: 30 },
    "720p": { width: 1280, height: 720, bitrate: "1500k", fps: 30 },
    "1080p": { width: 1920, height: 1080, bitrate: "2500k", fps: 30 },
}
const DEFAULT_VIDEO_QUALITY = {
    codec: "libx264",
    profile: "baseline",
    bitrate: "500k",
    width: 640,
    height: 360,
    fps: 30,
    gop: 30,
    mtu: VIDEO_MTU_PAYLOAD,
}

// Native smpl/MLow encoder CLI: stdin s16le 16k mono PCM → stdout
// u16-BE-length-prefixed native 60 ms MLow frames (TOC 0x50).
// Resolution order (library-internal, works for every OS/arch — no
// download or manual setup needed):
//   1. CALL_MLOWENC env override
//   2. bundled binary for this platform+arch:
//      tools/mlowenc/bin/<platform>-<arch>/mlowenc[.exe]
//      (linux/windows/macos × amd64/arm64 — shipped in this repo & npm tarball)
//   3. legacy flat tools/mlowenc/bin/mlowenc[.exe]
//   4. "mlowenc" on PATH
const MLOWENC_BIN = (() => {
    if (process.env.CALL_MLOWENC) return process.env.CALL_MLOWENC
    const exe = process.platform === "win32" ? "mlowenc.exe" : "mlowenc"
    // Node platform/arch names -> bundled dir names (win32->windows, x64->amd64)
    const platName = process.platform === "win32" ? "windows" : process.platform
    const archName = process.arch === "x64" ? "amd64" : process.arch
    const binDir = path.join(__dirname, "..", "..", "tools", "mlowenc", "bin")
    const candidates = [
        path.join(binDir, `${platName}-${archName}`, exe),
        path.join(binDir, exe),
    ]
    for (const bundled of candidates) {
        try {
            if (fs.existsSync(bundled)) {
                if (process.platform !== "win32") { try { fs.chmodSync(bundled, 0o755) } catch { /* best effort */ } }
                return bundled
            }
        } catch { /* try next candidate */ }
    }
    return "mlowenc"
})()
const MLOW_BITRATE = 12000

/** Optional wire-frame capture directory (off unless CALL_CAPTURE_DIR is set). */
const CAPTURE_DIR = process.env.CALL_CAPTURE_DIR || ""
const RTP_HEADER_SIZE = 16
const RTP_HEADER_DTX_SIZE = 20
const RTP_EXT_DTX_WORD = 0x30010000

/** Audio: Opus CELT, mono, 16 kHz, 60 ms packets (960 samples).
 * ffmpeg encodes 20 ms CELT frames (CELT tops out at 20 ms — required for
 * the MLOW escape); _tick groups triples into ONE 60 ms multiframe packet,
 * matching the negotiated cadence (their MLow client sends 0xbb = config-23
 * code-3 3x20ms multiframes — the same shape — and its receiver paces by
 * 60 ms/960-sample steps). */
const AUDIO_SAMPLE_RATE = 16000
const AUDIO_FRAME_SAMPLES = 960
/** AUDIO_FRAME_MS is the WIRE cadence: one 60 ms packet per tick. */
const AUDIO_FRAME_MS = 60
// Canonical tiny Opus silence frame holding a seamless pause when no
// encoder-matched idle-silence payload is cached. Starting a track
// force-resets the pipeline (clearing that cache), so during playback
// the cache is normally null -- routing paused ticks to the song frames
// in that case was the "pause does not pause" regression.
const OPUS_SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe])
// Frame-queue watermarks for producer backpressure. ffmpeg/mlowenc encode
// far faster than the 60ms send timer drains, so without flow control the
// queue pins at the hard cap and encoded frames get dropped mid-song --
// content vanishes while RTP timestamps advance, heard as the song
// racing ahead at high speed on long tracks. Pause the producing stream
// at HIGH_WATER, resume at LOW_WATER; the hard cap is last-resort only.
const FRAME_QUEUE_HIGH_WATER = 12000
const FRAME_QUEUE_LOW_WATER = 4000
const FRAME_QUEUE_HARD_CAP = 20000
/** ENCODER_FRAME_MS / FRAMES_PER_PACKET shape what ffmpeg is asked for and
 * how frames map to packets. Captured from the REAL client's stream
 * (2026-09-10 15:53 inbound call dump): WhatsApp "opus" on PT 120 is
 * SILK WB (16 kHz) SINGLE 60 ms frames — TOC 0x58 = config 11, code 0,
 * ~87-102 B, ts step 960, 16-byte header with the 0xdebe stub. A SILK
 * decoder cannot decode the CELT frames (config 23) we used to send —
 * they half-decode as continuous glitching. So: -application voip makes
 * libopus emit SILK, one 60 ms frame per packet, no grouping. (The CELT
 * 20ms→multiframe path remains for a future true-MLow/escape mode.)
 * Do NOT tie ENCODER_FRAME_MS to AUDIO_FRAME_MS blindly: asking CELT
 * (lowdelay) for 60 ms makes ffmpeg emit its own code-3 multiframes. */
const ENCODER_FRAME_MS = 60
const FRAMES_PER_PACKET = 1

const WARP_MI_TAG_LEN = 4
const SRTCP_AUTH_TAG_LEN = 10

/** Fixed capability blobs (wacrg SIG-01/SIG-04). */
const CAPABILITY_OFFER = Buffer.from([0x01, 0x05, 0xf7, 0x09, 0xe0, 0xbb, 0x13])
const CAPABILITY_PREACCEPT = Buffer.from([0x01, 0x05, 0xf7, 0x09, 0xe0, 0xbb, 0x07])

/** The WhatsApp relay DTLS certificate fingerprint used for the synthetic SDP. */
const RELAY_DTLS_FINGERPRINT =
    "F9:CA:0C:98:A3:CC:71:D6:42:CE:5A:E2:53:D2:15:20:D3:1B:BA:D8:57:A4:F0:AF:BE:0B:FB:F3:6B:0C:A0:68"

/** The 9 relay stream slots in the order the allocate must advertise them. */
const RELAY_STREAM_SLOT_WORDS = [0, 1, 4, 2, 3, 5, 7, 8, 6]
/** Slot word for a participant's video SSRC (audio is slot 0). */
const VIDEO_SLOT_WORD = 2
/** Slot word for RTC app-data (reactions etc). */
const APP_DATA_SLOT_WORD = 6
const HBH_FEC_TX_SLOT_WORD = 7
const HBH_FEC_RX_SLOT_WORD = 8

const DEFAULT_AUDIO_QUALITY = {
    codec: "libopus",
    bitrate: "16k",
    sampleRate: AUDIO_SAMPLE_RATE,
    channels: 1,
    frameDuration: ENCODER_FRAME_MS,
    // voip = SILK-only: the REAL WhatsApp client on PT 120 sends SILK WB
    // 16kHz single 60ms frames (captured 2026-09-10: TOC 0x58 = config 11,
    // ~87-102B) and its decoder is a SILK decoder — CELT frames (lowdelay,
    // configs 16-31) half-decode as glitching. Their frames ≈ 12-13 kbps.
    application: "voip",
}

/** Named audio quality presets ("multi quality support").
 *  speech (default) = SILK-WB 16 kHz mono voip (native MLow encoder for
 *  MLow peers). The music* presets force the CELT-escape path (standard
 *  Opus carried through the MLow in-profile escape), which the peer
 *  decodes as full Opus -- far better for song playback:
 *    music      WB  16 kHz mono    24k  (original CELT-escape tuning)
 *    music-plus WB  16 kHz mono    32k
 *    music-stereo FB 48 kHz stereo 64k
 *    music-hd   FB  48 kHz mono    64k  (live-verified clear 2027-01-01)
 *    music-hd-96 FB 48 kHz mono    96k
 *    music-max  FB  48 kHz stereo  96k
 *    music-max-128 FB 48 kHz stereo 128k (experimental top tier)
 *  speech-hd = SILK-WB 32k (governs non-MLow peers; MLow peers keep native).
 *  Explicit per-track fields override the preset field-by-field;
 *  CALL_OPUS_BITRATE / CALL_OPUS_SAMPLE_RATE envs override both in escape
 *  mode; CALL_OPUS_ESCAPE=1 or CALL_AUDIO_PRESET=<name> select w/o code. */
const AUDIO_QUALITY_PRESETS = {
    speech: { codec: "libopus", bitrate: "16k", sampleRate: 16000, channels: 1, frameDuration: 60, application: "voip" },
    "speech-hd": { codec: "libopus", bitrate: "32k", sampleRate: 16000, channels: 1, frameDuration: 60, application: "voip" },
    music: { codec: "libopus", bitrate: "24k", sampleRate: 16000, channels: 1, frameDuration: 20, application: "lowdelay", escape: true },
    "music-plus": { codec: "libopus", bitrate: "32k", sampleRate: 16000, channels: 1, frameDuration: 20, application: "lowdelay", escape: true },
    "music-stereo": { codec: "libopus", bitrate: "64k", sampleRate: 48000, channels: 2, frameDuration: 20, application: "lowdelay", escape: true },
    "music-hd": { codec: "libopus", bitrate: "64k", sampleRate: 48000, channels: 1, frameDuration: 20, application: "lowdelay", escape: true },
    "music-hd-96": { codec: "libopus", bitrate: "96k", sampleRate: 48000, channels: 1, frameDuration: 20, application: "lowdelay", escape: true },
    "music-max": { codec: "libopus", bitrate: "96k", sampleRate: 48000, channels: 2, frameDuration: 20, application: "lowdelay", escape: true },
    "music-max-128": { codec: "libopus", bitrate: "128k", sampleRate: 48000, channels: 2, frameDuration: 20, application: "lowdelay", escape: true },
}

/** Resolve an audioQuality option + env into the effective encoder config.
 *  Returns { q, escape, preset }: `escape` = use the CELT-escape path
 *  (3x20ms groupings + mlowEscapeOpus wrapping for MLow peers) instead of
 *  the native MLow/SILK path. Precedence: explicit `escape` field >
 *  CALL_OPUS_ESCAPE=1 > preset.escape; bitrate in escape mode:
 *  CALL_OPUS_BITRATE > explicit > preset > "24k". Pure -- unit-tested. */
function resolveAudioQuality(audioQuality, env = process.env) {
    const aq = audioQuality || {}
    const presetName = aq.preset || env.CALL_AUDIO_PRESET || null
    const preset = (presetName && AUDIO_QUALITY_PRESETS[presetName]) || null
    const q = { ...DEFAULT_AUDIO_QUALITY, ...(preset || {}), ...aq }
    delete q.preset
    let escape
    if (aq.escape !== undefined) escape = !!aq.escape
    else if (env.CALL_OPUS_ESCAPE === "1") escape = true
    else escape = !!(preset && preset.escape)
    if (escape) {
        q.frameDuration = 20
        q.application = "lowdelay"
        q.bitrate = env.CALL_OPUS_BITRATE || aq.bitrate || (preset && preset.bitrate) || "24k"
        if (env.CALL_OPUS_SAMPLE_RATE) q.sampleRate = +env.CALL_OPUS_SAMPLE_RATE || q.sampleRate
    }
    return { q, escape, preset: preset ? presetName : null }
}

// ---------------------------------------------------------------------------
// HKDF / AES-CM KDF / E2E SRTP
// ---------------------------------------------------------------------------

/** HKDF-SHA256 (RFC 5869). salt may be empty/undefined. */
function hkdfSha256(salt, ikm, info, length) {
    const prk = crypto.createHmac("sha256", salt && salt.length ? salt : Buffer.alloc(32))
        .update(ikm).digest()
    const infoBuf = Buffer.isBuffer(info) ? info : Buffer.from(String(info))
    const blocks = Math.ceil(length / 32)
    const okm = Buffer.alloc(blocks * 32)
    let prev = Buffer.alloc(0)
    for (let i = 1; i <= blocks; i++) {
        prev = crypto.createHmac("sha256", prk)
            .update(prev).update(infoBuf).update(Buffer.from([i])).digest()
        prev.copy(okm, (i - 1) * 32)
    }
    return okm.subarray(0, length)
}

/** libsrtp AES-CM PRF: IV = masterSalt (14B, label XORed into byte 7) zero-padded to 16. */
function aesCmKdf(masterKey, masterSalt, label, length) {
    const iv = Buffer.alloc(16)
    masterSalt.copy(iv, 0, 0, 14)
    iv[7] ^= label
    const cipher = crypto.createCipheriv("aes-128-ctr", masterKey, iv)
    return Buffer.concat([cipher.update(Buffer.alloc(length)), cipher.final()]).subarray(0, length)
}

/** Derive master(46) = key(16)||salt(14)||unused(16) with HKDF(callKey, zeros, participantLid). */
function deriveE2eMaster(callKey, participantLid) {
    return hkdfSha256(Buffer.alloc(32), callKey.subarray(0, 32), Buffer.from(participantLid), 46)
}

/** E2E SRTP session keys from a 46-byte master (labels 0x00/0x01/0x02). */
function e2eKeysFromMaster(master, cipherLabel = 0x00, authLabel = 0x01, saltLabel = 0x02) {
    const masterKey = master.subarray(0, 16)
    const masterSalt = master.subarray(16, 30)
    return {
        cipherKey: aesCmKdf(masterKey, masterSalt, cipherLabel, 16),
        authKey: aesCmKdf(masterKey, masterSalt, authLabel, 20),
        salt: aesCmKdf(masterKey, masterSalt, saltLabel, 14),
    }
}

/** E2E SRTP keys (labels 0/1/2) from callKey for one participant. */
function deriveE2eKeys(callKey, participantLid) {
    return e2eKeysFromMaster(deriveE2eMaster(callKey, participantLid))
}

/** E2E SRTCP keys (labels 3/4/5) from callKey for one participant. */
function deriveE2eSrtcpKeys(callKey, participantLid) {
    return e2eKeysFromMaster(deriveE2eMaster(callKey, participantLid), 0x03, 0x04, 0x05)
}

/**
 * E2E RTP IV: the 14-byte salt right-aligned into 16 bytes (offset 2),
 * SSRC XORed into bytes 4..7, the 48-bit packet index into bytes 8..13.
 * (NOT the RFC 3711 layout — WhatsApp's E2E context differs from HBH.)
 */
function buildE2eRtpIV(salt, ssrc, roc, seq) {
    const iv = Buffer.alloc(16)
    const off = 14 - salt.length
    salt.copy(iv, off, 0, salt.length)
    iv[4] ^= (ssrc >>> 24) & 0xff
    iv[5] ^= (ssrc >>> 16) & 0xff
    iv[6] ^= (ssrc >>> 8) & 0xff
    iv[7] ^= ssrc & 0xff
    const packetIndex = roc * 0x10000 + seq
    const hi16 = (packetIndex / 0x100000000) & 0xffff
    const lo32 = packetIndex >>> 0
    iv[8] ^= (hi16 >>> 8) & 0xff
    iv[9] ^= hi16 & 0xff
    iv[10] ^= (lo32 >>> 24) & 0xff
    iv[11] ^= (lo32 >>> 16) & 0xff
    iv[12] ^= (lo32 >>> 8) & 0xff
    iv[13] ^= lo32 & 0xff
    return iv
}

/** AES-128-CTR over the RTP payload (symmetric). */
function cryptPayload(keys, ssrc, seq, roc, payload) {
    const iv = buildE2eRtpIV(keys.salt, ssrc, roc, seq)
    const cipher = crypto.createCipheriv("aes-128-ctr", keys.cipherKey, iv)
    return Buffer.concat([cipher.update(payload), cipher.final()])
}

/** 4-byte WARP MESSAGE-INTEGRITY tag: HMAC-SHA1(authKey, packet || roc_be32)[0..4]. */
function computeWarpMITag(authKey, packetWithoutTag, roc, tagLen = WARP_MI_TAG_LEN) {
    const rocBuf = Buffer.alloc(4)
    rocBuf.writeUInt32BE(roc >>> 0, 0)
    return crypto.createHmac("sha1", authKey)
        .update(packetWithoutTag).update(rocBuf).digest().subarray(0, tagLen)
}

// ---------------------------------------------------------------------------
// Participant IDs & SSRC derivation
// ---------------------------------------------------------------------------

/** Normalize a JID into the E2E-SRTP participant id (device-qualified LID). */
function formatParticipantId(jid) {
    if (typeof jid !== "string") return ""
    let bare = String(jid).split("/")[0].trim()
    if (!bare) return ""
    if (!bare.includes("@") || bare.startsWith("@")) return bare
    const at = bare.lastIndexOf("@")
    const user = bare.slice(0, at)
    const domain = bare.slice(at + 1)
    if (user.includes(":")) return bare
    if (domain === "lid") return `${user}:0@${domain}`
    return bare
}

/**
 * Participant id for OUR OWN key material — ROLE-AWARE (2026-09-10, packet-proven both ways):
 *
 *  • CALLER role (we placed the call): `<lid-user>:0@lid` — the remote web
 *    caller's own SSRCs AND send keys both matched the :0 derivation
 *    (calls 005363AC / 0008C38E: SSRCs 3023015326 / 905952313 = slot0 of
 *    ':0@lid', and its ':30@lid' candidate key FAILED while ':0' verified).
 *
 *  • ANSWERER role (we picked up): OUR REAL DEVICE JID, suffix kept — the
 *    web answerer's SSRC in our outgoing call 272736FC was slot0 of
 *    '12345678901234:30@lid' (its actual device), NOT ':0'; the rust
 *    (session.rs `rekey_recv`) confirms: "a multi-device callee answers
 *    from one device and encrypts under its OWN participant id". Sending
 *    with the :0 key in the answerer role is why the peer could NEVER
 *    decrypt our audio (total one-way silence while our recv verified).
 *
 *  • CALLER role: we announce OUR DEVICE JID as call-creator in the offer
 *    (me.lid, e.g. ':1@lid'), and the rust callee derives the caller's
 *    stream key from call_creator — so the caller also keys under its
 *    real device jid. (The web CALLER keys ':0' — 11:57 proof — while
 *    announcing creator ':30'; but WE control what we announce, and we
 *    announce our device jid, so we key the same jid we announce.)
 *
 * Group calls keep the :0 form (the group epoch model keys on :0 ids).
 */
function selfKeyId(jid, { answerer = false, zeroForm = false } = {}) {
    if (typeof jid !== "string") return ""
    const bare = String(jid).split("/")[0].trim()
    if (!bare) return ""
    if (!bare.includes("@")) return bare
    const at = bare.lastIndexOf("@")
    const user = bare.slice(0, at)
    const domain = bare.slice(at + 1)
    if (user.includes(":")) {
        // [empirical, 2026-09-11] the CALLER sends E2E media keyed under the
        // normalized "<lid>:0@lid" form — the phone's caller-role SRTCP
        // verified under :0@lid — while the ANSWERER keys under its real
        // device suffix (their :30@lid verified on calls we placed). Keying
        // our outbound as caller under the real device produced
        // energy-correct noise at the peer ("scratchy record"): the tag
        // authenticates ciphertext, so a wrong HKDF info decrypts to garbage
        // that still passes auth.
        if (zeroForm) return `${user.split(":")[0]}:0@${domain}`
        return bare
    }
    return `${user}:0@${domain}`
}

/** Candidate participant ids to try on the receive path (bare + qualified). */
function participantIdVariants(jid) {
    const out = []
    const seen = new Set()
    const push = (s) => {
        const t = String(s || "").trim()
        if (t && !seen.has(t)) { seen.add(t); out.push(t) }
    }
    if (typeof jid !== "string") return out
    const bare = jid.split("/")[0].trim()
    push(bare)
    push(formatParticipantId(jid))
    const at = bare.lastIndexOf("@")
    if (at > 0) {
        const user = bare.slice(0, at)
        const domain = bare.slice(at + 1)
        if (domain === "lid" && user.includes(":")) {
            const base = user.split(":")[0]
            push(`${base}:0@${domain}`)
            push(`${base}@${domain}`)
        }
    }
    return out
}

/**
 * Deterministic per-participant/stream SSRC:
 * HKDF-SHA256(salt = slotWord LE32, ikm = callId, info = participantLid, 4), read LE.
 */
function deriveParticipantSsrc(callId, participantLid, slotWord) {
    const salt = Buffer.alloc(4)
    salt.writeUInt32LE(slotWord >>> 0, 0)
    const okm = hkdfSha256(salt, Buffer.from(callId), Buffer.from(participantLid), 4)
    return okm.readUInt32LE(0)
}

/** All 9 relay stream SSRCs in slot order. */
function deriveRelayStreamSsrcs(callId, participantLid) {
    return RELAY_STREAM_SLOT_WORDS.map((slot) => deriveParticipantSsrc(callId, participantLid, slot))
}

/** Randomize the 3 auxiliary (video-ish) slots 6..8, keeping uniqueness. */
function prepareRelayStreamSsrcs(ssrcs) {
    const used = new Set(ssrcs.slice(0, 6).filter((s) => s !== 0))
    const out = ssrcs.slice()
    for (let i = 6; i < out.length; i++) {
        for (let attempt = 0; attempt < 64; attempt++) {
            const candidate = crypto.randomBytes(4).readUInt32LE(0)
            if (candidate === 0 || used.has(candidate)) continue
            out[i] = candidate
            used.add(candidate)
            break
        }
    }
    return out
}

// ---------------------------------------------------------------------------
// Minimal protobuf writer (uvarint / length-delimited)
// ---------------------------------------------------------------------------

function uvarintBuf(n) {
    const out = []
    let v = n
    do {
        let b = v & 0x7f
        v = Math.floor(v / 128)
        if (v > 0) b |= 0x80
        out.push(b)
    } while (v > 0)
    return Buffer.from(out)
}

function pbVarint(field, value) {
    return Buffer.concat([Buffer.from([(field << 3) | 0]), uvarintBuf(value)])
}

function pbLenDelim(field, value) {
    const v = Buffer.isBuffer(value) ? value : Buffer.from(value)
    return Buffer.concat([Buffer.from([(field << 3) | 2]), uvarintBuf(v.length), v])
}

// ---------------------------------------------------------------------------
// STUN
// ---------------------------------------------------------------------------

function stunPad4(n) {
    return (4 - (n % 4)) % 4
}

function stunAttr(type, value) {
    const pad = stunPad4(value.length)
    const h = Buffer.alloc(4)
    h.writeUInt16BE(type, 0)
    h.writeUInt16BE(value.length, 2)
    return Buffer.concat([h, value, Buffer.alloc(pad)])
}

function stunPseudoHeader(msgType, msgLen, txId) {
    const h = Buffer.alloc(20)
    h.writeUInt16BE(msgType, 0)
    h.writeUInt16BE(msgLen, 2)
    h.writeUInt32BE(STUN_MAGIC, 4)
    txId.copy(h, 8)
    return h
}

/**
 * Encode a STUN message: header + attrs, optional MESSAGE-INTEGRITY
 * (HMAC-SHA1 over pseudo-header + attrs) and optional FINGERPRINT (CRC-32).
 */
function encodeStunRequest(msgType, txId, attrs, integrityKey, includeFingerprint) {
    let body = Buffer.from(attrs)
    if (integrityKey) {
        const msgLen = body.length + 24
        const mac = crypto.createHmac("sha1", integrityKey)
            .update(stunPseudoHeader(msgType, msgLen, txId)).update(body).digest()
        body = Buffer.concat([body, stunAttr(ATTR_MESSAGE_INTEGRITY, mac)])
    }
    if (includeFingerprint) {
        const msgLen = body.length + 8
        const crcInput = Buffer.concat([stunPseudoHeader(msgType, msgLen, txId), body])
        const fp = (crc32(crcInput) ^ STUN_FINGERPRINT_XOR) >>> 0
        const fpb = Buffer.alloc(4)
        fpb.writeUInt32BE(fp, 0)
        body = Buffer.concat([body, stunAttr(ATTR_FINGERPRINT, fpb)])
    }
    const out = Buffer.alloc(20 + body.length)
    out.writeUInt16BE(msgType, 0)
    out.writeUInt16BE(body.length, 2)
    out.writeUInt32BE(STUN_MAGIC, 4)
    txId.copy(out, 8)
    body.copy(out, 20)
    return out
}

/** CRC-32 (reflected IEEE, i.e. zlib's). */
function crc32(buf) {
    let c
    const table = crc32._table || (crc32._table = (() => {
        const t = new Uint32Array(256)
        for (let n = 0; n < 256; n++) {
            c = n
            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
            t[n] = c >>> 0
        }
        return t
    })())
    c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
}

function stunMessageType(data) {
    if (!data || data.length < 2 || (data[0] & 0xc0) !== 0) return null
    return data.readUInt16BE(0)
}

function stunTransactionID(data) {
    if (!data || data.length < 20) return null
    if (data.readUInt32BE(4) !== STUN_MAGIC) return null
    return Buffer.from(data.subarray(8, 20))
}

/** XOR-encode an IPv4:port into the 6-byte STUN form. */
function encodeXorRelayEndpoint(ipv4, port) {
    const octets = String(ipv4).split(".").map(Number)
    if (octets.length !== 4 || octets.some((n) => !(n >= 0 && n <= 255))) return null
    const buf = Buffer.alloc(6)
    buf.writeUInt16BE((port ^ STUN_XOR_PORT) & 0xffff, 0)
    for (let i = 0; i < 4; i++) buf[2 + i] = octets[i] ^ STUN_XOR_ADDR[i]
    return buf
}

/** The WASM attr 0x0016 value: 00 01 + 6-byte XOR endpoint. */
function wasmRelayEndpointAttr(endpointXor) {
    const buf = Buffer.alloc(8)
    buf.writeUInt16BE(1, 0)
    endpointXor.copy(buf, 2)
    return buf
}

/** The 9-SSRC stream-descriptor protobuf (attr 0x4024). */
function createWasmStreamDescriptors(streamSsrcs, hbhFecSsrcs = []) {
    const plan = [
        [0, 0], [0, 1], [0, 2], [1, 0], [1, 1], [1, 2], [2, 0], [2, 1], [2, 2],
    ]
    const parts = []
    for (let i = 0; i < streamSsrcs.length; i++) {
        const ssrc = streamSsrcs[i]
        if (!ssrc) continue
        const [participant, layer] = plan[i] || [0, 0]
        let inner = Buffer.alloc(0)
        if (participant) inner = Buffer.concat([inner, pbVarint(1, participant)])
        if (layer) inner = Buffer.concat([inner, pbVarint(2, layer)])
        inner = Buffer.concat([inner, pbVarint(3, ssrc)])
        parts.push(pbLenDelim(1, inner))
    }
    for (let i = 0; i < hbhFecSsrcs.length; i++) {
        const ssrc = hbhFecSsrcs[i]
        if (!ssrc) continue
        let inner = pbVarint(1, i + 3)
        inner = Buffer.concat([inner, pbVarint(2, 3), pbVarint(3, ssrc)])
        parts.push(pbLenDelim(1, inner))
    }
    return Buffer.concat(parts)
}

function createWasmSenderSubscription(ssrcs, participantPids, video) {
    let packed = Buffer.alloc(0)
    for (const ssrc of ssrcs) {
        if (ssrc) packed = Buffer.concat([packed, uvarintBuf(ssrc)])
    }
    let subscription = pbLenDelim(1, packed)
    for (const pid of participantPids) {
        let participant = pbVarint(1, pid)
        if (video) participant = Buffer.concat([participant, pbVarint(2, 1)])
        subscription = Buffer.concat([subscription, pbLenDelim(2, participant)])
    }
    return pbLenDelim(1, pbLenDelim(1, subscription))
}

function createWasmGroupSenderSubscriptions(streamSsrcs, appDataSsrc, pids) {
    return Buffer.concat([
        createWasmSenderSubscription(streamSsrcs.slice(3, 6), pids, true),
        createWasmSenderSubscription(streamSsrcs.slice(6, 9), [], false),
        createWasmSenderSubscription(streamSsrcs.slice(0, 3), pids, false),
        createWasmSenderSubscription([appDataSsrc], pids, false),
    ])
}

function createWasmGroupReceiverSubscriptions(pids) {
    let out = Buffer.alloc(0)
    for (const pid of pids) {
        out = Buffer.concat([out, pbLenDelim(2, pbVarint(1, pid))])
    }
    return out
}

/**
 * The WASM/Web DataChannel Allocate request:
 *   0x4000 relay token + [0x4025/0x4021 group subscriptions] + 0x4024 stream
 *   descriptors + 0x0016 XOR endpoint + MESSAGE-INTEGRITY (relay key ASCII).
 */
function buildWasmAllocateRequest(txId, relayToken, endpointXor, streamSsrcs, integrityKey, opts = {}) {
    const attrs = [stunAttr(ATTR_RELAY_TOKEN, relayToken)]
    const pids = [...new Set((opts.participantPids || []).filter((p) => Number.isFinite(p)))].sort((a, b) => a - b)

    if (pids.length > 0) {
        const descriptors = pids.length > 1 && opts.hbhFecSsrcs
            ? createWasmStreamDescriptors(streamSsrcs, opts.hbhFecSsrcs)
            : createWasmStreamDescriptors(streamSsrcs)
        attrs.push(stunAttr(ATTR_SENDER_SUBSCRIPTIONS_V2,
            createWasmGroupSenderSubscriptions(streamSsrcs, opts.appDataSsrc || 0, pids)))
        attrs.push(stunAttr(ATTR_RECEIVER_SUBSCRIPTIONS,
            createWasmGroupReceiverSubscriptions(pids)))
        attrs.push(stunAttr(ATTR_STREAM_DESCRIPTORS, descriptors))
        attrs.push(stunAttr(ATTR_PARTICIPANT_COUNT, uvarintBuf(pids.length)))
    } else {
        attrs.push(stunAttr(ATTR_STREAM_DESCRIPTORS, createWasmStreamDescriptors(streamSsrcs)))
    }
    attrs.push(stunAttr(ATTR_WASM_RELAY_ENDPOINT, wasmRelayEndpointAttr(endpointXor)))
    return encodeStunRequest(STUN_MSG_ALLOCATE_REQUEST, txId, Buffer.concat(attrs), integrityKey, false)
}

/** WhatsApp consent ping: type 0x0801, 20-byte header, empty body. */
function buildWhatsappPing() {
    const out = Buffer.alloc(20)
    out.writeUInt16BE(STUN_MSG_WHATSAPP_PING, 0)
    out.writeUInt32BE(STUN_MAGIC, 4)
    crypto.randomBytes(12).copy(out, 8)
    return out
}

/** Binding-success reply to a relay binding request (MI + FINGERPRINT). */
function buildBindingSuccess(request, integrityKey) {
    const mt = stunMessageType(request)
    if (mt !== STUN_MSG_BINDING_REQUEST || !integrityKey || !integrityKey.length) return null
    const txId = stunTransactionID(request)
    if (!txId) return null
    return encodeStunRequest(STUN_MSG_BINDING_SUCCESS, txId, Buffer.alloc(0), integrityKey, true)
}

// ---------------------------------------------------------------------------
// RTP framing (WhatsApp 16/20-byte WARP headers)
// ---------------------------------------------------------------------------

const OPUS_PRIMING_FRAME_1 = Buffer.from([
    0x12, 0x36, 0x26, 0x2b, 0x4a, 0xc8, 0x2b, 0x09, 0xc9, 0x1f, 0x34, 0xc2, 0xd6, 0x7a, 0x01, 0x73, 0x1b, 0x2e,
])
const OPUS_PRIMING_FRAME_2 = Buffer.from([0x90, 0xb8, 0x14, 0x14, 0xc4])

function isOpusDtxPayload(payload) {
    if (!payload || !payload.length) return false
    if (payload.length === 1) {
        const b = payload[0]
        return b === 0x10 || b === 0x88 || b === 0x90
    }
    if (payload.length > 15) return false
    const b0 = payload[0]
    if ((b0 & 0xf8) === 0x08 || b0 === 0x0a) return true
    return (b0 & 0xf0) === 0x30 && payload.length <= 6
}

function isOpusPrimingPayload(payload) {
    return !!payload && (payload.equals(OPUS_PRIMING_FRAME_1) || payload.equals(OPUS_PRIMING_FRAME_2))
}

/** Total RTP header length (12 + CSRC + extension); null if malformed. */
function rtpHeaderByteLength(data) {
    if (!data || data.length < 12) return null
    if ((data[0] >> 6) !== 2) return null
    const cc = data[0] & 0x0f
    let headerLen = 12 + cc * 4
    if (data.length < headerLen) return null
    if ((data[0] >> 4) & 1) {
        if (data.length < headerLen + 4) return null
        const extWords = (data[headerLen + 2] << 8) | data[headerLen + 3]
        headerLen += 4 + extWords * 4
        if (data.length < headerLen) return null
    } else if (
        data.length >= headerLen + 4
        && data[headerLen] === (RTP_EXT_PROFILE >> 8)
        && data[headerLen + 1] === (RTP_EXT_PROFILE & 0xff)
    ) {
        // [spec rtp-framing] WhatsApp speech packets use the 16-byte header
        // with X=0 but STILL carry the 0xdebe profile block + length word.
        // Detect that fixed block so the payload offset is 16, not 12.
        const extWords = (data[headerLen + 2] << 8) | data[headerLen + 3]
        if (extWords <= 1 && data.length >= headerLen + 4 + extWords * 4) {
            headerLen += 4 + extWords * 4
        }
    }
    return headerLen
}

function parseRtpHeader(data) {
    const len = rtpHeaderByteLength(data)
    if (len === null) return null
    return {
        marker: ((data[1] >> 7) & 1) === 1,
        payloadType: data[1] & 0x7f,
        sequenceNumber: data.readUInt16BE(2),
        timestamp: data.readUInt32BE(4),
        ssrc: data.readUInt32BE(8),
        headerLength: len,
    }
}

/**
 * Encode a WhatsApp RTP header:
 *   16-byte speech (0xdebe ext, 0 words) / 20-byte DTX (1 word),
 *   or 28/32-byte video (0xdebe ext with one-byte-header video metadata).
 */
function encodeRtpHeader({ marker, payloadType, sequenceNumber, timestamp, ssrc, extensionWord, xAlways, videoExtension }) {
    const hasVideoExt = Buffer.isBuffer(videoExtension) && videoExtension.length > 0
    const size = hasVideoExt
        ? RTP_HEADER_SIZE + videoExtension.length
        : (extensionWord !== undefined && extensionWord !== null ? RTP_HEADER_DTX_SIZE : RTP_HEADER_SIZE)
    const buf = Buffer.alloc(size)
    // [spec rtp-framing] speech = 16-byte header with X=0; DTX/piggyback =
    // 20-byte header with X=1 + one extension word. X=1 with zero words is a
    // malformed shape real clients never emit — EXCEPT in MLow mode: captured
    // MLow speech packets from real clients carry X=1 with the 16-byte shape
    // (profile stub + 0 extension words). xAlways selects that for MLow peers.
    buf[0] = 0x80 | ((size > RTP_HEADER_SIZE || xAlways) ? 0x10 : 0x00)
    buf[1] = (payloadType & 0x7f) | (marker ? 0x80 : 0)
    buf.writeUInt16BE(sequenceNumber & 0xffff, 2)
    buf.writeUInt32BE(timestamp >>> 0, 4)
    buf.writeUInt32BE(ssrc >>> 0, 8)
    buf.writeUInt16BE(RTP_EXT_PROFILE, 12)
    if (hasVideoExt) {
        buf.writeUInt16BE(videoExtension.length / 4, 14)
        videoExtension.copy(buf, 16)
    } else if (size === RTP_HEADER_DTX_SIZE) {
        buf.writeUInt16BE(1, 14) // 1 extension word
        buf.writeUInt32BE(extensionWord >>> 0, 16)
    } else {
        buf.writeUInt16BE(0, 14) // 0 extension words
    }
    return buf
}

/** Send-side RTP sequencer: seq starts at 1, ts at 0, +samplesPerPacket. */
class RtpStream {
    constructor(ssrc, samplesPerPacket, warpPiggyback = false) {
        this.ssrc = ssrc
        this.samplesPerPacket = samplesPerPacket
        this.warpPiggyback = warpPiggyback
        this.seq = 1
        this.timestamp = 0
        this.speechStarted = false
        this.audioPacketIndex = 0
    }

    nextPacket(payload, marker = false) {
        const dtx = isOpusDtxPayload(payload)
        const priming = isOpusPrimingPayload(payload)
        const speech = !dtx && !priming
        const useMarker = marker || (speech && !this.speechStarted)
        if (speech) this.speechStarted = true

        let extensionWord = null
        if (dtx) {
            extensionWord = RTP_EXT_DTX_WORD
        } else if (this.warpPiggyback && this.audioPacketIndex >= 2) {
            extensionWord = 0x30010000
        }
        this.audioPacketIndex++

        const header = {
            marker: useMarker,
            payloadType: RTP_PT_OPUS,
            sequenceNumber: this.seq,
            timestamp: this.timestamp,
            ssrc: this.ssrc,
            extensionWord,
        }
        this.seq = (this.seq + 1) & 0xffff
        this.timestamp = (this.timestamp + this.samplesPerPacket) >>> 0
        return header
    }
}

// ---------------------------------------------------------------------------
// Video: WhatsApp 0xdebe metadata extension, PT-97 sequencer, H.264 RFC 6184
// Framing matches meowcaller/rtp + WaCalls (jotadev66), cross-checked against
// whatsapp-rust: all packets of one AU share a 90 kHz timestamp, marker on the
// last packet, and the complete Annex-B access unit is FU-A fragmented as one
// NAL unit with an 800-byte payload budget.
// ---------------------------------------------------------------------------

/** One-byte-header 0xdebe extension for video RTP (12 or 16 bytes). */
function encodeVideoRtpExtension({
    mediaFrameInfo = VIDEO_FRAME_INFO_DELTA,
    frameNumber = null,
    initialBandwidth = 0,
    shortOffset = 0,
    transportSequence = 0,
} = {}) {
    const ext = [0x30 | (frameNumber == null ? 0 : 2), mediaFrameInfo & 0xff]
    if (frameNumber != null) {
        ext.push((frameNumber >>> 8) & 0xff, frameNumber & 0xff)
    }
    const push16 = (v) => ext.push((v >>> 8) & 0xff, v & 0xff)
    ext.push(0x51); push16(initialBandwidth)
    ext.push(0x61); push16(shortOffset)
    ext.push(0x91); push16(transportSequence)
    while (ext.length % 4) ext.push(0)
    return Buffer.from(ext)
}

/** Send-side PT-97 sequencer: seq starts at 1; timestamp advances on AU end. */
class VideoRtpStream {
    constructor(ssrc, tsStride = VIDEO_DEFAULT_TS_STRIDE) {
        this.ssrc = ssrc >>> 0
        this.tsStride = tsStride
        this.seq = 1
        this.timestamp = 0
        this.frameNumber = 1
        this.transportSequence = 0
        this.firstPacket = true
    }

    setTimestampStride(stride) {
        if (Number.isFinite(stride) && stride > 0) this.tsStride = Math.round(stride)
    }

    /** Return the header for one RTP packet of the current access unit. */
    nextPacket(lastInAccessUnit, mediaFrameInfo) {
        const header = {
            marker: !!lastInAccessUnit,
            payloadType: RTP_PT_H264,
            sequenceNumber: this.seq,
            timestamp: this.timestamp >>> 0,
            ssrc: this.ssrc,
            videoExtension: encodeVideoRtpExtension({
                mediaFrameInfo,
                frameNumber: this.firstPacket ? this.frameNumber : null,
                initialBandwidth: 0,
                shortOffset: 0,
                transportSequence: this.transportSequence,
            }),
        }
        this.seq = (this.seq + 1) & 0xffff
        this.transportSequence = (this.transportSequence + 1) & 0xffff
        if (lastInAccessUnit) {
            this.timestamp = (this.timestamp + this.tsStride) >>> 0
            this.frameNumber = (this.frameNumber + 1) & 0xffff
            this.firstPacket = true
        } else {
            this.firstPacket = false
        }
        return header
    }
}

/** Split an Annex-B byte buffer into NAL units (3- or 4-byte start codes). */
function splitAnnexB(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const nalus = []
    let start = -1
    for (let i = 0; i + 2 < buf.length; i++) {
        if (buf[i] !== 0 || buf[i + 1] !== 0) continue
        let scLen = 0
        if (buf[i + 2] === 1) scLen = 3
        else if (buf[i + 2] === 0 && i + 3 < buf.length && buf[i + 3] === 1) scLen = 4
        if (!scLen) continue
        if (start >= 0) {
            let end = i
            while (end > start && buf[end - 1] === 0) end--
            if (end > start) nalus.push(buf.subarray(start, end))
        }
        start = i + scLen
        i += scLen - 1
    }
    if (start >= 0 && start < buf.length) {
        let end = buf.length
        while (end > start && buf[end - 1] === 0) end--
        if (end > start) nalus.push(buf.subarray(start, end))
    }
    return nalus
}

/** True when an Annex-B access unit contains an IDR picture (NAL type 5). */
function auHasIdr(au) {
    return splitAnnexB(au).some((n) => (n[0] & 0x1f) === 5)
}

/** Drop AUD NALs (type 9) and re-pack the rest as one Annex-B access unit. */
function compactAnnexB(au) {
    const nalus = splitAnnexB(au).filter((n) => n.length && (n[0] & 0x1f) !== 9)
    if (!nalus.length) return Buffer.alloc(0)
    // [MOD] reference packing (meowcaller protectAccessUnitLocked): the first
    // NAL is BARE (its header byte becomes the FU-A indicator/NRI source) and
    // start codes only separate subsequent NALs. Prefixing the first NAL made
    // the single/FU-A payload start with 00 00 00 01 — phone depacketizer
    // dropped every video packet (no RR, black video, live 2027-01-01).
    const parts = []
    nalus.forEach((n, i) => { if (i) parts.push(Buffer.from([0, 0, 0, 1])); parts.push(n) })
    return Buffer.concat(parts)
}

/** RFC 6184 single-NAL or FU-A fragmentation of one payload (<= mtu bytes). */
function packageH264Nalu(nalu, mtu = VIDEO_MTU_PAYLOAD) {
    if (!nalu || !nalu.length) return []
    if (nalu.length <= mtu) return [Buffer.from(nalu)]
    const fuIndicator = (nalu[0] & 0xe0) | 28
    const originalType = nalu[0] & 0x1f
    const fragSize = mtu - 2
    const out = []
    const body = nalu.subarray(1)
    for (let offset = 0; offset < body.length; offset += fragSize) {
        const end = Math.min(offset + fragSize, body.length)
        let fuHeader = originalType
        if (offset === 0) fuHeader |= 0x80 // S
        if (end === body.length) fuHeader |= 0x40 // E
        out.push(Buffer.concat([Buffer.from([fuIndicator, fuHeader]), body.subarray(offset, end)]))
    }
    return out
}

/** Streaming Annex-B splitter: accumulates chunks, emits complete AUs. */
class H264AnnexBFrameSplitter {
    constructor() {
        this.buf = Buffer.alloc(0)
        this.au = []
    }

    push(chunk) {
        this.buf = this.buf.length ? Buffer.concat([this.buf, Buffer.from(chunk)]) : Buffer.from(chunk)
        // Locate every start code; only NALUs terminated by a subsequent start
        // code are complete. Everything from the last start code onward is the
        // incomplete tail kept for the next chunk.
        const starts = []
        for (let i = 0; i + 2 < this.buf.length; i++) {
            if (this.buf[i] !== 0 || this.buf[i + 1] !== 0) continue
            if (this.buf[i + 2] === 1) { starts.push({ at: i, len: 3 }); i += 2 }
            else if (this.buf[i + 2] === 0 && i + 3 < this.buf.length && this.buf[i + 3] === 1) {
                starts.push({ at: i, len: 4 }); i += 3
            }
        }
        if (starts.length < 2) {
            if (starts.length) this.buf = this.buf.subarray(starts[0].at)
            return []
        }
        const out = []
        for (let k = 0; k < starts.length - 1; k++) {
            let s = starts[k].at + starts[k].len
            let e = starts[k + 1].at
            while (e > s && this.buf[e - 1] === 0) e--
            if (e <= s) continue
            const nalu = this.buf.subarray(s, e)
            const type = nalu[0] & 0x1f
            const vcl = type === 1 || type === 5
            if (type === 9 || (vcl && this.au.some((n) => (n[0] & 0x1f) === 1 || (n[0] & 0x1f) === 5))) {
                if (this.au.length) out.push(this.flush())
            }
            if (type !== 9) this.au.push(Buffer.from(nalu))
            if (vcl && this.au.length) out.push(this.flush())
        }
        this.buf = this.buf.subarray(starts[starts.length - 1].at)
        return out
    }

    /** Finalize the trailing NALU at EOF and return any pending access unit. */
    end() {
        let tail = this.buf
        while (tail.length > 3 && tail[tail.length - 1] === 0) tail = tail.subarray(0, -1)
        this.buf = Buffer.alloc(0)
        const sc = tail.subarray(0, 3).equals(Buffer.from([0, 0, 0])) ? 4 : 3
        if (tail.length > sc) this.au.push(Buffer.from(tail.subarray(sc)))
        return this.flush()
    }

    flush() {
        const au = this.au
        this.au = []
        return au.length ? Buffer.concat(au.map((n) => Buffer.concat([Buffer.from([0, 0, 0, 1]), n]))) : Buffer.alloc(0)
    }
}

// ---------------------------------------------------------------------------
// ROC trackers
// ---------------------------------------------------------------------------

/** Send-side ROC: bumps on the 0xFFFF→0x0000 wrap. */
class SendRocTracker {
    constructor() { this.roc = 0; this.lastSeq = null }

    advance(seq) {
        if (this.lastSeq === null) {
            this.lastSeq = seq
            return this.roc
        }
        if (((seq - this.lastSeq) | 0) < -32768) this.roc = (this.roc + 1) >>> 0
        this.lastSeq = seq
        return this.roc
    }
}

/** Receive-side ROC estimator (RFC 3711 §3.3.1 guess-index). */
class RecvRocTracker {
    constructor() { this.roc = 0; this.sL = 0; this.initialized = false }

    estimateRoc(seq) {
        if (!this.initialized) return this.roc
        if (this.sL < 0x8000) {
            return ((seq - this.sL) | 0) > 0x8000 ? (this.roc - 1) >>> 0 : this.roc
        }
        return ((this.sL - seq) | 0) > 0x8000 ? (this.roc + 1) >>> 0 : this.roc
    }

    commitRoc(v, seq) {
        if (!this.initialized) {
            this.sL = seq
            this.initialized = true
            return
        }
        if (v === this.roc) {
            if (seq > this.sL) this.sL = seq
        } else if (v === (this.roc + 1) >>> 0) {
            this.roc = v
            this.sL = seq
        }
    }
}

// ---------------------------------------------------------------------------
// RTCP (compound SR + SDES, SRTCP-protected)
// ---------------------------------------------------------------------------

function buildWhatsappRtcpCname() {
    const entropy = crypto.randomBytes(12)
    const hexChars = "0123456789abcdef"
    const randomHex = Buffer.alloc(11)
    for (let i = 0; i < 11; i++) {
        const b = entropy[6 + (i >> 1)]
        randomHex[i] = Buffer.from(hexChars[(i & 1) ? (b & 0x0f) : (b >> 4)])[0]
    }
    const cname = Buffer.alloc(18)
    randomHex.copy(cname, 0, 0, 5)
    cname.write("@pj", 5)
    randomHex.copy(cname, 8, 5)
    cname.write(".org", 14)
    return cname
}

/** 28-byte RTCP Sender Report (V=2, RC=0, PT=200). */
function buildSenderReport(localSsrc, stats, nowMs) {
    const buf = Buffer.alloc(28)
    buf[0] = 0x80
    buf[1] = 200 // PT=SR
    buf[3] = 6
    buf.writeUInt32BE(localSsrc >>> 0, 4)
    const ntpSec = ((nowMs / 1000) + 2208988800) >>> 0
    const ntpFrac = Math.floor(((nowMs % 1000) / 1000.0) * 4294967296.0) >>> 0
    buf.writeUInt32BE(ntpSec, 8)
    buf.writeUInt32BE(ntpFrac, 12)
    buf.writeUInt32BE((stats.rtpTimestamp || 0) >>> 0, 16)
    buf.writeUInt32BE((stats.packetsSent || 0) >>> 0, 20)
    buf.writeUInt32BE((stats.octetsSent || 0) >>> 0, 24)
    return buf
}

/** 32-byte RTCP SDES with the WhatsApp CNAME. */
function buildSourceDescription(localSsrc, cname) {
    const packet = Buffer.alloc(32)
    packet[0] = 0x81
    packet[1] = 202 // PT=SDES
    packet.writeUInt16BE(7, 2)
    packet.writeUInt32BE(localSsrc >>> 0, 4)
    packet[8] = 1
    packet[9] = 18
    cname.copy(packet, 10)
    return packet
}

/** SRTCP-protect one RTCP packet (RFC 3711-style, E2E labels 3/4/5). */
function protectSrtcp(keys, senderSsrc, index, rtcp) {
    const split = Math.min(rtcp.length, 8)
    let out = Buffer.from(rtcp.subarray(0, split))
    const body = cryptPayload(keys, senderSsrc, index & 0xffff, index >>> 16, rtcp.subarray(split))
    out = Buffer.concat([out, body])
    const indexWord = Buffer.alloc(4)
    indexWord.writeUInt32BE((0x80000000 | index) >>> 0, 0)
    out = Buffer.concat([out, indexWord])
    const mac = crypto.createHmac("sha1", keys.authKey).update(out).digest().subarray(0, SRTCP_AUTH_TAG_LEN)
    return Buffer.concat([out, mac])
}

/** SRTCP-unprotect one packet (mirror of protectSrtcp). {plain, verified, index, encrypted} or null. */
function unprotectSrtcp(keys, packet) {
    if (!packet || packet.length < 8 + 4 + SRTCP_AUTH_TAG_LEN) return null
    const tag = packet.subarray(packet.length - SRTCP_AUTH_TAG_LEN)
    const body = packet.subarray(0, packet.length - SRTCP_AUTH_TAG_LEN)
    const mac = crypto.createHmac("sha1", keys.authKey).update(body).digest().subarray(0, SRTCP_AUTH_TAG_LEN)
    const verified = tag.equals(mac)
    const word = body.readUInt32BE(body.length - 4)
    const encrypted = !!(word & 0x80000000)
    const index = word & 0x7fffffff
    const senderSsrc = packet.readUInt32BE(4)
    if (!encrypted) {
        // E=0: payload is plaintext; just strip the index word
        return { plain: Buffer.from(body.subarray(0, body.length - 4)), verified, index, encrypted }
    }
    const split = Math.min(body.length - 4, 8)
    const head = Buffer.from(body.subarray(0, split))
    const enc = body.subarray(split, body.length - 4)
    const dec = cryptPayload(keys, senderSsrc, index & 0xffff, index >>> 16, enc)
    return { plain: Buffer.concat([head, dec]), verified, index, encrypted }
}

/** Parse RTCP compound (SR/RR) report blocks — the peer's view of our streams. */
function parseRtcpReportBlocks(plain) {
    const blocks = []
    let off = 0
    try {
        while (off + 8 <= plain.length) {
            const b0 = plain[off]
            if (b0 >> 6 !== 2) break
            const pt = plain[off + 1]
            const rc = b0 & 0x1f
            const pktLen = (((plain[off + 2] << 8) | plain[off + 3]) + 1) * 4
            if (pktLen < 8 || off + pktLen > plain.length) break
            if (pt === 200 || pt === 201) {
                let blockOff = pt === 200 ? off + 28 : off + 8
                for (let i = 0; i < rc && blockOff + 24 <= off + pktLen; i++, blockOff += 24) {
                    blocks.push({
                        ssrc: plain.readUInt32BE(blockOff),
                        fractionLost: plain[blockOff + 4],
                        cumLost: (plain[blockOff + 5] << 16) | (plain[blockOff + 6] << 8) | plain[blockOff + 7],
                        extHighestSeq: plain.readUInt32BE(blockOff + 8),
                        jitter: plain.readUInt32BE(blockOff + 12),
                    })
                }
            }
            off += pktLen
        }
    } catch { /* malformed */ }
    return blocks
}

// ---------------------------------------------------------------------------
// Relay packet classification / group forwarding
// ---------------------------------------------------------------------------

const RELAY_PACKET_STUN = 0
const RELAY_PACKET_RTCP = 1
const RELAY_PACKET_RTP = 2
const RELAY_PACKET_OTHER = 3

function classifyRelayPacket(data) {
    if (!data || data.length < 2) return RELAY_PACKET_OTHER
    const first = data[0]
    if (first & 0xc0) {
        if (data[1] >= 192 && data[1] <= 223) return RELAY_PACKET_RTCP
        if (first >> 6 === 2) return RELAY_PACKET_RTP
        return RELAY_PACKET_OTHER
    }
    return RELAY_PACKET_STUN
}

/** Strip the multi-participant group forwarding header (leading 0x09). */
function unwrapGroupForwardingPacket(data) {
    if (!data || !data.length || data[0] !== 0x09) return { payload: data, wrapped: false, valid: true }
    if (data.length < 2) return { payload: null, wrapped: true, valid: false }
    let headerBytes
    switch (data[1]) {
        case 2: headerBytes = 8; break
        case 4: headerBytes = 12; break
        case 7: headerBytes = 18; break
        default: return { payload: null, wrapped: true, valid: false }
    }
    if (data.length < headerBytes + 12 || data[headerBytes] >> 6 !== 2) {
        return { payload: null, wrapped: true, valid: false }
    }
    return { payload: data.subarray(headerBytes), wrapped: true, valid: true }
}

// ---------------------------------------------------------------------------
// Ogg Opus demuxer (ffmpeg → Ogg → one RTP payload per Opus frame)
// ---------------------------------------------------------------------------

class OggOpusDemuxer {
    constructor() {
        this.buf = Buffer.alloc(0)
        this.partial = null
    }

    push(chunk) {
        this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
        const out = []

        for (;;) {
            if (this.buf.length < 27) break
            const start = this.buf.indexOf("OggS")
            if (start < 0) {
                this.buf = this.buf.subarray(Math.max(0, this.buf.length - 3))
                break
            }
            if (start > 0) this.buf = this.buf.subarray(start)
            if (this.buf.length < 27) break

            const segCount = this.buf[26]
            const headerLen = 27 + segCount
            if (this.buf.length < headerLen) break

            const table = this.buf.subarray(27, headerLen)
            let bodyLen = 0
            for (let i = 0; i < segCount; i++) bodyLen += table[i]
            if (this.buf.length < headerLen + bodyLen) break

            const body = this.buf.subarray(headerLen, headerLen + bodyLen)
            this.buf = this.buf.subarray(headerLen + bodyLen)

            let offset = 0
            let acc = this.partial ? [this.partial] : []
            this.partial = null
            for (let i = 0; i < segCount; i++) {
                const len = table[i]
                acc.push(body.subarray(offset, offset + len))
                offset += len
                if (len < 255) {
                    const pkt = acc.length === 1 ? acc[0] : Buffer.concat(acc)
                    acc = []
                    if (pkt.length && !isOpusHeaderPacket(pkt)) out.push(Buffer.from(pkt))
                }
            }
            if (acc.length) this.partial = Buffer.concat(acc)
        }
        return out
    }
}

/**
 * [MOD] MLOW escape (rust packetize_opus_for_mlow, audio.rs): rewrite a
 * standard CELT Opus packet's TOC so an MLOW-profile peer decodes it via the
 * in-profile standard-Opus escape (first byte & 0xC0 == 0xC0). DTX-sized
 * packets become MLOW's single-byte SID token 0x90. Returns null when the
 * packet is not escapable (SILK config or odd packing) — caller sends it raw.
 */
function mlowEscapeOpus(frame) {
    if (!frame || !frame.length) return null
    if (frame.length <= 2) return Buffer.from([0x90])
    const toc = frame[0]
    const config = toc >> 3
    if (config < 16) return null // SILK / hybrid — cannot escape
    const mode = config - 16
    const stereo = (toc >> 2) & 1
    const packing = toc & 0x03
    // [spec mlow-escape, rust packetize_opus_for_mlow] the escape rewrites
    // ONLY the TOC byte — 0xC0 | mode<<2 | stereo<<1 | multi — and leaves the
    // RFC 6716 body (count descriptor, length bytes, frames) untouched. The
    // receiver reverses exactly this (depacketize_opus_from_mlow).
    if (packing === 1) {
        const bodyLen = frame.length - 1
        if (bodyLen === 0 || bodyLen % 2 !== 0) return null
        return Buffer.concat([Buffer.from([0xC0 | (mode << 2) | (stereo << 1) | 1, 0x02]), frame.subarray(1)])
    }
    if (packing === 2) {
        if (!validTwoFrameVbrBody(frame.subarray(1))) return null
        return Buffer.concat([Buffer.from([0xC0 | (mode << 2) | (stereo << 1) | 1, 0x82]), frame.subarray(1)])
    }
    if (packing === 3) {
        const count = frame[1] & 0x3F
        if (count === 0 || count > 48) return null
        return Buffer.concat([Buffer.from([0xC0 | (mode << 2) | (stereo << 1) | 1]), frame.subarray(1)])
    }
    const out = Buffer.from(frame)
    out[0] = 0xC0 | (mode << 2) | (stereo << 1) | 0
    return out
}

/** [spec mlow-escape] rust valid_two_frame_vbr_body — 1-2 byte length + 2 frames. */
function validTwoFrameVbrBody(body) {
    if (!body.length) return false
    const first = body[0]
    let size, fieldLen
    if (first < 252) { size = first; fieldLen = 1 }
    else {
        if (body.length < 2) return false
        size = first + 4 * body[1]; fieldLen = 2
    }
    return size > 0 && body.length - (fieldLen + size) > 0
}

/**
 * [MOD] Group N same-config code-0 CELT frames into ONE opus multiframe
 * packet (RFC 6716 code 3, VBR): [TOC|code3][0x80|N][len1..lenN-1][data...].
 * This is exactly the 60 ms packet shape the MLow client sends (0xbb...).
 * Frame lengths use the RFC 6716 1-/2-byte encoding (up to 1275B). Returns null on config/packing contract violations.
 */
function buildOpusMultiframe(frames) {
    const usable = frames.filter((f) => f && f.length > 2)
    // Never emit a bare single frame (a 20 ms code-0 single is undecodable for
    // an MLow peer and mislabeled vs the 60 ms ts step for everyone else).
    // With <2 real frames the caller falls back to the raw/tiny path (SID).
    if (usable.length < 2) return null
    // Include EVERY frame in the group, even 1-2B near-silence frames:
    // dropping one shrinks a 60 ms packet to 40 ms of audio in a 60 ms slot,
    // which the peer plays as repeated time-skips (audible noise bursts in
    // quiet passages).
    const all = frames.filter((f) => f && f.length >= 1)
    const base = usable[0][0]
    for (const f of all) {
        if ((f[0] & 0xf8) !== (base & 0xf8)) return null // config mismatch
        // input contract: single (code-0) frames ONLY -- a code-3 input is
        // already a multiframe; wrapping it again would nest garbage.
        if ((f[0] & 0x03) !== 0) return null
    }
    const toc = (base & 0xf8) | 0x03
    const stereo = (base >> 2) & 1
    const datas = all.map((f) => f.subarray(1))
    const parts = [Buffer.from([toc | (stereo << 2), 0x80 | all.length])]
    for (let i = 0; i < datas.length - 1; i++) {
        const len = datas[i].length
        if (len <= 251) parts.push(Buffer.from([len]))
        // RFC 6716 two-byte length: 252..1275 -> [b1, b2] with len = b1 + 4*b2,
        // b1 in 252..255. (Needed once escape bitrates exceed ~40 kbps.)
        else if (len <= 1275) { const b2 = (len - 252) >> 2; parts.push(Buffer.from([len - 4 * b2, b2])) }
        else return null
    }
    parts.push(...datas)
    return Buffer.concat(parts)
}

function isOpusHeaderPacket(pkt) {
    if (pkt.length >= 8) {
        const magic = pkt.subarray(0, 8).toString("latin1")
        if (magic === "OpusHead" || magic === "OpusTags") return true
    }
    return false
}

// ---------------------------------------------------------------------------
// Native relay transport (caller-ack / per-leg relay blocks)
// ---------------------------------------------------------------------------
//
// Announcement relays (auth_token creds) speak ICE and use the classic
// synthetic-answer path in _openRelayChannel. Caller-ack / per-leg relays
// (193-byte tokens, no auth_token, te2 port 3478) do NOT: the relay answers a
// bare DTLS ClientHello directly (whatsapp-rust native.rs / meowcaller
// dialRelay: UDP→DTLS→SCTP→DC, WA STUN allocate inside the channel). DTLS is
// answered on the web port 3480 (live-verified: openssl s_client + wrtc both
// complete DTLS against sjc relays on 3480, silence on 3478 from arbitrary
// clients). libwebrtc cannot skip ICE, so a loopback UDP forwarder below
// synthesizes the local ICE handshake and tunnels DTLS records onward —
// direct UDP by default, or through a TURN-over-TCP allocation when
// CALL_TURN_CREDS_FILE / CALL_TURN_SERVER is configured (sandbox egresses
// that drop UDP).

const NATIVE_RELAY_UFRAG = "waa1relaynativ"
const NATIVE_RELAY_PWD = "waa1relaynativpassword1"

/** TURN config from env (creds file or CALL_TURN_SERVER="urls|user|pass"). */
function resolveTurnConfig() {
    try {
        if (process.env.CALL_TURN_CREDS_FILE) {
            const c = JSON.parse(fs.readFileSync(process.env.CALL_TURN_CREDS_FILE, "utf8"))
            if (c?.username && Array.isArray(c.urls)) return { urls: c.urls, username: c.username, credential: c.credential }
        } else if (process.env.CALL_TURN_SERVER) {
            const [urls, username, credential] = process.env.CALL_TURN_SERVER.split("|")
            if (urls) return { urls: urls.split(","), username, credential }
        }
    } catch { /* fall through to direct UDP */ }
    return null
}

function turnTcpAttr(t, v) {
    const h = Buffer.alloc(4)
    h.writeUInt16BE(t, 0); h.writeUInt16BE(v.length, 2)
    return Buffer.concat([h, v, Buffer.alloc((4 - (v.length % 4)) % 4)])
}
function turnTcpMsg(type, attrs) {
    const len = attrs.reduce((n, a) => n + a.length, 0)
    const h = Buffer.alloc(20)
    h.writeUInt16BE(type, 0); h.writeUInt16BE(len, 2); h.writeUInt32BE(STUN_MAGIC, 4)
    crypto.randomBytes(12).copy(h, 8)
    return Buffer.concat([h, ...attrs])
}
function turnTcpParseAttrs(buf) {
    const out = []
    const len = buf.readUInt16BE(2)
    let p = 20
    while (p + 4 <= 20 + len) {
        const t = buf.readUInt16BE(p), l = buf.readUInt16BE(p + 2)
        out.push([t, buf.subarray(p + 4, p + 4 + l)])
        p += 4 + l + ((4 - (l % 4)) % 4)
    }
    return out
}
function turnTcpXorAddr(ip, port) {
    const b = Buffer.from(ip.split(".").map(Number))
    const out = Buffer.alloc(8)
    out[1] = 1
    out.writeUInt16BE(port ^ STUN_XOR_PORT, 2)
    for (let i = 0; i < 4; i++) out[4 + i] = b[i] ^ STUN_XOR_ADDR[i]
    return out
}
function turnTcpUnxorAddr(v) {
    const ip = []
    for (let i = 0; i < 4; i++) ip.push(v[4 + i] ^ STUN_XOR_ADDR[i])
    return { ip: ip.join("."), port: v.readUInt16BE(2) ^ STUN_XOR_PORT }
}

/** TURN-over-TCP packet transport to one peer (allocate + permission). */
class TurnTcpTransport {
    constructor({ urls, username, credential, peerIp, peerPort, logger }) {
        const m = String((urls || [])[0] || "").match(/^(turns?):([^:?]+)(?::(\d+))?/)
        this.host = m?.[2] || "turn.cloudflare.com"
        this.port = m?.[3] ? +m[3] : 3478
        this.tls = m?.[1] === "turns"
        this.username = username
        this.credential = credential
        this.peer = { ip: peerIp, port: peerPort }
        this.logger = logger
        this.realm = ""
        this.nonce = ""
        this.buf = Buffer.alloc(0)
        this.sock = null
        this.dataCbs = []
        this.waiters = []
        this.relayed = null
    }
    onData(cb) { this.dataCbs.push(cb) }
    send(data) {
        if (!this.sock) throw new Error("turn not connected")
        this.sock.write(turnTcpMsg(0x0016, [
            turnTcpAttr(0x0012, turnTcpXorAddr(this.peer.ip, this.peer.port)),
            turnTcpAttr(0x0013, Buffer.from(data)),
        ]))
    }
    _wait(types, timeoutMs = 10000) {
        return new Promise((resolve, reject) => {
            const w = { types: new Set(types), resolve, reject, timer: null }
            w.timer = setTimeout(() => {
                this.waiters = this.waiters.filter(x => x !== w)
                reject(new Error("turn wait timeout " + [...types].join(",")))
            }, timeoutMs)
            this.waiters.push(w)
        })
    }
    _authKey() { return crypto.createHash("md5").update(`${this.username}:${this.realm}:${this.credential}`, "utf8").digest() }
    _withAuth(type, attrs) {
        const base = attrs.slice()
        base.push(turnTcpAttr(0x0006, Buffer.from(this.username, "utf8")))
        base.push(turnTcpAttr(0x0014, Buffer.from(this.realm, "utf8")))
        base.push(turnTcpAttr(0x0015, Buffer.from(this.nonce, "utf8")))
        const lenNoMI = base.reduce((n, a) => n + a.length, 0)
        const head = Buffer.alloc(20)
        head.writeUInt16BE(type, 0); head.writeUInt16BE(lenNoMI + 24, 2); head.writeUInt32BE(STUN_MAGIC, 4)
        crypto.randomBytes(12).copy(head, 8)
        const body = Buffer.concat([head, ...base])
        const mi = crypto.createHmac("sha1", this._authKey()).update(body).digest()
        return Buffer.concat([body, turnTcpAttr(0x0008, mi)])
    }
    _dispatch(m) {
        const type = m.readUInt16BE(0)
        const attrs = turnTcpParseAttrs(m)
        const get = (t) => attrs.find(([at]) => at === t)?.[1]
        if (type === 0x0017) {
            const data = get(0x0013)
            if (data) for (const cb of this.dataCbs) { try { cb(Buffer.from(data)) } catch { /* ignore */ } }
            return
        }
        const idx = this.waiters.findIndex(w => w.types.has(type))
        if (idx >= 0) {
            const [w] = this.waiters.splice(idx, 1)
            clearTimeout(w.timer)
            w.resolve({ type, attrs, get })
        }
    }
    async connect() {
        let lastErr = null
        for (let attempt = 1; attempt <= 5; attempt++) {
            try { await this._connectOnce(); return this.relayed } catch (e) {
                lastErr = e
                this.logger?.debug?.({ err: e.message, attempt }, "[call-media] TURN tunnel attempt failed")
                try { this.sock?.destroy() } catch { /* ignore */ }
                this.sock = null
                await new Promise(r => setTimeout(r, 400))
            }
        }
        throw lastErr || new Error("turn connect failed")
    }
    async _connectOnce() {
        this.buf = Buffer.alloc(0)
        const sock = this.tls
            ? tls.connect(this.port, this.host, { servername: this.host })
            : net.connect(this.port, this.host)
        this.sock = sock
        sock.setTimeout(10000)
        await new Promise((resolve, reject) => {
            sock.once(this.tls ? "secureConnect" : "connect", resolve)
            sock.once("error", reject)
            sock.once("timeout", () => reject(new Error("tcp connect timeout")))
        })
        sock.on("data", (d) => {
            this.buf = Buffer.concat([this.buf, d])
            while (this.buf.length >= 20) {
                const len = this.buf.readUInt16BE(2)
                if (this.buf.length < 20 + len) break
                const m = this.buf.subarray(0, 20 + len)
                this.buf = this.buf.subarray(20 + len)
                this._dispatch(Buffer.from(m))
            }
        })
        sock.on("error", () => { /* surfaced via wait timeouts */ })

        sock.write(turnTcpMsg(0x0003, [turnTcpAttr(0x0019, Buffer.from([17, 0, 0, 0]))]))
        let resp = await this._wait([0x0113, 0x0103])
        if (resp.type === 0x0113) {
            const realm = resp.get(0x0014)?.toString()
            const nonce = resp.get(0x0015)?.toString()
            if (!realm || !nonce) throw new Error("401 without realm/nonce")
            this.realm = realm; this.nonce = nonce
            sock.write(this._withAuth(0x0003, [turnTcpAttr(0x0019, Buffer.from([17, 0, 0, 0]))]))
            resp = await this._wait([0x0103, 0x0113])
            if (resp.type !== 0x0103) throw new Error("allocate rejected: " + (resp.get(0x0009)?.subarray(4).toString() || ""))
        }
        const rx = resp.get(0x0016)
        this.relayed = rx ? turnTcpUnxorAddr(rx) : null
        sock.write(this._withAuth(0x0008, [turnTcpAttr(0x0012, turnTcpXorAddr(this.peer.ip, this.peer.port))]))
        const perm = await this._wait([0x0108, 0x0118])
        if (perm.type !== 0x0108) throw new Error("permission rejected")
    }
    close() { try { this.sock?.destroy() } catch { /* ignore */ } }
}

/**
 * Binding-success for the loopback forwarder. libwebrtc validates the
 * MESSAGE-INTEGRITY keyed with the remote candidate password used DIRECTLY
 * as the HMAC key (connection.cc ValidateMessageIntegrity), requires a
 * FINGERPRINT to parse the packet as STUN at all (port.cc fingerprint gate),
 * and requires the header length to include the fingerprint attr
 * (StunMessage::Read) — encodeStunRequest already emits exactly that shape.
 */
function buildForwarderBindingSuccess(request, rinfo, remotePwd) {
    const txId = stunTransactionID(request)
    if (!txId) return null
    let username = null
    let controlling = null
    const len = request.readUInt16BE(2)
    let p = 20
    while (p + 4 <= 20 + len) {
        const t = request.readUInt16BE(p), l = request.readUInt16BE(p + 2)
        const v = request.subarray(p + 4, p + 4 + l)
        if (t === 0x0006) username = Buffer.from(v)
        if (t === 0x8029) controlling = Buffer.from(v)
        p += 4 + l + ((4 - (l % 4)) % 4)
    }
    const xmap = Buffer.alloc(8)
    xmap[1] = 1
    xmap.writeUInt16BE((rinfo.port ^ STUN_XOR_PORT) & 0xffff, 2)
    const ipb = String(rinfo.address).split(".").map(Number)
    for (let i = 0; i < 4; i++) xmap[4 + i] = (ipb[i] || 0) ^ STUN_XOR_ADDR[i]
    const attrs = [stunAttr(0x0020, xmap)]
    if (username) attrs.push(stunAttr(0x0006, username))
    if (controlling) attrs.push(stunAttr(0x802a, controlling))
    return encodeStunRequest(STUN_MSG_BINDING_SUCCESS, txId, Buffer.concat(attrs), Buffer.from(remotePwd, "utf8"), true)
}

/** Loopback UDP forwarder: synthesize local ICE, tunnel DTLS records. */
class LoopbackForwarder {
    constructor({ transport, remotePwd, logger }) {
        this.transport = transport
        this.remotePwd = remotePwd
        this.logger = logger
        this.peer = null
        this.closed = false
        this.sock = dgram.createSocket("udp4")
        this.sock.on("message", (msg, rinfo) => this._onLocal(msg, rinfo))
        this.transport.onData((buf) => {
            if (this.closed || !this.peer) return
            try { this.sock.send(buf, this.peer.port, this.peer.address) } catch { /* ignore */ }
        })
    }
    async listen() {
        await new Promise(resolve => this.sock.bind(0, "127.0.0.1", resolve))
        return this.sock.address().port
    }
    _onLocal(msg, rinfo) {
        if (this.closed) return
        this.peer = { address: rinfo.address, port: rinfo.port }
        if (stunMessageType(msg) === STUN_MSG_BINDING_REQUEST) {
            const resp = buildForwarderBindingSuccess(msg, rinfo, this.remotePwd)
            if (resp) { try { this.sock.send(resp, rinfo.port, rinfo.address) } catch { /* ignore */ } }
            return
        }
        // DTLS record (content type 20..64 in the first byte)
        if (msg.length && msg[0] >= 20 && msg[0] <= 64) {
            try { this.transport.send(msg) } catch { /* ignore */ }
        }
    }
    close() {
        if (this.closed) return
        this.closed = true
        try { this.sock.close() } catch { /* ignore */ }
    }
}

// ---------------------------------------------------------------------------
// WACallMediaSession — the live media engine
// ---------------------------------------------------------------------------

/**
 * One live call media session over the WhatsApp relay.
 *
 * relay: {
 *   key: Buffer        — the <relay><key> ASCII (STUN MESSAGE-INTEGRITY key)
 *   tokens: Buffer[]   — indexed <token> table
 *   endpoints: [{ relayId, relayName, tokenId, authTokenId, isFna, ip, port, raw6 }]
 *   peerJid?: string   — from <participant pid=peer_pid>
 * }
 */
/**
 * Parse an M3U/M3U8 music playlist into queue tracks [{audio, title?}].
 * #EXTINF titles are kept; blank/comment lines are skipped; relative
 * entries resolve against `base` (a directory for local playlists, a URL
 * for remote ones). HLS playlists (#EXT-X-*) are NOT track lists — callers
 * detect those separately (see appendM3U).
 */
function parseM3UPlaylist(text, base) {
    const tracks = []
    let title = null
    for (const raw of String(text).split(/\r\n|\r|\n/)) {
        const line = raw.trim()
        if (!line) continue
        if (line.startsWith('#EXTINF:')) {
            const comma = line.indexOf(',')
            title = comma >= 0 ? line.slice(comma + 1).trim() || null : null
            continue
        }
        if (line.startsWith('#')) continue
        let audio = line
        if (base && !/^[a-z][a-z0-9+.-]*:\/\//i.test(audio) && !path.isAbsolute(audio)) {
            audio = /^https?:\/\//i.test(base) ? new URL(audio, base).href : path.resolve(base, audio)
        }
        tracks.push(title ? { audio, title } : { audio })
        title = null
    }
    return tracks
}

class WACallMediaSession extends EventEmitter {
    constructor({ callId, callKey, relay, selfLid, peerLid, logger, inbound = false, group = false, peerMlow = false }) {
        super()
        this.callId = callId
        this.callKey = Buffer.from(callKey)
        this.relay = relay
        this.selfLid = selfLid
        this.peerLid = peerLid || relay?.peerJid || ""
        this.logger = logger || console
        this.inbound = inbound
        this.group = group
        // peer is in the MLOW codec profile (announced capability index 31):
        // our standard CELT Opus frames must be wrapped in the MLOW escape or
        // the peer's MLOW decoder misparses them as proprietary smpl frames.
        this._peerMlow = peerMlow === true
        // MLow wire mode: CELT 20 ms singles grouped 3-per-60 ms packet.
        // Standard mode: SILK 60 ms singles, one per packet.
        this._fpp = this._peerMlow ? 3 : 1
        this.closed = false
        this.connected = false

        this.selfParticipantId = selfKeyId(this.selfLid, { answerer: !!inbound && !group })
        // receive: try the peer LID and its variants
        this._recvCandidates = participantIdVariants(this.peerLid)

        // derived SSRCs
        this.ssrc = deriveParticipantSsrc(this.callId, this.selfParticipantId, 0)
        this.videoSsrc = deriveParticipantSsrc(this.callId, this.selfParticipantId, VIDEO_SLOT_WORD)
        this.appDataSsrc = deriveParticipantSsrc(this.callId, this.selfParticipantId, APP_DATA_SLOT_WORD)
        this.hbhFecTxSsrc = deriveParticipantSsrc(this.callId, this.selfParticipantId, HBH_FEC_TX_SLOT_WORD)
        this.hbhFecRxSsrc = deriveParticipantSsrc(this.callId, this.selfParticipantId, HBH_FEC_RX_SLOT_WORD)
        this.streamSsrcs = prepareRelayStreamSsrcs(deriveRelayStreamSsrcs(this.callId, this.selfParticipantId))

        // media pipelines — E2E send keys derive from the SAME participant id
        // as the SSRCs (selfParticipantId, device form kept). Live-verified
        // repeatedly (outgoing, incoming, group, sequential + simultaneous):
        // the :11 device form is what the phone derives for us; zeroing it
        // (:11 -> :0) breaks decrypt at the phone = silence. (An :0-caller
        // experiment on 2027-01-01 re-confirmed the device form by A/B:
        // sequential dials audible with :11, silent with :0.)
        this._sendKeyParticipant = this.selfParticipantId
        this._installSendKeys(deriveE2eKeys(this.callKey, this._sendKeyParticipant))
        this._installRecvKeys(this._recvCandidates[0] || this.selfParticipantId)

        this.stream = new RtpStream(this.ssrc, AUDIO_FRAME_SAMPLES, false)
        this.sendRoc = new SendRocTracker()
        this.srtcpIndex = 1
        this.videoSrtcpIndex = 1
        this.cname = buildWhatsappRtcpCname()
        this.stats = { packetsSent: 0, octetsSent: 0, rtpTimestamp: 0 }
        this.videoStats = { packetsSent: 0, octetsSent: 0, rtpTimestamp: 0 }
        this.rxCount = 0
        this.txCount = 0

        // audio source (ffmpeg). Defaults to generated silence so the relay
        // always sees our stream (it will not bridge until it sees RTP).
        this._ff = null
        this._ffInput = null
        this._demuxer = null
        this._frameQueue = []
        this._trackEnded = false
        // playback queue (append/pause/skip) — see append()/pause()/skip()
        this._playQueue = []
        this._currentTrack = null
        this._paused = false
        this._pauseOffsetSec = 0
        this._trackBaseSec = 0
        this._trackFramesDequeued = 0
        this._sendTimer = null
        this._keepaliveTimer = null
        this._rtcpTimer = null
        this._groupPids = []

        // video pipeline (independent SSRC / RTP sequence / ROC / 90kHz clock)
        this.videoStream = new VideoRtpStream(this.videoSsrc, VIDEO_DEFAULT_TS_STRIDE)
        this.sendVideoRoc = new SendRocTracker()
        this._videoFf = null
        this._videoInput = null
        this._videoSplitter = null
        this._videoQueue = []
        this._videoTimer = null
        this._videoQuality = null
    }

    _installSendKeys(keys) {
        this.sendKeys = keys
        this.sendSrtcpKeys = deriveE2eSrtcpKeys(this.callKey, this._sendKeyParticipant || this.selfParticipantId)
    }

    _installRecvKeys(participantId, preserveRoc = false) {
        this.recvKeys = deriveE2eKeys(this.callKey, participantId)
        if (!preserveRoc) this.recvRoc = new RecvRocTracker()
        this._refreshRecvSrtcpKeys()
    }

    /** SRTCP receive-key candidates for the peer (parallel to _recvCandidates). */
    _refreshRecvSrtcpKeys() {
        const cands = this._recvCandidates?.length ? this._recvCandidates : [this.selfParticipantId]
        this._recvSrtcpCandidates = cands.map((id) => ({ id, keys: deriveE2eSrtcpKeys(this.callKey, id) }))
        this._recvSrtcpVerifiedId = null
    }

    /** Rekey the receive path (e.g. the call was answered on another device). */
    rekeyRecv(callKey, peerJid) {
        this.callKey = Buffer.from(callKey)
        this._installRecvKeys(formatParticipantId(peerJid), true)
    }

    /** Effective audio config for the current _audioQuality (preset/env aware). */
    _resolveAudio() {
        return resolveAudioQuality(this._audioQuality)
    }

    /** True when outbound audio uses the CELT-escape path (music presets,
     *  escape:true, or CALL_OPUS_ESCAPE=1) rather than native MLow. */
    _wantsCeltEscape() {
        return this._resolveAudio().escape
    }

    /** Mark the peer as MLOW-profile (escape our outbound Opus accordingly). */
    notePeerMlow(enabled) {
        const v = enabled === true
        if (this._peerMlow !== v) {
            this._peerMlow = v
            // Frames-per-packet follows the encoder shape _startFfmpeg uses:
            // CELT-escape groups 3x20ms per 60ms packet, everything else 1.
            this._fpp = this._wantsCeltEscape() ? 3 : 1
            this.logger.info?.({ peerMlow: v }, "[call-media] peer MLOW profile — outbound frames use the NATIVE smpl/MLow encoder")
            // The encoder profile must match the new mode. Safe to restart
            // while we are still on the generated-silence source (outgoing
            // calls: preaccept arrives before the real audio attaches). If a
            // file is already playing we keep the frames flowing; the
            // belt-and-braces guard in _tick protects the peer either way.
            if (this._ff && !this._ffInput) {
                // forceReset: queued frames are from the OLD profile's encoder
                // and must not leak into the new profile's stream. Also drop
                // any stale persistent encoder so state resyncs from zero
                // (the peer decoder is still fresh at preaccept time).
                try { this._stopFfmpeg({ killMlow: true }); this._startFfmpeg(null, { forceReset: true }) } catch (e) {
                    this.logger.warn?.({ err: e?.message }, "[call-media] mlow profile restart failed")
                }
            }
        }
    }

    /**
     * Caller-side, on the callee's <accept>: the answering device announces
     * itself in <relay><participant jid='<device>@lid'/> and encrypts under
     * THAT participant id (rust rekey_recv). Prepend it to the recv
     * candidates so inbound RTP/SRTCP from the answerer verifies.
     */
    noteAnsweringParticipant(jid) {
        const id = formatParticipantId(jid)
        if (!id) return
        const changed = this._recvCandidates[0] !== id
        this._recvCandidates = [id, ...this._recvCandidates.filter((c) => c && c !== id)]
        this._recvKeysCache = {}
        this._recvRocs = {}
        if (changed) {
            this._installRecvKeys(id, true)
            this._refreshRecvSrtcpKeys()
            this.logger.info?.({ answeringParticipant: id }, "[call-media] recv rekeyed to answering device")
        }
    }

    /** Install a group epoch (raw 32-byte key) into send + recv pipelines. */
    installEpoch(rawKey) {
        this.callKey = Buffer.from(rawKey)
        if (this.callKey.length !== 32) throw new Error("epoch must be 32 bytes")
        this._installSendKeys(deriveE2eKeys(this.callKey, this.selfParticipantId))
        this._installRecvKeys(this._recvCandidates[0] || this.selfParticipantId, true)
    }

    setGroupPids(pids) {
        this._groupPids = [...new Set((pids || []).filter((p) => Number.isFinite(p)))]
        // [MOD] refresh relay subscriptions when PIDs arrive/change after
        // connect (allocate carries participantPids; without them the relay
        // bridges nobody — live-verified isolated group leg 2027-01-01)
        if (this.connected && this.dc) {
            try { this._sendAllocate() } catch (e) { this.logger.debug?.({ err: e?.message }, "[call-media] allocate refresh after setGroupPids failed") }
        }
    }

    /**
     * Per-leg group relay block (from <group_update>). NOT used for ICE — the
     * offer's announcement block (this.relay) is the web ICE credential set.
     * The per-leg block carries the Android-path allocate credentials
     * (te2 tokens + key) for the c01-family relays; we use them when an
     * allocate error points us at one of those relays.
     */
    setGroupRelay(groupRelay) {
        this.groupRelay = groupRelay
    }

    // ------------------------------------------------------------------
    // Transport: RTCPeerConnection + synthetic remote SDP toward the relay
    // ------------------------------------------------------------------

    _pickEndpoint() {
        // [MOD] group calls: the media leg lives on the per-leg group relay
        // block (from <group_update>), NOT the offer announcement block.
        // The reference (meowcaller engine_group_relay.go) builds the group
        // relayData exclusively from the per-leg snapshot and allocates with
        // ITS key/tokens; allocating on the announcement relay (sin6c01)
        // joins the wrong fabric — allocate "succeeds" and our own stream
        // echoes back, but no participant hears anybody (live 2027-01-01).
        if (this.group && this.groupRelay?.endpoints?.length) {
            const geps = this.groupRelay.endpoints.filter((e) => e && !e.isFna && e.ip)
            if (geps.length) return geps[0]
        }
        const eps = this.relay?.endpoints || []
        // rust relay_parse.rs get_media_relay_endpoint: prefer a port-3480
        // ("web client") endpoint — relays reached on 3478 can complete the
        // handshake and carry our uplink yet never forward the peer's media
        // back (rust issue #1098); then a relaylatency-capable endpoint
        // (!isFna && authTokenId!=0); then any non-FNA; then the first.
        // The FNA endpoint (is_fna=1, auth_token_id=0) is inbound-offer-only
        // and must NOT be the media transport relay — allocating on it gave a
        // one-way call (our uplink OK, zero inbound, 21s watchdog death).
        const on3480 = eps.find((e) => e && !e.isFna && e.port === 3480)
        if (on3480) return on3480
        const authd = eps.find((e) => e && !e.isFna && e.authTokenId !== 0)
        if (authd) return authd
        const nonFna = eps.find((e) => e && !e.isFna)
        if (nonFna) return nonFna
        return eps[0]
    }

    /**
     * Native relay legs (caller-ack / per-leg blocks): no ICE at the relay.
     * Try the web DTLS port 3480 first (live-verified), then the te2 port.
     */
    async _openRelayChannelNative(wrtc, endpoint, timeoutMs = 25000) {
        const ports = [...new Set([3480, endpoint.port].filter(p => p))]
        let lastErr = null
        for (const port of ports) {
            try {
                return await this._openNativeAttempt(wrtc, endpoint, port, Math.min(timeoutMs, 14000))
            } catch (e) {
                lastErr = e
                this.logger.warn?.({ port, err: e.message }, "[call-media] native relay attempt failed")
            }
        }
        throw lastErr || new Error("native relay connect failed")
    }

    async _openNativeAttempt(wrtc, endpoint, port, timeoutMs) {
        let transport
        const turnCfg = resolveTurnConfig()
        if (turnCfg) {
            const turn = new TurnTcpTransport({ ...turnCfg, peerIp: endpoint.ip, peerPort: port, logger: this.logger })
            const relayed = await turn.connect()
            this.logger.info?.(
                { relayed: relayed ? `${relayed.ip}:${relayed.port}` : "?", peer: `${endpoint.ip}:${port}` },
                "[call-media] native relay via TURN-TCP tunnel",
            )
            transport = turn
        } else {
            const dsock = dgram.createSocket("udp4")
            dsock.bind(0, "0.0.0.0")
            const cbs = []
            dsock.on("message", (m) => { for (const cb of cbs) { try { cb(m) } catch { /* ignore */ } } })
            transport = {
                send: (b) => dsock.send(b, port, endpoint.ip),
                onData: (cb) => cbs.push(cb),
                close: () => { try { dsock.close() } catch { /* ignore */ } },
            }
        }

        const forwarder = new LoopbackForwarder({ transport, remotePwd: NATIVE_RELAY_PWD, logger: this.logger })
        const fwdPort = await forwarder.listen()
        const pc = new wrtc.RTCPeerConnection({})
        const dc = pc.createDataChannel("pre-negotiated", {
            negotiated: true,
            id: 0,
            ordered: false,
            maxRetransmits: 0,
            priority: "high",
        })
        dc.binaryType = "arraybuffer"
        const opened = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new Error(`native relay DataChannel open timed out after ${Math.round(timeoutMs / 1000)}s (ice=${pc.iceConnectionState}, peer=${endpoint.ip}:${port})`))
            }, timeoutMs)
            dc.onopen = () => { clearTimeout(timer); resolve() }
            dc.onerror = (e) => { clearTimeout(timer); reject(new Error("native relay DataChannel error: " + (e?.error?.message || e?.message || "unknown"))) }
        })
        try {
            const offer = await pc.createOffer()
            await pc.setLocalDescription(offer)
            let answer = offer.sdp
                .replace(/a=setup:actpass/g, "a=setup:passive")
                .replace(/a=ice-ufrag:[^\r\n]+/g, `a=ice-ufrag:${NATIVE_RELAY_UFRAG}`)
                .replace(/a=ice-pwd:[^\r\n]+/g, `a=ice-pwd:${NATIVE_RELAY_PWD}`)
                .replace(/a=fingerprint:[^\r\n]+/g, `a=fingerprint:sha-256 ${RELAY_DTLS_FINGERPRINT}`)
                .replace(/a=ice-options:[^\r\n]+\r?\n/g, "")
                .replace(/a=max-message-size:[^\r\n]+/g, "a=max-message-size:1200")
                .replace(/a=candidate:[^\r\n]+\r?\n/g, "")
                .replace(/a=end-of-candidates\r?\n?/g, "")
            answer += `a=candidate:1 1 udp 2122262783 127.0.0.1 ${fwdPort} typ host generation 0 network-cost 5\r\na=end-of-candidates\r\n`
            await pc.setRemoteDescription({ type: "answer", sdp: answer })
            await opened
        } catch (e) {
            try { pc.close() } catch { /* ignore */ }
            forwarder.close()
            try { transport.close() } catch { /* ignore */ }
            throw e
        }
        this.logger.info?.(
            { ip: endpoint.ip, port, via: turnCfg ? "turn-tcp" : "direct-udp" },
            "[call-media] native relay DataChannel OPEN (loopback forwarder)",
        )
        pc._nativeCleanup = () => { forwarder.close(); try { transport.close() } catch { /* ignore */ } }
        return { pc, dc }
    }

    async _openRelayChannel(endpoint, timeoutMs = 25000) {
        let wrtc
        try {
            wrtc = require("@roamhq/wrtc")
        } catch (err) {
            throw new Error(
                "call media requires the @roamhq/wrtc package (WebRTC data channels to the WhatsApp relay). " +
                "Install it with: npm install @roamhq/wrtc"
            )
        }

        // Native legs (caller-ack / per-leg blocks: long tokens, no
        // auth_token) never speak ICE at the relay — route them to the
        // bare-DTLS native transport. Only announcement relays carry the
        // short auth_token ICE credentials this path (and its STUN binding
        // validation) is built for.
        const authTokens0 = this.relay?.authTokens || []
        const authTok0 = (endpoint.authTokenId !== 0 && authTokens0[endpoint.authTokenId]) || authTokens0.find(Boolean)
        // [MOD] per-leg group endpoints never take the web-ICE path — the
        // group relay snapshot carries its own tokens/key (native DTLS leg)
        const isGroupLeg = !!(this.group && this.groupRelay?.endpoints?.some((e) => e && e.ip === endpoint.ip))
        const hasWebIceCreds = !isGroupLeg && !!(authTok0 && authTok0.length && Buffer.from(authTok0).toString("base64").length <= 256)
        if (!hasWebIceCreds) {
            this.logger.info?.(
                { ip: endpoint.ip, port: endpoint.port, tokenId: endpoint.tokenId },
                "[call-media] no web ICE creds (auth_token) — using native DTLS relay transport",
            )
            return this._openRelayChannelNative(wrtc, endpoint, timeoutMs)
        }

        // Optional TURN fallback for sandboxes with broken direct UDP egress.
        // Creds file (refreshed before each call): CALL_TURN_CREDS_FILE with
        // {"urls":[...],"username":"...","credential":"..."}
        // Or inline: CALL_TURN_SERVER="url1,url2|user|pass"
        let iceServers
        try {
            if (process.env.CALL_TURN_CREDS_FILE) {
                const c = JSON.parse(require("fs").readFileSync(process.env.CALL_TURN_CREDS_FILE, "utf8"))
                if (c?.username && Array.isArray(c.urls)) {
                    iceServers = [{ urls: c.urls, username: c.username, credential: c.credential }]
                    this.logger.info?.({ urls: c.urls }, "[call-media] using TURN server (creds file) for relay channel")
                }
            } else if (process.env.CALL_TURN_SERVER) {
                const [urls, username, credential] = process.env.CALL_TURN_SERVER.split("|")
                iceServers = username ? [{ urls: urls.split(","), username, credential }] : [{ urls: urls.split(",") }]
                this.logger.info?.({ urls }, "[call-media] using TURN server for relay channel")
            }
        } catch (e) {
            this.logger.warn?.({ err: String(e) }, "[call-media] TURN creds file unreadable — going direct")
        }
        const pc = new wrtc.RTCPeerConnection({ iceServers, iceTransportPolicy: "all" })
        const dc = pc.createDataChannel("pre-negotiated", {
            negotiated: true,
            id: 0,
            ordered: false,
            maxRetransmits: 0,
            priority: "high",
        })
        dc.binaryType = "arraybuffer"

        // ICE short-term credentials the relay validates: the AUTH token
        // (auth_tokens[auth_token_id]) as the ufrag — what WhatsApp Web's WASM
        // uses — falling back to the regular token. The WASM stringifies the
        // token as base64 (libwebrtc validates ufrag charset as [A-Za-z0-9+/]);
        // base64 of the 191-byte token is exactly 256 chars = libwebrtc's
        // ICE_UFRAG_MAX_LENGTH, so it fits UNTRUNCATED. Do not slice it.
        const authTokens = this.relay?.authTokens || []
        const tokens = this.relay?.tokens || []
        const token = (endpoint.authTokenId !== 0 && authTokens[endpoint.authTokenId])
            || authTokens.find(Boolean)
            || tokens[endpoint.tokenId]
            || tokens[0]
            || Buffer.alloc(0)
        let iceUfrag = token.length ? token.toString("base64") : "calltoken"
        if (iceUfrag.length < 4) iceUfrag = (iceUfrag + "AAAAAAAA").slice(0, 8)
        if (iceUfrag.length > 256) iceUfrag = iceUfrag.slice(0, 256)
        let icePwd = this.relay?.key?.length ? this.relay.key.toString("utf8") : "relaykey"
        if (icePwd.length < 22) {
            // libwebrtc enforces pwd >= 22 chars; stretch short keys via base64
            icePwd = Buffer.from(icePwd, "utf8").toString("base64")
            while (icePwd.length < 22) icePwd += icePwd
            icePwd = icePwd.slice(0, 256)
        }
        // edgeray DTLS active mode: relay initiates DTLS (client role), so the
        // remote answer must say setup:active; default is a passive relay
        // (we are the DTLS client — matches meowcaller's dtls.Client).
        const dtlsActiveMode = this.relay?.dtlsActiveMode === true
        this.logger.info?.(
            {
                ufragLen: iceUfrag.length,
                ufragHead: iceUfrag.slice(0, 24),
                ufragTail: iceUfrag.slice(-8),
                pwdLen: icePwd.length,
                tokenId: endpoint.tokenId,
                authTokenId: endpoint.authTokenId,
                dtlsActiveMode,
            },
            "[call-media] relay SDP credentials"
        )

        const t0 = Date.now()
        const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1) + "s"
        let lastIceState = ""
        let rejectOpen = null
        let iceTimer = null
        pc.oniceconnectionstatechange = () => {
            if (pc.iceConnectionState !== lastIceState) {
                lastIceState = pc.iceConnectionState
                this.logger.info?.({ ice: lastIceState, at: elapsed() }, "[call-media] relay ICE state")
            }
            if (pc.iceConnectionState === "failed") {
                clearTimeout(iceTimer)
                rejectOpen?.(new Error("ICE toward relay failed (state=failed at " + elapsed() + ")"))
            }
        }
        pc.onconnectionstatechange = () => {
            this.logger.info?.({ conn: pc.connectionState, ice: pc.iceConnectionState, at: elapsed() }, "[call-media] relay PC connection state")
        }

        const opened = new Promise((resolve, reject) => {
            rejectOpen = reject
            iceTimer = setTimeout(async () => {
                // Diagnose why the channel never opened: dump candidate-pair +
                // DTLS transport state from getStats before rejecting.
                let diag = ""
                try {
                    const stats = await pc.getStats()
                    const reports = typeof stats.values === "function" ? Array.from(stats.values()) : Object.values(stats)
                    const pairs = reports.filter((r) => r.type === "candidate-pair")
                    const dtls = reports.filter((r) => r.type === "transport" || r.dtlsState)
                    diag = " | pairs=" + JSON.stringify(pairs.map((p) => ({ state: p.state, sent: p.requestsSent, recv: p.responsesReceived, nominated: p.nominated })))
                        + " dtls=" + JSON.stringify(dtls.map((d) => ({ dtlsState: d.dtlsState, selected: d.selectedCandidatePairId })))
                } catch { diag = " (stats unavailable)" }
                reject(new Error("relay DataChannel open timed out after " + (timeoutMs / 1000) + "s (ice=" + (lastIceState || "n/a") + " at " + elapsed() + ")" + diag))
            }, timeoutMs)
            dc.onopen = () => { clearTimeout(iceTimer); this.logger.info?.({ at: elapsed() }, "[call-media] relay DataChannel OPEN"); resolve() }
            dc.onerror = (e) => { clearTimeout(iceTimer); reject(new Error("relay DataChannel error: " + (e?.error?.message || e?.message || "unknown"))) }
        })

        const offer = await pc.createOffer()
        await pc.setLocalDescription(offer)

        // Synthetic remote answer describing the relay as a passive DTLS peer
        // with a host candidate at its public endpoint (the relay never sees
        // this SDP — it only configures the local stack). setup:passive means
        // the relay is the DTLS server and WE are the client (meowcaller's
        // dtls.Client). edgeray active mode flips the relay to DTLS client.
        const setupLine = dtlsActiveMode ? "a=setup:active" : "a=setup:passive"
        let answer = offer.sdp
            .replace(/a=setup:actpass/g, setupLine)
            .replace(/a=ice-ufrag:[^\r\n]+/g, `a=ice-ufrag:${iceUfrag}`)
            .replace(/a=ice-pwd:[^\r\n]+/g, `a=ice-pwd:${icePwd}`)
            .replace(/a=fingerprint:[^\r\n]+/g, `a=fingerprint:sha-256 ${RELAY_DTLS_FINGERPRINT}`)
            .replace(/a=ice-options:[^\r\n]+\r?\n/g, "")
            .replace(/a=max-message-size:[^\r\n]+/g, "a=max-message-size:1200")
            .replace(/a=candidate:[^\r\n]+\r?\n/g, "")
            .replace(/a=end-of-candidates\r?\n?/g, "")
        // Offer EXACTLY ONE remote candidate: the chosen relay on the web port
        // 3480. Multiple candidates make libwebrtc probe/switch pairs, sending
        // our DC traffic to several relays at once — each then sees allocates
        // with a foreign XOR and the error storm gets the channel killed ~9s
        // in. One candidate = one pair = one relay, deterministically.
        const candTargets = [
            `a=candidate:1 1 udp 2122262783 ${endpoint.ip} 3480 typ host generation 0 network-cost 5`,
        ]
        answer = `${answer}${candTargets.join("\r\n")}\r\na=end-of-candidates\r\n`

        await pc.setRemoteDescription({ type: "answer", sdp: answer })
        await opened

        return { pc, dc }
    }

    // ------------------------------------------------------------------
    // Outbound protect: RTP header → E2E SRTP → WARP MI tag
    // ------------------------------------------------------------------

    protectAudio(opusPayload) {
        let payload = opusPayload
        if (this._peerMlow) {
            const esc = mlowEscapeOpus(payload)
            if (esc) payload = esc
        }
        opusPayload = payload
        const header = this.stream.nextPacket(opusPayload)
        // [MOD live-verified 2027-01-01] MLow speech headers MUST be X=1 with
        // the 16-byte profile-stub shape — the exact bytes the reference
        // sender (whatsapp-rust EncodeRtpHeader: size>12 ⇒ X=1) and the real
        // phone's own sender both emit (captured: xBit=true, headerLen=16).
        // Forcing X=0 made the peer parse a 12-byte header, shifting every
        // payload by 4 bytes (0xdebe stub became payload) → decoder PLC
        // skips/repeats and an unrecognizable melody despite zero RTP loss.
        // (The earlier "X=1 dropped" note predated the sender-key fix and
        // was confounded by it.)
        if (this._peerMlow && header.extensionWord == null) header.xAlways = true
        const roc = this.sendRoc.advance(header.sequenceNumber)
        let packet = encodeRtpHeader(header)
        const encrypted = cryptPayload(this.sendKeys, header.ssrc, header.sequenceNumber, roc, opusPayload)
        packet = Buffer.concat([packet, encrypted])
        const tag = computeWarpMITag(this.sendKeys.authKey, packet, roc, WARP_MI_TAG_LEN)
        this.stats.packetsSent++
        this.stats.octetsSent += opusPayload.length
        this.stats.rtpTimestamp = header.timestamp
        if (this._peerMlow) {
            const k = opusPayload.length ? opusPayload[0] & 0xf8 : -1
            this._sentB0 = this._sentB0 || {}
            this._sentB0[k] = (this._sentB0[k] || 0) + 1
        }
        const full = Buffer.concat([packet, tag])
        if (this._peerMlow) {
            this._capture("outbound-frames.jsonl", {
                at: Date.now(), seq: header.sequenceNumber, ts: header.timestamp,
                len: opusPayload.length, hex: opusPayload.toString("hex").slice(0, 400),
            })
        }
        if (this._peerMlow && !this._sentRawSample) {
            this._sentRawSample = full.subarray(0, 24).toString("hex")
        }
        return full
    }

    // ------------------------------------------------------------------
    // Inbound unprotect: strip tag → parse → decrypt (per peer candidate)
    // ------------------------------------------------------------------

    unprotectRtp(packet) {
        if (!packet || packet.length < 12 + WARP_MI_TAG_LEN) return null
        const tag = packet.subarray(packet.length - WARP_MI_TAG_LEN)
        const body = packet.subarray(0, packet.length - WARP_MI_TAG_LEN)
        const header = parseRtpHeader(body)
        if (!header || header.headerLength >= body.length) return null
        const payload = body.subarray(header.headerLength)

        // try each candidate participant key set; the WARP MI tag tells us which
        this._recvKeysCache = this._recvKeysCache || {}
        this._recvRocs = this._recvRocs || {}
        const candidates = [...this._recvCandidates].filter(Boolean)
        for (const candidate of candidates) {
            if (!this._recvKeysCache[candidate]) this._recvKeysCache[candidate] = deriveE2eKeys(this.callKey, candidate)
            if (!this._recvRocs[candidate]) this._recvRocs[candidate] = new RecvRocTracker()
            const keys = this._recvKeysCache[candidate]
            const roc = this._recvRocs[candidate]
            const estimate = roc.estimateRoc(header.sequenceNumber)
            // tolerate reordering across the seq wrap: try estimate-1..+1
            for (const tryRoc of [estimate, (estimate + 1) >>> 0, (estimate - 1) >>> 0]) {
                const expected = computeWarpMITag(keys.authKey, body, tryRoc, tag.length)
                if (tag.equals(expected)) {
                    roc.commitRoc(tryRoc, header.sequenceNumber)
                    const plain = cryptPayload(keys, header.ssrc, header.sequenceNumber, tryRoc, payload)
                    return { header, payload: plain, participantId: candidate, verified: true }
                }
            }
        }
        // no candidate verified — fall back to the primary keys (best effort),
        // but mark it UNVERIFIED: the tag mismatch means our key derivation
        // (epoch / participant id) does not match this sender
        const roc = this.recvRoc.estimateRoc(header.sequenceNumber)
        this.recvRoc.commitRoc(roc, header.sequenceNumber)
        const plain = cryptPayload(this.recvKeys, header.ssrc, header.sequenceNumber, roc, payload)
        return { header, payload: plain, participantId: this._recvCandidates[0] || "?", verified: false }
    }

    // ------------------------------------------------------------------
    // connect(): open the relay channel, allocate, and run the media loops
    // ------------------------------------------------------------------

    async connect(opts = {}) {
        if (this.connected) return this
        const endpoint = this._pickEndpoint()
        if (!endpoint) throw new Error("relay has no usable endpoint (no <te2> in the relay block)")

        this.logger.info?.(
            { relay: `${endpoint.relayName || "?"} ${endpoint.ip}:${endpoint.port}`, tokenId: endpoint.tokenId, isFna: !!endpoint.isFna, inbound: this.inbound },
            "[call-media] connecting relay DataChannel"
        )

        const { pc, dc } = await this._openRelayChannel(endpoint, opts.channelTimeoutMs || 25000)
        this._bindChannel(pc, dc, endpoint)

        // STUN allocate + consent ping (BEFORE any RTP)
        this._sendAllocate()
        this._dcSend(buildWhatsappPing())
        this.connected = true
        this.emit("connected", { ip: endpoint.ip, port: endpoint.port, relayName: endpoint.relayName })
        this.logger.info?.({ ssrc: this.ssrc, streamSsrcs: this.streamSsrcs }, "[call-media] relay channel open — allocate sent")

        // 1 Hz keepalive: re-allocate + ping (NO STUN binding-requests — they
        // flip the relay into ICE-consent mode and the bridge never forms)
        this._startKeepalive()
        this._startMediaLoops()
        return this
    }

    _bindChannel(pc, dc, endpoint) {
        this.pc = pc
        this.dc = dc
        this.endpoint = endpoint
        dc.onclose = () => { if (this.pc === pc) this.close() }
        dc.onerror = () => { /* logged via pc state */ }
        dc.onmessage = (event) => this._onRelayPacket(event.data)
    }

    _startKeepalive() {
        if (this._keepaliveTimer) return
        this._keepaliveTimer = setInterval(() => {
            if (this.closed) return
            try {
                this._sendAllocate()
                this._dcSend(buildWhatsappPing())
            } catch { /* best effort */ }
        }, 1000)
    }

    /**
     * Join the relay endpoint the callee named in its accept <te>. If we are
     * already on that relay (same ip), just note it. Otherwise open a second
     * channel to it (web port 3480) and swap the live transport. Resolves with
     * the endpoint we ended up on: { joined: bool, ip, port }.
     */
    async joinCalleeEndpoint(ip, port, timeoutMs = 12000) {
        if (!ip || !port) return { joined: false, ip: this.endpoint?.ip, port: this.endpoint?.port }
        this.calleeEndpoint = { ip, port }
        if (this.closed) return { joined: false, ip, port }
        if (this.endpoint?.ip === ip) {
            this.logger.info?.({ relay: `${ip}:${port}` }, "[call-media] already on the callee's relay")
            return { joined: true, ip, port }
        }
        // find a te2 entry for this ip to reuse its metadata/token
        const ep = (this.relay?.endpoints || []).find((e) => e && !e.isFna && e.ip === ip)
        const target = { ...ep, ip, port: 3480, relayName: ep?.relayName || "callee-relay" }
        this.logger.info?.({ relay: `${ip}:3480 (callee named ${ip}:${port})` }, "[call-media] joining the callee's relay")
        try {
            const { pc, dc } = await this._openRelayChannel(target, timeoutMs)
            // swap transports
            const oldPc = this.pc
            this._bindChannel(pc, dc, target)
            this._allocWinner = null
            this._errorRelayHint = null
            this._sendAllocate()
            this._dcSend(buildWhatsappPing())
            try { oldPc?.close() } catch { /* best effort */ }
            this.emit("connected", { ip: target.ip, port: target.port, relayName: target.relayName, rejoined: true })
            return { joined: true, ip: target.ip, port: target.port }
        } catch (e) {
            this.logger.warn?.({ err: String(e?.message || e), relay: `${ip}:3480` }, "[call-media] could not join the callee's relay — staying on current")
            return { joined: false, ip: this.endpoint?.ip, port: this.endpoint?.port }
        }
    }

    /** Media loops: silence source, 60 ms RTP tick, 1.5 s SRTCP. Idempotent. */
    _startMediaLoops() {
        // audio: silence until a real source is attached, so the relay always
        // sees our SSRC (it won't bridge the peer's media otherwise)
        if (!this._ffInput) this._startFfmpeg(null)

        // 60 ms send loop
        if (!this._sendTimer) this._sendTimer = setInterval(() => this._tick(), AUDIO_FRAME_MS)

        // 1500 ms compound SRTCP SR+SDES
        if (!this._rtcpTimer) this._rtcpTimer = setInterval(() => {
            if (this.closed || !this.connected) return
            try {
                const sr = buildSenderReport(this.ssrc, this.stats, Date.now())
                const sdes = buildSourceDescription(this.ssrc, this.cname)
                const plain = Buffer.concat([sr, sdes])
                const packet = protectSrtcp(this.sendSrtcpKeys, this.ssrc, this.srtcpIndex++, plain)
                this._dcSend(packet)
                if (this.videoStats.packetsSent > 0) {
                    const vsr = buildSenderReport(this.videoSsrc, this.videoStats, Date.now())
                    const vsdes = buildSourceDescription(this.videoSsrc, this.cname)
                    const vpacket = protectSrtcp(this.sendSrtcpKeys, this.videoSsrc, this.videoSrtcpIndex++, Buffer.concat([vsr, vsdes]))
                    this._dcSend(vpacket)
                }
            } catch (e) {
                this.logger.debug?.({ err: e?.message }, "[call-media] SRTCP send failed")
            }
        }, 1500)

        // 5 s telemetry summary: what has the relay been sending us?
        if (!this._summaryTimer) this._summaryTimer = setInterval(() => {
            if (this.closed) return
            this.logger.info?.(
                {
                    stunIn: this._stunIn || {},
                    mediaIn: this._mediaInCount || {},
                    rtpVerify: Object.fromEntries(Object.entries(this._rtpVerify || {}).map(([ssrc, s]) => [ssrc, `v${s.v}/u${s.u}`])),
                    // [diag] first-byte signature of inbound payloads: MLow 60ms
                    // frames are 0x50..0x57, 20ms 0x48..0x4f — if the peer sends
                    // MLow, its client is in MLow mode for this call.
                    payloadFirstByte: Object.fromEntries(Object.entries(this._payloadB0 || {}).slice(-3).map(([b, n]) => [`0x${b.toString(16)}`, n])),
                    bindingReqReplied: this._bindingReqCount || 0,
                    dcIn: this._inboundCount || 0,
                    winner: this._allocWinner ? `${this._allocWinner.ip}:${this._allocWinner.port}` : null,
                    rtpSent: this.stats?.packetsSent || 0,
                    // [diag] OUR send pacing: avg/max deviation of the inter-send
                    // gap from the 60 ms cadence (separates our jitter from network
                    // jitter seen in the peer RR), + multiframe builder rejects.
                    sendGapAvgMs: this._gapN ? Math.round((this._gapSum / this._gapN) * 10) / 10 : null,
                    sendGapMaxMs: this._gapMax || 0,
                    builderRejects: this._builderRejects || 0,
                    sentFirstByte: Object.fromEntries(Object.entries(this._sentB0 || {}).map(([b, n]) => [`0x${b.toString(16)}`, n])),
                    sentRawSample: this._sentRawSample || null,
                },
                "[call-media] relay telemetry"
            )
        }, 5000)
    }

    _sendAllocate() {
        if (!this.relay?.key?.length) throw new Error("relay has no <key>")
        if (!this._allocTx) this._allocTx = new Map() // txId hex -> { ip, port, tokenId }

        // The relay validates the allocate's XOR-RELAYED-ADDRESS against its own
        // address, and libwebrtc may have selected ANY of the offered candidates
        // (not necessarily this.endpoint). Send one allocate per known relay
        // endpoint with that endpoint's token; exactly the one matching the
        // connected relay succeeds. After a success, stick to the winner.
        const targets = []
        if (this._allocWinner) {
            targets.push(this._allocWinner)
        } else {
            const seen = new Set()
            const push = (ip, port, tokenId) => {
                const k = `${ip}:${port}#t${tokenId}`
                if (!ip || !port || seen.has(k)) return
                seen.add(k)
                targets.push({ ip, port, tokenId })
            }
            // Single candidate = single connected relay (the chosen te2
            // endpoint on the web port 3480). A wrong-XOR volley to many
            // relays caused error storms that got the channel killed.
            push(this.endpoint.ip, 3480, this.endpoint.tokenId)
            // plus the relay the error message told us about (if any)
            if (this._errorRelayHint) {
                for (let t = 0; t < (this.relay?.tokens?.length || 0); t++) {
                    push(this._errorRelayHint.ip, this._errorRelayHint.port, t)
                }
            }
        }
        if (!targets.length) throw new Error("no relay endpoints to allocate on")

        for (const target of targets) {
            const endpointXor = encodeXorRelayEndpoint(target.ip, target.port)
            if (!endpointXor) continue
            // credential source per target: the per-leg group block owns the
            // c01-family relays (its te2 token_id indexes ITS token table and
            // its <key> is the allocate MI key for them); everything else uses
            // the announcement block (this.relay)
            const gr = this.groupRelay
            const src = (this.group && gr?.key?.length && (gr.endpoints || []).some((e) => e && !e.isFna && e.ip === target.ip))
                ? gr
                : this.relay
            const token = src?.tokens?.[target.tokenId] || src?.tokens?.[0]
                || (src === gr ? (this.relay?.tokens?.[target.tokenId] || this.relay?.tokens?.[0]) : undefined)
            if (!token) continue
            const txId = crypto.randomBytes(12)
            const allocate = buildWasmAllocateRequest(
                txId, token, endpointXor, this.streamSsrcs, src.key,
                {
                    participantPids: this.group ? this._groupPids : [],
                    appDataSsrc: this.appDataSsrc,
                    hbhFecSsrcs: this.group && this._groupPids.length > 1 ? [this.hbhFecTxSsrc, this.hbhFecRxSsrc] : null,
                }
            )
            this._allocTx.set(txId.toString("hex"), target)
            if (!this._loggedAllocReq) {
                this._loggedAllocReq = true
                this.logger.info?.(
                    { hex: allocate.toString("hex").slice(0, 400), len: allocate.length, targets: targets.map((t) => `${t.ip}:${t.port}#t${t.tokenId}`), tokenLen: token.length, group: !!this.group, participantPids: this.group ? this._groupPids : [], srcIsGroupRelay: src === gr && !!gr },
                    "[call-media] allocate request dump (first)"
                )
            }
            this._dcSend(allocate)
        }
    }

    _dcSend(data) {
        if (this.closed || !this.dc) return
        try {
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
            this.dc.send(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
        } catch (e) {
            this.logger.debug?.({ err: e?.message }, "[call-media] DataChannel send failed")
        }
    }

    _onRelayPacket(data) {
        if (this.closed || !data) return
        const pkt = Buffer.from(data)

        if (!this._inboundCount) this._inboundCount = 0
        if (this._inboundCount < 8) {
            this._inboundCount++
            this.logger.info?.(
                { n: this._inboundCount, len: pkt.length, head: pkt.toString("hex").slice(0, 80) },
                "[call-media] inbound DC packet"
            )
        }

        const kind = classifyRelayPacket(pkt)
        if (kind !== RELAY_PACKET_STUN) {
            // log the first few non-STUN (media/other) packets regardless of
            // the cap — evidence of peer traffic / bridge state
            const kname = kind === RELAY_PACKET_RTP ? "rtp" : kind === RELAY_PACKET_RTCP ? "rtcp" : "other"
            if (!this._mediaInCount) this._mediaInCount = {}
            this._mediaInCount[kname] = (this._mediaInCount[kname] || 0) + 1
            this._lastMediaInAt = Date.now() // [MOD] peer-media recency (spurious-timeout guard)
            if (this._mediaInCount[kname] <= 3) {
                this.logger.info?.(
                    { kind: kname, n: this._mediaInCount[kname], len: pkt.length, head: pkt.toString("hex").slice(0, 60) },
                    "[call-media] inbound MEDIA packet"
                )
            }
        }
        if (kind === RELAY_PACKET_STUN) {
            const mt = stunMessageType(pkt)
            if (!this._stunIn) this._stunIn = {}
            this._stunIn[mt] = (this._stunIn[mt] || 0) + 1
            if (mt === STUN_MSG_BINDING_REQUEST) {
                // answer the relay's consent-freshness binding request
                const resp = buildBindingSuccess(pkt, this.relay?.key)
                if (resp) this._dcSend(resp)
                if (!this._bindingReqCount) this._bindingReqCount = 0
                this._bindingReqCount++
                if (this._bindingReqCount <= 3) {
                    this.logger.info?.({ n: this._bindingReqCount, len: pkt.length }, "[call-media] relay binding-request → replied binding-success")
                }
            } else if (mt === STUN_MSG_ALLOCATE_SUCCESS) {
                const txHex = pkt.subarray(8, 20).toString("hex")
                const winner = this._allocTx?.get(txHex)
                if (winner) {
                    this._allocWinner = winner
                    this.logger.info?.(
                        { relay: `${winner.ip}:${winner.port}`, tokenId: winner.tokenId, len: pkt.length },
                        "[call-media] relay allocate SUCCESS ✅ (winner locked)"
                    )
                } else {
                    this.logger.info?.({ len: pkt.length }, "[call-media] relay allocate SUCCESS ✅")
                }
                this.emit("relay", { event: "allocate-success" })
            } else if (mt === STUN_MSG_ALLOCATE_ERROR) {
                // extract the relay's self-reported address from the reason
                // phrase: "… Destination address: A.B.C.D:P relay address: E.F.G.H:P"
                try {
                    const alen = pkt.readUInt16BE(2)
                    let p = 20
                    while (p + 4 <= 20 + alen) {
                        const at = pkt.readUInt16BE(p), l = pkt.readUInt16BE(p + 2)
                        if (at === 0x0009) {
                            const reason = pkt.subarray(p + 8, p + 4 + l).toString("utf8")
                            const m = reason.match(/relay address:\s*(\d+\.\d+\.\d+\.\d+):(\d+)/)
                            if (m && !this._errorRelayHint) {
                                this._errorRelayHint = { ip: m[1], port: +m[2] }
                                this.logger.info?.(
                                    { hint: `${m[1]}:${m[2]}`, reason: reason.slice(0, 110) },
                                    "[call-media] connected relay identified from allocate error — retrying with correct XOR"
                                )
                                // immediately retry with the correct endpoint
                                this._sendAllocate()
                            }
                            break
                        }
                        p += 4 + l + ((4 - l % 4) % 4)
                    }
                } catch { /* best effort */ }
                if (!this._loggedAllocErrs) this._loggedAllocErrs = 0
                if (this._loggedAllocErrs < 2) {
                    this._loggedAllocErrs++
                    this.logger.warn?.({ len: pkt.length, hex: pkt.toString("hex").slice(0, 260) }, "[call-media] relay allocate ERROR (dump)")
                }
                this.emit("relay", { event: "allocate-error" })
            } else if (mt === STUN_MSG_WHATSAPP_PONG) {
                this.emit("relay", { event: "pong" })
            }
            return
        }
        if (kind === RELAY_PACKET_RTCP) {
            this.emit("rtcp", { data: pkt })
            // [MOD] decode the peer's SRTCP receiver reports — their honest
            // view of OUR stream (packets received / lost / jitter). This is
            // the ground-truth diagnostic for one-way-audio bugs.
            try {
                if (!this._recvSrtcpCandidates) this._refreshRecvSrtcpKeys()
                let r = null
                let usedId = this._recvSrtcpVerifiedId
                if (usedId) {
                    const cand = this._recvSrtcpCandidates.find((c) => c.id === usedId)
                    if (cand) r = unprotectSrtcp(cand.keys, pkt)
                }
                if (!r || !r.verified) {
                    for (const cand of this._recvSrtcpCandidates || []) {
                        const rr = unprotectSrtcp(cand.keys, pkt)
                        if (rr?.verified) { r = rr; usedId = cand.id; this._recvSrtcpVerifiedId = cand.id; break }
                        if (!r) r = rr
                    }
                }
                if (r) {
                    const blocks = parseRtcpReportBlocks(r.plain)
                    if (!this._rtcpDbg) {
                        this._rtcpDbg = 1
                        this.logger.info?.(
                            { len: pkt.length, hex: pkt.toString("hex").slice(0, 200), verified: !!r.verified, encrypted: !!r.encrypted, via: usedId, blocksParsed: blocks.length, blockSsrcs: blocks.map((b) => b.ssrc), ourSsrc: this.ssrc },
                            "[call-media] first inbound RTCP (debug)"
                        )
                    }
                    for (const b of blocks) {
                        const bySsrc = this._rrStatsBySsrc || (this._rrStatsBySsrc = {})
                        const cur = bySsrc[b.ssrc] || (bySsrc[b.ssrc] = {})
                        const isFirst = cur.extHighestSeq === undefined
                        const changed = !isFirst && cur.extHighestSeq !== b.extHighestSeq
                        Object.assign(cur, b, { srtcpVerified: !!r.verified, via: usedId })
                        if (b.ssrc === this.ssrc) Object.assign(this._rrStats || (this._rrStats = {}), b, { srtcpVerified: !!r.verified, via: usedId })
                        if (isFirst || changed) {
                            this.logger.info?.(
                                { ourSsrc: b.ssrc, theirHighestSeq: b.extHighestSeq, theirCumLost: b.cumLost, theirFractionLostPct: Math.round((b.fractionLost / 256) * 100), jitter: b.jitter, srtcpVerified: !!r.verified },
                                "[call-media] 📊 peer RR — their view of OUR stream"
                            )
                        }
                    }
                }
            } catch { /* best effort */ }
            return
        }
        if (kind !== RELAY_PACKET_RTP) return

        // group forwarding header (0x09 …)
        const unwrapped = unwrapGroupForwardingPacket(pkt)
        if (!unwrapped.valid) return
        const media = unwrapped.payload
        if (!media) return

        const result = this.unprotectRtp(media)
        if (!result) return
        // per-SSRC verify stats: an unverified tag = our group key derivation
        // does not match that sender (epoch or participant id wrong)
        if (!this._rtpVerify) this._rtpVerify = {}
        {
            const s = this._rtpVerify[result.header.ssrc] || (this._rtpVerify[result.header.ssrc] = { v: 0, u: 0, firstAt: Date.now() })
            if (result.verified) s.v++; else s.u++
            if (s.v + s.u === 1) {
                this.logger.info?.(
                    { ssrc: result.header.ssrc, pt: result.header.payloadType, verified: !!result.verified, participantId: result.participantId, xBit: (media[0] & 0x10) !== 0, headerLen: result.header.headerLength },
                    "[call-media] new inbound SSRC"
                )
            }
        }
        this.rxCount++
        if (this.rxCount === 1) {
            this.logger.info?.({ bytes: pkt.length }, "[call-media] 🎉 FIRST RTP RECEIVED FROM PEER — media bridge is UP")
        }
        // [diag] full dump of the first inbound RTP packets — ground truth for
        // comparing THEIR wire shape (header, marker, ts cadence, payload TOC)
        // against ours.
        if (this.rxCount <= 24 && (this.rxCount <= 6 || this.rxCount % 6 === 0)) {
            const h = result.header
            const dts = this._dbgLastTs !== undefined && h.timestamp >= this._dbgLastTs ? h.timestamp - this._dbgLastTs : null
            this.logger.info?.(
                {
                    n: this.rxCount, ssrc: h.ssrc, pt: h.payloadType, seq: h.sequenceNumber, ts: h.timestamp,
                    dts, marker: h.marker, headerLen: h.headerLength, xBit: (media[0] & 0x10) !== 0,
                    payloadLen: result.payload?.length, payloadHex: result.payload?.toString("hex").slice(0, 80),
                },
                "[call-media] 🔬 inbound RTP dump"
            )
            this._dbgLastTs = h.timestamp
        }
        this.emit("rtp", {
            header: result.header,
            payload: result.payload,
            participantId: result.participantId,
            verified: !!result.verified,
            groupWrapped: unwrapped.wrapped,
        })
        // [diag] inbound payload first-byte histogram (MLow signature probe)
        if (result.payload?.length) {
            if (!this._payloadB0) this._payloadB0 = {}
            const b = result.payload[0]
            this._payloadB0[b] = (this._payloadB0[b] || 0) + 1
            // Optional inbound frame capture (set CALL_CAPTURE_DIR to enable)
            this._capture("inbound-frames.jsonl", {
                at: Date.now(), ssrc: result.header.ssrc, seq: result.header.sequenceNumber,
                ts: result.header.timestamp, len: result.payload.length,
                rh: media.subarray(0, 24).toString("hex"),
                hex: result.payload.toString("hex").slice(0, 340),
            })
        }
    }

    // ------------------------------------------------------------------
    // Audio source management (ffmpeg → Ogg Opus → frame queue)
    // ------------------------------------------------------------------

    /** Persistent native MLow encoder for the whole session.
     * [MOD live-verified 2027-01-01] MLow frames are predictive (LSF/pitch/
     * synthesis state carries across frames). Restarting the encoder per
     * source desyncs the peer decoder — which stays synced to the PREVIOUS
     * encoder — and garbles the whole stream (skips/repeats, unrecognizable
     * melody) despite zero packet loss. The reference implementation keeps
     * ONE encoder for the call and encodes silence through it until real
     * audio arrives; we do the same. */
    _ensureMlowEnc() {
        if (this._mlowEnc) return this._mlowEnc
        const mlow = spawn(MLOWENC_BIN, [String(MLOW_BITRATE)], { stdio: ["pipe", "pipe", "pipe"] })
        this._mlowEnc = mlow
        mlow.on("error", (e) => {
            if (this._mlowEnc === mlow) this._mlowEnc = null
            this.logger.warn?.("[call-media] mlowenc: " + e.message + " — falling back to silence")
        })
        mlow.stderr.on("data", (d) => this.logger.debug?.(`[mlowenc] ${d}`))
        // EPIPE armor: a write to a torn-down pipe must never take the bot down.
        for (const s of [mlow.stdin, mlow.stdout, mlow.stderr]) {
            s.on("error", () => { /* pipe torn down — close handlers do the rest */ })
        }
        mlow.on("close", (code) => {
            if (this._mlowEnc === mlow) this._mlowEnc = null
            if (!this.closed && code !== 0 && code !== null) {
                this.logger.warn?.({ code }, "[call-media] mlowenc exited nonzero — outbound audio stops")
            }
        })
        let mbuf = Buffer.alloc(0)
        mlow.stdout.on("data", (chunk) => {
            mbuf = mbuf.length ? Buffer.concat([mbuf, chunk]) : chunk
            while (mbuf.length >= 2) {
                const len = mbuf.readUInt16BE(0)
                if (mbuf.length < 2 + len) break
                const frame = mbuf.subarray(2, 2 + len)
                mbuf = mbuf.subarray(2 + len)
                if (!Array.isArray(this._frameQueue)) this._frameQueue = []
                if (this._frameQueue.length < FRAME_QUEUE_HARD_CAP) this._frameQueue.push(Buffer.from(frame))
                else this._noteQueueDrop()
                this._pauseProducerIfNeeded()
            }
        })
        return mlow
    }

    _startFfmpeg(input, opts = {}) {
        this._stopFfmpeg()
        this._ffInput = input
        this._trackEnded = false
        this._producerPaused = false
        const gen = (this._ffGen = (this._ffGen || 0) + 1)
        // [MOD] When a file source ends (ffmpeg decodes file inputs at full
        // speed, so EOF can arrive almost immediately), the follow-up silence
        // source must NOT clear frames that are still queued for playback.
        // Clearing here discarded nearly the whole track and left only a
        // glitchy fragment before the silence encoder took over.
        // In native MLow mode the queue is NEVER cleared on source switches:
        // every encoded frame must reach the wire in order or the peer
        // decoder's predictive state desyncs (see _ensureMlowEnc).
        const resolved = resolveAudioQuality(this._audioQuality)
        const nativeMlow = this._peerMlow && process.env.CALL_NATIVE_MLOW !== "0" && !resolved.escape
        if (opts.forceReset) { this._frameQueue = [] } // keep _silencePayload: cached silence stays valid across resets
        else if (!opts.preserveQueue && !nativeMlow) this._frameQueue = []
        if (!Array.isArray(this._frameQueue)) this._frameQueue = []

        const args = input
            // [MOD] NO -re for file inputs: decode at full speed, buffer all
            // frames, and let OUR 60ms send timer pace the stream. With -re,
            // ffmpeg's decode jitter caused queue underruns (skipped ticks =
            // audible gaps: "glitching, not smooth") and the 64-frame cap
            // dropped burst frames.
            ? ["-hide_banner", "-loglevel", "error", ...(input !== "-" && opts.seekSec > 0 ? ["-ss", String(opts.seekSec)] : []), "-i", input]
            // infinite generated silence keeps the stream alive pre-file / post-file.
            // -re paces generation at realtime so the (never-discard) MLow
            // queue cannot run minutes ahead of playback (see _ensureMlowEnc).
            : ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono"]

        // resolve ffmpeg: prefer system, fall back to ffmpeg-static (platform
        // wipes system packages between turns — ffmpeg-static in node_modules
        // is reinstalled the same way and survives within a session)
        const FF = (() => { try { return require("ffmpeg-static") || "ffmpeg" } catch { return "ffmpeg" } })()

        // ------------------------------------------------------------------
        // MLow profile: NATIVE smpl/MLow encoding. ffmpeg decodes any input to
        // 16 kHz mono PCM and pipes it into the opus_mlow encoder CLI, which
        // emits one native 60 ms MLow frame (TOC 0x50-family, the exact shape
        // the real client sends) per u16-BE-length-prefixed record. Frames go
        // on the wire untouched: no grouping, no Opus escape.
        // ------------------------------------------------------------------
        // CALL_NATIVE_MLOW=0 forces the standard-Opus + MLow-escape path even
        // for MLow-profile peers (live A/B experiment 2027-01-01: the native
        // smpl encoder mangled music waveforms on the callee despite clean
        // transport stats; CELT+escape may carry music far better).
        // A music preset / escape:true / CALL_OPUS_ESCAPE=1 does the same
        // per-track (see resolveAudioQuality).
        if (nativeMlow) {
            this._fpp = 1
            args.push("-vn", "-f", "s16le", "-ar", "16000", "-ac", "1", "pipe:1")
            this._ff = spawn(FF, args, { stdio: ["ignore", "pipe", "pipe"] })
            const ff = this._ff
            ff.stderr.on("data", (d) => this.logger.debug?.(`[ffmpeg:a] ${d}`))
            ff.on("error", (e) => this.logger.warn?.("[call-media] ffmpeg audio: " + e.message))
            ff.stdout.on("error", () => { /* EPIPE armor */ })
            // ONE persistent encoder across all sources (see _ensureMlowEnc);
            // { end: false } keeps its stdin open when this source ends.
            const mlow = this._ensureMlowEnc()
            ff.stdout.pipe(mlow.stdin, { end: false })
            ff.on("close", (code, signal) => {
                if (this._ff !== ff) return
                this._ff = null
                // NOTE: the encoder is deliberately NOT killed here — its
                // predictive state must carry across source switches.
                if (input) {
                    this._trackEnded = true
                    // after a real file ends, keep the stream alive with silence
                    // (preserve any still-queued file frames — see _startFfmpeg)
                    if (!this.closed && !this._currentTrack) setTimeout(() => { if (this._ffInput === input) this._startFfmpeg(null, { preserveQueue: true }) }, 200)
                    this.emit("trackEnd", { kind: "audio", skipped: signal === "SIGKILL" })
                }
            })
            return
        }

        this._demuxer = new OggOpusDemuxer()
        const demuxer = this._demuxer
        // Effective encoder config (preset/env/escape resolution lives in
        // resolveAudioQuality): escape mode = CELT 20 ms frames (lowdelay)
        // grouped into 60 ms code-3 multiframes by _tick, then
        // mlowEscapeOpus-wrapped for MLow-profile peers in protectAudio.
        const q = resolved.q
        this._fpp = q.frameDuration === 20 ? 3 : 1
        args.push(
            "-vn",
            "-c:a", q.codec,
            "-b:a", String(q.bitrate),
            "-ar", String(q.sampleRate),
            "-ac", String(q.channels),
            "-application", q.application,
            "-frame_duration", String(q.frameDuration),
            "-f", "ogg", "pipe:1",
        )
        this._ff = spawn(FF, args, { stdio: ["ignore", "pipe", "pipe"] })
        const ff = this._ff
        ff.stderr.on("data", (d) => this.logger.debug?.(`[ffmpeg:a] ${d}`))
        ff.on("error", (e) => this.logger.warn?.("[call-media] ffmpeg audio: " + e.message))
        ff.stdout.on("data", (chunk) => {
            if (gen !== this._ffGen) return // stale producer tail: discard
            for (const frame of demuxer.push(chunk)) {
                if (this._frameQueue.length < FRAME_QUEUE_HARD_CAP) this._frameQueue.push(frame)
                else this._noteQueueDrop()
            }
            this._pauseProducerIfNeeded()
        })
        ff.on("close", (code, signal) => {
            if (this._ff !== ff) return
            this._ff = null
            if (input) {
                this._trackEnded = true
                // after a real file ends, keep the stream alive with silence
                // (preserve any still-queued file frames — see _startFfmpeg)
                if (!this.closed && !this._currentTrack) setTimeout(() => { if (this._ffInput === input) this._startFfmpeg(null, { preserveQueue: true }) }, 200)
                this.emit("trackEnd", { kind: "audio", skipped: signal === "SIGKILL" })
            }
        })
    }

    _stopFfmpeg(opts = {}) {
        // Invalidate the dying producer generation and discard its buffered
        // stdout immediately. On a source switch the killed ffmpeg's pipe
        // can still hold seconds of encoded audio (kernel + Node buffers,
        // worse when backpressure had paused the stream with a full pipe);
        // letting it drain into the NEW demuxer/queue plays the old song
        // after force-play and starts the next song from the encoder's
        // buffered-ahead position after skip.
        this._ffGen = (this._ffGen || 0) + 1
        if (this._ff) {
            const ff = this._ff
            this._ff = null
            try { ff.stdout?.destroy() } catch { /* ignore */ }
            try { ff.kill("SIGKILL") } catch { /* ignore */ }
        }
        // The persistent MLow encoder survives ordinary source switches (its
        // predictive state must not reset — see _ensureMlowEnc); only session
        // teardown (close) kills it.
        if (opts.killMlow && this._mlowEnc) {
            const mlow = this._mlowEnc
            this._mlowEnc = null
            try { mlow.kill("SIGKILL") } catch { /* ignore */ }
        }
    }

    /** Exit queue mode (manual source switch). */
    _resetQueueState() {
        const hadVideo = !!this._currentTrack?.video
        this._playQueue = []
        this._currentTrack = null
        this._paused = false
        this._trackBaseSec = 0
        this._trackFramesDequeued = 0
        this._pauseOffsetSec = 0
        if (hadVideo) this._stopFfmpegVideo()
    }

    /** Stream an audio file/URL into the call (any input ffmpeg accepts).
     *  Manual switch: exits queue mode (use append() for queued playback). */
    streamAudio(input, quality = {}) {
        if (!this.connected) throw new Error("not connected; call connect() first")
        this._resetQueueState()
        this._audioQuality = quality
        this._startFfmpeg(input)
        this.logger.info?.({ input }, "[call-media] streaming audio")
        return this
    }

    /** Stop the current audio track; reverts to silence (stays in the call). */
    stopAudio() {
        this._resetQueueState()
        this._startFfmpeg(null)
        return this
    }

    // ------------------------------------------------------------------
    // Playback queue (NTGCalls-style): append / pause / resume / skip.
    // A track is { audio?, video?, audioQuality?, videoQuality?, title? }.
    // Tracks play FIFO; when a track's decoded frames are fully SENT
    // (ffmpeg EOF + queue drained) the next track starts seamlessly.
    // Pause sends silence and keeps position; resume re-opens the source
    // with an input-seek (-ss) at the played offset.
    // ------------------------------------------------------------------
    _normalizeTrack(input, opts = {}) {
        const t = (input && typeof input === 'object') ? { ...input } : { audio: input }
        const track = {
            audio: opts.audio ?? t.audio,
            video: opts.video ?? t.video,
            audioQuality: opts.audioQuality ?? t.audioQuality,
            videoQuality: opts.videoQuality ?? t.videoQuality,
            title: opts.title ?? t.title,
        }
        if (!track.audio && !track.video) throw new Error('queue track requires an audio (or video) input')
        return track
    }

    _positionSec() {
        if (!this._currentTrack) return 0
        if (this._paused) return this._pauseOffsetSec
        const frameMs = 60 / (this._fpp || 1)
        return (this._trackBaseSec || 0) + (this._trackFramesDequeued * frameMs) / 1000
    }

    _emitQueue() {
        try { this.emit('queueUpdate', this.getQueue()) } catch { /* ignore */ }
    }

    _playTrack(track, { seekSec = 0, preserveQueue = false } = {}) {
        const hadVideo = !!this._currentTrack?.video
        this._currentTrack = track
        this._trackBaseSec = seekSec || 0
        this._trackFramesDequeued = 0
        if (track.audio) {
            if (track.audioQuality) this._audioQuality = track.audioQuality
            this._startFfmpeg(track.audio, { preserveQueue, forceReset: !preserveQueue, seekSec })
        } else {
            this._startFfmpeg(null, { forceReset: !preserveQueue })
        }
        if (track.video) this._startFfmpegVideo(track.video, track.videoQuality || {}, { seekSec })
        else if (hadVideo) this._stopFfmpegVideo()
        this.logger.info?.({ title: track.title, audio: track.audio, video: track.video }, '[call-media] queue: track started')
        try { this.emit('trackStart', { track: { ...track }, positionSec: seekSec || 0 }) } catch { /* ignore */ }
        this._emitQueue()
    }

    _advanceQueue(reason) {
        const next = this._playQueue.shift() || null
        if (next) {
            this._playTrack(next, { preserveQueue: reason === 'ended' })
        } else {
            const hadVideo = !!this._currentTrack?.video
            this._currentTrack = null
            this._paused = false
            this._trackBaseSec = 0
            this._trackFramesDequeued = 0
            this._startFfmpeg(null, { forceReset: reason === 'skip' })
            if (hadVideo) this._stopFfmpegVideo()
            this._emitQueue()
        }
    }

    /** Append a track to the playback queue (starts immediately if idle).
     *  @returns {CallQueueSnapshot} */
    append(input, opts = {}) {
        if (!this.connected) throw new Error('not connected; call connect() first')
        // local .m3u/.m3u8 file -> enqueue the whole playlist
        if (typeof input === 'string' && !/^https?:\/\//i.test(input) && /\.m3u8?$/i.test(input)) {
            try {
                if (fs.existsSync(input)) {
                    return this._appendM3UText(fs.readFileSync(input, 'utf8'), path.dirname(path.resolve(input)), input, opts)
                }
            } catch (e) { if (!e || e.code !== 'ENOENT') throw e }
        }
        const track = this._normalizeTrack(input, opts)
        if (!this._currentTrack && !this._paused) this._playTrack(track)
        else { this._playQueue.push(track); this._emitQueue() }
        return this.getQueue()
    }

    /** Alias of append(). */
    enqueue(input, opts = {}) { return this.append(input, opts) }

    _appendM3UText(text, base, source, opts = {}) {
        // HLS playlist (#EXT-X-*) is a single stream, not a track list —
        // hand it to ffmpeg as one input.
        if (/#EXT-X-/i.test(text)) {
            return this.append({ audio: source, title: opts.title })
        }
        const tracks = parseM3UPlaylist(text, base)
        if (!tracks.length) throw new Error(`no playable entries in playlist: ${source}`)
        for (const t of tracks) this.append(t)
        return this.getQueue()
    }

    /** Play an M3U/M3U8 playlist (local file path or http(s) URL): parses
     *  the entries and appends them all to the queue (first one plays if
     *  idle). HLS (#EXT-X-) playlists are treated as a single stream. */
    async appendM3U(source, opts = {}) {
        if (!this.connected) throw new Error('not connected; call connect() first')
        let text, base
        if (/^https?:\/\//i.test(source)) {
            const res = await fetch(source)
            if (!res.ok) throw new Error(`appendM3U: HTTP ${res.status} fetching ${source}`)
            text = await res.text()
            base = source
        } else {
            text = await fs.promises.readFile(source, 'utf8')
            base = path.dirname(path.resolve(source))
        }
        return this._appendM3UText(text, base, source, opts)
    }

    /** Pause the current track: silence is sent, position is kept. */
    pause() {
        if (!this._currentTrack || this._paused) return false
        this._pauseOffsetSec = this._positionSec()
        this._pauseStartSec = this._pauseOffsetSec
        this._paused = true
        // [MOD] seamless pause: keep the decode/encode pipeline and all
        // buffered song frames intact (the old forceReset teardown threw
        // the whole buffered queue away and resume paid a full ffmpeg +
        // encoder restart -- the few-seconds lag on every resume). While
        // paused, _tick sends cached silence frames instead of dequeuing
        // song frames; position simply stops advancing.
        if (this._currentTrack.video) this._stopFfmpegVideo()
        this._emitQueue()
        return true
    }

    /** Resume a paused track from the kept position (input-seek). */
    resume() {
        if (!this._paused || !this._currentTrack) return false
        this._paused = false
        // [MOD] seamless resume (see pause()): pipeline and buffered frames
        // survived the pause, so just flip back to dequeuing them -- no
        // restart gap. Only a seek-while-paused still needs the restart.
        if (this._pauseOffsetSec !== this._pauseStartSec) {
            this._playTrack(this._currentTrack, { seekSec: this._pauseOffsetSec })
        } else if (this._currentTrack.video) {
            try { this._startFfmpegVideo(this._currentTrack.video, this._currentTrack.videoQuality || {}, { seekSec: this._positionSec() }) } catch { /* ignore */ }
        }
        this._emitQueue()
        return true
    }

    /** Seek the current track to an absolute position (seconds).
     *  While paused, only the resume offset moves. Seeking past the end
     *  ends the track (queue advances as usual). */
    seek(positionSec) {
        if (!this._currentTrack) return false
        const target = Math.max(0, Number(positionSec) || 0)
        if (this._paused) {
            this._pauseOffsetSec = target
            this._emitQueue()
            return true
        }
        this._playTrack(this._currentTrack, { seekSec: target })
        return true
    }

    /** Seek backward by N seconds (default 10) from the current position. */
    seekBack(seconds = 10) {
        if (!this._currentTrack) return false
        return this.seek(this._positionSec() - Math.max(0, Number(seconds) || 0))
    }

    /** Seek forward by N seconds (default 10) from the current position. */
    seekForward(seconds = 10) {
        if (!this._currentTrack) return false
        return this.seek(this._positionSec() + Math.max(0, Number(seconds) || 0))
    }

    /** Skip the current track; plays the next queued one (or silence). */
    skip() {
        if (!this._currentTrack && !this._playQueue.length) return false
        this._paused = false
        this._advanceQueue('skip')
        return true
    }

    /** Drop all upcoming tracks (the current track keeps playing). */
    clearQueue() {
        this._playQueue = []
        this._emitQueue()
        return this.getQueue()
    }

    /** Stop playback entirely: clear queue + current, send silence. */
    stopQueue() {
        const hadVideo = !!this._currentTrack?.video
        this._playQueue = []
        this._currentTrack = null
        this._paused = false
        this._trackBaseSec = 0
        this._trackFramesDequeued = 0
        this._pauseOffsetSec = 0
        this._startFfmpeg(null, { forceReset: true })
        if (hadVideo) this._stopFfmpegVideo()
        this._emitQueue()
        return this.getQueue()
    }

    /** Queue snapshot: { paused, current (+positionSec), upcoming, length }. */
    getQueue() {
        return {
            paused: this._paused,
            current: this._currentTrack ? { ...this._currentTrack, positionSec: this._positionSec() } : null,
            upcoming: this._playQueue.map((t) => ({ ...t })),
            length: this._playQueue.length,
        }
    }

    _pauseProducerIfNeeded() {
        if (this._producerPaused) return
        if (!this._frameQueue || this._frameQueue.length < FRAME_QUEUE_HIGH_WATER) return
        const out = this._ff?.stdout
        if (out?.pause) { out.pause(); this._producerPaused = true }
    }

    _resumeProducerIfNeeded() {
        if (!this._producerPaused) return
        if (this._frameQueue && this._frameQueue.length > FRAME_QUEUE_LOW_WATER) return
        this._producerPaused = false
        try { this._ff?.stdout?.resume() } catch { /* ignore */ }
    }

    _noteQueueDrop() {
        this._queueDrops = (this._queueDrops || 0) + 1
        if (this._queueDrops === 1 || this._queueDrops % 500 === 0) {
            this.logger.warn?.(
                { drops: this._queueDrops, queue: this._frameQueue?.length },
                "[call-media] frame queue hard cap reached -- dropping encoded frame (producer backpressure should prevent this)",
            )
        }
    }

    _tick() {
        if (this.closed || !this.connected) return
        // [MOD] wall-clock pacing with bounded catch-up: a plain 60 ms
        // setInterval drifts permanently behind after any event-loop stall
        // (GC pause, sync log write, CPU steal on small VPS) -- each stall
        // then plays as a mid-song gap/stutter ("lag in the middle, not at
        // the start"). Anchor the schedule to wall time: frames due since
        // the anchor are sent now (bounded burst), so one stall costs one
        // brief blip instead of a growing delay. RTP timestamps are
        // packet-count based, so burst arrivals stay in-order/monotonic.
        this._resumeProducerIfNeeded()
        const now = Date.now()
        if (this._sendAnchor == null) { this._sendAnchor = now; this._sendSent = 0 }
        let due = Math.floor((now - this._sendAnchor) / AUDIO_FRAME_MS) + 1 - this._sendSent
        if (due <= 0) return
        const MAX_CATCHUP = 5
        let resync = false
        if (due > MAX_CATCHUP) { due = MAX_CATCHUP; resync = true }
        let sent = 0
        while (sent < due) {
            this._catchupBurst = sent > 0
            const ok = (this._paused && this._currentTrack)
                ? this._sendSilenceOnce()
                : this._tickOnce()
            if (!ok) { this._sendAnchor = null; this._sendSent = 0; break }
            sent++
            this._sendSent++
        }
        this._catchupBurst = false
        if (resync && sent > 0) { this._sendAnchor = Date.now(); this._sendSent = 0 }
    }

    _sendSilenceOnce() {
        const payload = this._silencePayload || OPUS_SILENCE_FRAME
        if (!payload) return false
        try {
            const packet = this.protectAudio(payload)
            this._lastSendAt = Date.now()
            this._dcSend(packet)
            this.txCount++
        } catch (e) {
            this.logger.debug?.({ err: e?.message }, "[call-media] silence send failed")
        }
        return true
    }

    _tickOnce() {
        if (this.closed || !this.connected) return false
        // queue advance: current track's source ended AND its queued frames
        // are fully sent -> start the next track (or fall back to silence)
        if (this._currentTrack && !this._paused && this._trackEnded
            && (!this._frameQueue || this._frameQueue.length < this._fpp)) {
            this._advanceQueue('ended')
            return false
        }
        // _fpp=1 (standard-Opus/SILK mode): ffmpeg emits the wire frame
        // directly — a SILK WB 60 ms single (TOC 0x58), exactly what the real
        // client sends. No grouping, no builder.
        // _fpp=3 (CELT multiframe mode for a true-MLow peer): group 20 ms
        // singles into one 60 ms code-3 multiframe.
        if (!this._frameQueue || this._frameQueue.length < this._fpp) return false
        const group = []
        while (group.length < this._fpp) group.push(this._frameQueue.shift())
        if (this._currentTrack && !this._paused) this._trackFramesDequeued += group.length
        let payload = this._fpp === 1 ? group[0] : buildOpusMultiframe(group)
        if (!payload) {
            // builder null = all-DTX/silence group (tiny frames), or a group
            // the builder rejected. Tiny frames are forwarded raw so the
            // escape maps them to the MLow SID (0x90) and the stream keeps
            // flowing; anything else is dropped (peer PLC covers the 60 ms).
            const tiny = group.find((f) => f && f.length > 0 && f.length <= 2)
            if (!tiny) {
                this._builderRejects = (this._builderRejects || 0) + 1
                if (this._builderRejects === 1 || this._builderRejects % 100 === 0) {
                    this.logger.warn?.(
                        { rejects: this._builderRejects, shapes: group.map((f) => f && f.length) },
                        "[call-media] multiframe builder rejected group — dropping tick"
                    )
                }
                return true
            }
            payload = tiny
        }
        if (!this._currentTrack && payload) {
            try { this._silencePayload = Buffer.from(payload) } catch { /* ignore */ }
        }
        // belt & braces: never put an Opus-escape-shaped payload (>2 B, top
        // bits 11) on the wire to an MLow peer from the NATIVE path — the
        // native encoder emits 0x50-family frames only. Native frames pass.
        // [MOD] The guard must NOT apply in CELT-escape mode: legit MB/FB
        // standard-Opus TOCs (configs 24-31, e.g. grouped FB = 0xFB) have
        // top bits 11 BEFORE protectAudio escapes them; dropping those
        // silenced every packet of a 48kHz music-mode stream. The same
        // applies to per-track music presets (music-hd/max).
        if (this._peerMlow && process.env.CALL_NATIVE_MLOW !== "0" && !this._wantsCeltEscape() && payload.length > 2 && (payload[0] & 0xC0) === 0xC0) {
            this._builderRejects = (this._builderRejects || 0) + 1
            return true
        }
        // [MOD] Relay-path MTU guard: WhatsApp relays drop (and the DTLS
        // transport dies on) UDP datagrams over ~1200B. One 1246B payload
        // packet closed the media session 0.2s after accept live (128k
        // stereo preset peaks reach ~1423B). Drop oversize packets instead:
        // peer PLC covers a single 60ms slot; losing the call does not.
        if (payload.length > 1150) {
            this._oversizeDrops = (this._oversizeDrops || 0) + 1
            if (this._oversizeDrops === 1 || this._oversizeDrops % 100 === 0) {
                this.logger.warn?.(
                    { drops: this._oversizeDrops, bytes: payload.length },
                    "[call-media] dropping oversize audio packet (relay MTU guard)")
            }
            return true
        }
        try {
            const packet = this.protectAudio(payload)
            // [diag] send-pacing: inter-send gap vs the 60 ms cadence — lets
            // the telemetry distinguish OUR pacing jitter from network jitter.
            const now = Date.now()
            if (this._lastSendAt && !this._catchupBurst) {
                const dev = Math.abs(now - this._lastSendAt - AUDIO_FRAME_MS)
                this._gapSum = (this._gapSum || 0) + dev
                this._gapN = (this._gapN || 0) + 1
                if (dev > (this._gapMax || 0)) this._gapMax = dev
            }
            this._lastSendAt = now
            this._dcSend(packet)
            this.txCount++
            if (this.txCount === 1) {
                this.logger.info?.({ bytes: packet.length }, "[call-media] first RTP sent to relay")
            }
        } catch (e) {
            this.logger.debug?.({ err: e?.message }, "[call-media] protect/send failed")
        }
        return true
    }

    /** Optional JSONL wire capture — disabled unless CALL_CAPTURE_DIR is set. */
    _capture(name, obj) {
        if (!CAPTURE_DIR) return
        try {
            fs.mkdirSync(CAPTURE_DIR, { recursive: true })
            fs.appendFileSync(path.join(CAPTURE_DIR, name), JSON.stringify(obj) + "\n")
        } catch { /* best effort */ }
    }

    // ------------------------------------------------------------------
    // Video source management (ffmpeg → Annex-B H.264 → PT-97 FU-A RTP)
    // ------------------------------------------------------------------

    _protectVideoPayload(payload, header) {
        const roc = this.sendVideoRoc.advance(header.sequenceNumber)
        let packet = Buffer.concat([
            encodeRtpHeader(header),
            cryptPayload(this.sendKeys, header.ssrc, header.sequenceNumber, roc, payload),
        ])
        const tag = computeWarpMITag(this.sendKeys.authKey, packet, roc, WARP_MI_TAG_LEN)
        this.stats.packetsSent++
        this.stats.octetsSent += payload.length
        this.videoStats.packetsSent++
        this.videoStats.octetsSent += payload.length
        this.videoStats.rtpTimestamp = header.timestamp
        return Buffer.concat([packet, tag])
    }

    /** Packetize and send one Annex-B H.264 access unit over the video SSRC. */
    sendVideoFrame(au, durationMs = null) {
        if (this.closed || !this.connected) return 0
        const compact = compactAnnexB(au)
        if (!compact.length) return 0
        const idr = auHasIdr(compact)
        const q = this._videoQuality || DEFAULT_VIDEO_QUALITY
        const step = durationMs && durationMs > 0 ? Math.round(durationMs * RTP_VIDEO_CLOCK / 1000) : Math.round(RTP_VIDEO_CLOCK / q.fps)
        this.videoStream.setTimestampStride(step)
        const info = idr ? VIDEO_FRAME_INFO_IDR : VIDEO_FRAME_INFO_DELTA
        const payloads = packageH264Nalu(compact, q.mtu || VIDEO_MTU_PAYLOAD)
        let sent = 0
        for (let i = 0; i < payloads.length; i++) {
            const header = this.videoStream.nextPacket(i === payloads.length - 1, info)
            const packet = this._protectVideoPayload(payloads[i], header)
            this._dcSend(packet)
            sent++
        }
        this._capture("video-out.jsonl", {
            at: Date.now(), bytes: compact.length, idr, packets: sent,
            ssrc: this.videoSsrc, ts: (this.videoStream.timestamp - step) >>> 0,
        })
        return sent
    }

    _startFfmpegVideo(input, quality = {}, opts = {}) {
        this._stopFfmpegVideo()
        const preset = VIDEO_PRESETS[quality.preset] || {}
        const q = { ...DEFAULT_VIDEO_QUALITY, ...preset, ...quality }
        this._videoQuality = q
        this._videoInput = input
        this._videoQueue = []
        this._videoSplitter = new H264AnnexBFrameSplitter()
        const videoGen = (this._videoGen = (this._videoGen || 0) + 1)
        const splitter = this._videoSplitter

        const FF = (() => { try { return require("ffmpeg-static") || "ffmpeg" } catch { return "ffmpeg" } })()
        // "-re": read the input at native frame rate. Without it ffmpeg
        // races ahead, the 120-AU queue cap silently drops frames mid-GOP
        // (broken P-frame references) and the track ends seconds in.
        const args = ["-hide_banner", "-loglevel", "error", "-re", ...(input !== "-" && opts.seekSec > 0 ? ["-ss", String(opts.seekSec)] : []), "-i", input,
            "-an", "-c:v", q.codec, "-profile:v", q.profile, "-pix_fmt", "yuv420p",
            "-vf", `scale=${q.width}:${q.height}`, "-r", String(q.fps),
            "-b:v", String(q.bitrate), "-g", String(q.gop || 250), "-f", "h264", "pipe:1"]
        const ff = spawn(FF, args, { stdio: ["ignore", "pipe", "pipe"] })
        this._videoFf = ff
        ff.stderr.on("data", (d) => this.logger.debug?.(`[ffmpeg:v] ${d}`))
        ff.on("error", (e) => this.logger.warn?.("[call-media] ffmpeg video: " + e.message))
        ff.stdout.on("data", (chunk) => {
            if (videoGen !== this._videoGen) return // stale producer tail: discard
            for (const au of splitter.push(chunk)) {
                if (this._videoQueue.length < 120) this._videoQueue.push(au)
            }
        })
        ff.on("close", (code, signal) => {
            if (this._videoFf !== ff) return
            this._videoFf = null
            const tail = this._videoSplitter?.end()
            if (tail?.length && this._videoQueue.length < 120) this._videoQueue.push(tail)
            this.emit("trackEnd", { kind: "video", skipped: signal === "SIGKILL" })
        })

        // pace one access unit per frame interval (500/30 ≈ 33ms)
        const intervalMs = Math.max(10, Math.round(1000 / q.fps))
        this._videoTimer = setInterval(() => {
            if (this.closed || !this.connected) return
            const au = this._videoQueue.shift()
            if (au) {
                try { this.sendVideoFrame(au, intervalMs) }
                catch (e) { this.logger.debug?.({ err: e?.message }, "[call-media] video send failed") }
            }
        }, intervalMs)
    }

    _stopFfmpegVideo() {
        this._videoGen = (this._videoGen || 0) + 1
        if (this._videoTimer) { clearInterval(this._videoTimer); this._videoTimer = null }
        if (this._videoFf) {
            const ff = this._videoFf
            this._videoFf = null
            try { ff.stdout?.destroy() } catch { /* ignore */ }
            try { ff.kill("SIGKILL") } catch { /* ignore */ }
        }
        this._videoQueue = []
        this._videoSplitter = null
    }

    /** Stream a video file/URL/device (anything ffmpeg accepts) as PT-97 H.264. */
    streamVideo(input, quality = {}) {
        if (!this.connected) throw new Error("not connected; call connect() first")
        this._startFfmpegVideo(input, quality)
        this.logger.info?.({ input, preset: quality.preset || "360p" }, "[call-media] streaming video")
        return this
    }

    /** Stop the video track without leaving the call. */
    stopVideo() {
        const had = !!this._videoInput
        this._stopFfmpegVideo()
        this._videoInput = null
        if (had) this.emit("trackEnd", { kind: "video", skipped: true })
        return this
    }

    /** Stream audio and video from one input simultaneously. */
    streamMedia(input, quality = {}) {
        this.streamAudio(input, quality.audio || {})
        this.streamVideo(input, quality.video || {})
        return this
    }

    close() {
        if (this.closed) return
        this.closed = true
        this.connected = false
        if (this._sendTimer) { clearInterval(this._sendTimer); this._sendTimer = null }
        if (this._keepaliveTimer) { clearInterval(this._keepaliveTimer); this._keepaliveTimer = null }
        if (this._rtcpTimer) { clearInterval(this._rtcpTimer); this._rtcpTimer = null }
        if (this._summaryTimer) { clearInterval(this._summaryTimer); this._summaryTimer = null }
        this._stopFfmpegVideo()
        this._stopFfmpeg({ killMlow: true })
        try { this.dc?.close() } catch { /* ignore */ }
        try { this.pc?.close() } catch { /* ignore */ }
        try { this.pc?._nativeCleanup?.() } catch { /* ignore */ }
        this.emit("closed")
    }
}

// ---------------------------------------------------------------------------
// Legacy helpers kept for compatibility with the old public API
// ---------------------------------------------------------------------------

/** Decode a packed 6/18-byte WhatsApp endpoint. */
function decodeEndpoint(buf) {
    if (!buf) return null
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
    if (b.length === 6) {
        return { ip: `${b[0]}.${b[1]}.${b[2]}.${b[3]}`, port: b.readUInt16BE(4), family: 4 }
    }
    if (b.length === 18) {
        const parts = []
        for (let i = 0; i < 16; i += 2) parts.push(b.readUInt16BE(i).toString(16))
        return { ip: parts.join(":"), port: b.readUInt16BE(16), family: 6 }
    }
    return null
}

/** Legacy: extract te2/rte endpoints from an offer node (see parseRelayBlock for the real path). */
function extractCandidates(offerNode) {
    const cands = []
    const seen = new Set()
    const add = (c) => {
        if (!c || !c.ip || !c.port) return
        const key = `${c.ip}:${c.port}`
        if (seen.has(key)) return
        seen.add(key)
        cands.push(c)
    }
    const visit = (n) => {
        if (!n || typeof n !== "object") return
        const a = n.attrs || {}
        if ((n.tag === "te2" || n.tag === "te" || n.tag === "rte") &&
            (Buffer.isBuffer(n.content) || n.content instanceof Uint8Array)) {
            const ep = decodeEndpoint(n.content)
            if (ep) add({ ...ep, type: n.tag === "rte" ? "srflx" : "relay", relayId: a.relay_id, priority: +(a.priority || a.pref || 0) })
        }
        const ip = a.ip || a.host || a.address || a.addr
        const port = a.port || a.p
        if (ip && port) add({ ip, port: +port, family: String(ip).includes(":") ? 6 : 4, type: a.type || n.tag || "host" })
        if (Array.isArray(n.content)) for (const c of n.content) visit(c)
    }
    visit(offerNode)
    // prefer direct / srflx endpoints over relays, and IPv4 over IPv6
    const rank = (c) => (c.type === 'relay' ? 2 : 0) + (c.family === 6 ? 4 : 0)
    cands.sort((a, b) => rank(a) - rank(b))
    return cands
}

/** Legacy: first <token> blob in a node. */
function extractRelayToken(offerNode) {
    let token
    const visit = (n) => {
        if (!n || typeof n !== "object" || token) return
        if (n.tag === "token" && (Buffer.isBuffer(n.content) || n.content instanceof Uint8Array)) {
            token = Buffer.from(n.content)
            return
        }
        if (Array.isArray(n.content)) for (const c of n.content) visit(c)
    }
    visit(offerNode)
    return token
}

/**
 * Back-compat KDF (kept: exported and used by old tests). HKDF-SHA256 with
 * an optional salt, matching the WA WASM cryptoHkdfExtractWithSaltAndExpand.
 */
function callKdf(callKey, label, len = 32, salt = null) {
    return hkdfSha256(salt && salt.length ? salt : Buffer.alloc(32), callKey, label, len)
}

const CALL_KDF_LABELS = {
    SRTP_KEY: "hbh srtp key",
    SRTP_SALT: "hbh srtp salt",
    SRTCP_UPLINK_KEY: "uplink hbh srtcp key",
    SRTCP_UPLINK_SALT: "uplink hbh srtcp salt",
    SRTCP_DOWNLINK_KEY: "downlink hbh srtcp key",
    SRTCP_DOWNLINK_SALT: "downlink hbh srtcp salt",
    WARP_AUTH_KEY: "warp auth key",
    WARP_AUTH_SALT: "warp auth salt",
    E2E_SFRAME_KEY: "e2e sframe key",
}

module.exports = {
    // constants
    CAPABILITY_OFFER,
    CAPABILITY_PREACCEPT,
    RELAY_DTLS_FINGERPRINT,
    RTP_PT_OPUS,
    AUDIO_SAMPLE_RATE,
    AUDIO_FRAME_SAMPLES,
    AUDIO_FRAME_MS,
    RELAY_STREAM_SLOT_WORDS,
    // crypto
    hkdfSha256,
    aesCmKdf,
    deriveE2eKeys,
    selfKeyId,
    deriveE2eSrtcpKeys,
    deriveE2eMaster,
    buildE2eRtpIV,
    cryptPayload,
    computeWarpMITag,
    callKdf,
    CALL_KDF_LABELS,
    // participant / ssrc
    formatParticipantId,
    parseM3UPlaylist,
    participantIdVariants,
    deriveParticipantSsrc,
    mlowEscapeOpus,
    buildOpusMultiframe,
    deriveRelayStreamSsrcs,
    prepareRelayStreamSsrcs,
    // stun
    encodeStunRequest,
    stunAttr,
    stunMessageType,
    stunTransactionID,
    encodeXorRelayEndpoint,
    buildWasmAllocateRequest,
    buildWhatsappPing,
    buildBindingSuccess,
    crc32,
    // rtp
    isOpusDtxPayload,
    isOpusPrimingPayload,
    rtpHeaderByteLength,
    parseRtpHeader,
    encodeRtpHeader,
    RtpStream,
    VideoRtpStream,
    encodeVideoRtpExtension,
    splitAnnexB,
    auHasIdr,
    compactAnnexB,
    packageH264Nalu,
    H264AnnexBFrameSplitter,
    SendRocTracker,
    RecvRocTracker,
    // rtcp
    buildSenderReport,
    buildSourceDescription,
    buildWhatsappRtcpCname,
    protectSrtcp,
    unprotectSrtcp,
    parseRtcpReportBlocks,
    // relay
    classifyRelayPacket,
    unwrapGroupForwardingPacket,
    createWasmStreamDescriptors,
    // demuxer
    OggOpusDemuxer,
    decodeEndpoint,
    // legacy
    extractCandidates,
    extractRelayToken,
    DEFAULT_AUDIO_QUALITY,
    AUDIO_QUALITY_PRESETS,
    resolveAudioQuality,
    DEFAULT_VIDEO_QUALITY,
    VIDEO_PRESETS,
    FRAMES_PER_PACKET,
    ENCODER_FRAME_MS,
    // session
    WACallMediaSession,
}
