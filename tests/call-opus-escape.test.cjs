/**
 * Verifies the CELT-escape packet shaping used for music-over-MLow peers:
 * buildOpusMultiframe (3x20ms -> one 60ms code-3 packet, RFC 6716 length
 * encoding incl. the 2-byte form, tiny-frame duration preservation) and
 * mlowEscapeOpus (TOC rewrite + exact depacketize reversal).
 * Run: node tests/call-opus-escape.test.cjs
 */
'use strict'
const assert = require('assert')
const { buildOpusMultiframe, mlowEscapeOpus, AUDIO_QUALITY_PRESETS, resolveAudioQuality } = require('../lib/Utils/call-media')

// CELT WB 20ms mono single frame: config 21 -> TOC 0xA8 (code 0)
const celFrame = (dataLen, fill = 0x61) => Buffer.concat([Buffer.from([0xA8]), Buffer.alloc(dataLen, fill)])

// Independent RFC 6716 code-3 VBR parser (lengths incl. 2-byte form).
function parseMultiframe(pkt) {
    const toc = pkt[0]
    assert.strictEqual(toc & 0x03, 3, 'code 3')
    const countByte = pkt[1]
    const count = countByte & 0x3f
    let off = 2
    const lens = []
    for (let i = 0; i < count - 1; i++) {
        const b = pkt[off++]
        lens.push(b <= 251 ? b : b + 4 * pkt[off++])
    }
    lens.push(pkt.length - off - lens.reduce((a, b) => a + b, 0))
    return { toc, count, lens }
}

// Receiver-side depacketize (rust depacketize_opus_from_mlow reversal).
function depacketize(pkt) {
    const b0 = pkt[0]
    assert.strictEqual(b0 & 0xc0, 0xc0)
    const mode = (b0 >> 2) & 0x0f
    const stereo = (b0 >> 1) & 1
    const multi = b0 & 1
    const cfg = 16 + mode
    if (!multi) return Buffer.concat([Buffer.from([(cfg << 3) | (stereo << 2)]), pkt.subarray(1)])
    // packing 1/2 inserted a marker byte (0x02 / 0x82) after the escape TOC;
    // packing 3 (our grouped packets) keeps the count byte directly.
    if (pkt[1] === 0x02) return Buffer.concat([Buffer.from([(cfg << 3) | (stereo << 2) | 1]), pkt.subarray(2)])
    if (pkt[1] === 0x82) return Buffer.concat([Buffer.from([(cfg << 3) | (stereo << 2) | 2]), pkt.subarray(2)])
    return Buffer.concat([Buffer.from([(cfg << 3) | (stereo << 2) | 3]), pkt.subarray(1)])
}

function run() {
    // 1. plain group of 3 -> one 60ms packet, exact byte round-trip
    const f1 = celFrame(59, 0x61), f2 = celFrame(49, 0x62), f3 = celFrame(69, 0x63)
    const grouped = buildOpusMultiframe([f1, f2, f3])
    assert.ok(grouped, 'grouped packet built')
    assert.strictEqual(grouped[0], 0xab, 'TOC = config21 code3 mono')
    const parsed = parseMultiframe(grouped)
    assert.strictEqual(parsed.count, 3)
    assert.deepStrictEqual(parsed.lens, [59, 49, 69])
    const esc = mlowEscapeOpus(grouped)
    assert.ok(esc && esc[0] === 0xd5, 'escape TOC mode5+multi = 0xD5, got ' + (esc && esc[0].toString(16)))
    assert.deepStrictEqual(depacketize(esc), grouped, 'escape reversal is byte-exact')

    // 2. tiny (1B TOC-only) frame in the middle is KEPT: packet stays 60ms/3 frames
    const tiny = Buffer.from([0xA8])
    const g2 = buildOpusMultiframe([f1, tiny, f3])
    assert.ok(g2, 'group with tiny frame built')
    const p2 = parseMultiframe(g2)
    assert.strictEqual(p2.count, 3, 'frame count preserved (no 40ms shrink)')
    assert.deepStrictEqual(p2.lens, [59, 0, 69])

    // 3. 2-byte length encoding for a >251B frame (higher bitrate headroom)
    const big = celFrame(400, 0x64)
    const g3 = buildOpusMultiframe([big, f2, f3])
    assert.ok(g3, 'group with 400B frame built')
    const p3 = parseMultiframe(g3)
    assert.strictEqual(p3.lens[0], 400, 'two-byte length decodes to 400')
    const esc3 = mlowEscapeOpus(g3)
    assert.deepStrictEqual(depacketize(esc3), g3, 'big-frame escape reversal exact')

    // 4. contract violations -> null
    assert.strictEqual(buildOpusMultiframe([tiny, Buffer.from([0xA8]), tiny]), null, 'all-tiny group -> null (SID fallback)')
    const silk = Buffer.from([0x58, 1, 2, 3, 4, 5])
    assert.strictEqual(buildOpusMultiframe([silk, silk, f3]), null, 'config mismatch -> null')
    const code3in = Buffer.from([0xab, 0x83, 1, 2, 3])
    assert.strictEqual(buildOpusMultiframe([code3in, f2, f3]), null, 'code-3 input -> null')

    // 5. escape edge cases
    assert.strictEqual(mlowEscapeOpus(Buffer.from([0x58, 1, 2, 3])), null, 'SILK config cannot escape')
    assert.deepStrictEqual(mlowEscapeOpus(Buffer.from([0xA8])), Buffer.from([0x90]), 'tiny -> SID token 0x90')

    // 6. stereo FB group (music-max shape): TOC 0xFF, escape round-trip exact
    const celStereo = (dataLen, fill) => Buffer.concat([Buffer.from([0xfc]), Buffer.alloc(dataLen, fill)])
    const gs = buildOpusMultiframe([celStereo(100, 0x71), celStereo(120, 0x72), celStereo(90, 0x73)])
    assert.ok(gs, 'stereo group built')
    assert.strictEqual(gs[0], 0xff, 'grouped stereo FB TOC = 0xFF')
    assert.deepStrictEqual(parseMultiframe(gs).lens, [100, 120, 90])
    const escs = mlowEscapeOpus(gs)
    assert.strictEqual(escs[0], 0xff, 'escape TOC mode15+stereo+multi = 0xFF')
    assert.deepStrictEqual(depacketize(escs), gs, 'stereo escape reversal exact')

    // 7. quality presets + resolver precedence (explicit env objects only)
    assert.strictEqual(AUDIO_QUALITY_PRESETS['music-hd'].sampleRate, 48000)
    assert.strictEqual(AUDIO_QUALITY_PRESETS['music-max'].channels, 2)
    let r = resolveAudioQuality(null, {})
    assert.strictEqual(r.escape, false); assert.strictEqual(r.q.bitrate, '16k'); assert.strictEqual(r.q.application, 'voip'); assert.strictEqual(r.preset, null)
    r = resolveAudioQuality({ preset: 'music-hd' }, {})
    assert.strictEqual(r.escape, true); assert.strictEqual(r.q.bitrate, '64k'); assert.strictEqual(r.q.sampleRate, 48000)
    assert.strictEqual(r.q.frameDuration, 20); assert.strictEqual(r.q.application, 'lowdelay'); assert.strictEqual(r.preset, 'music-hd')
    r = resolveAudioQuality({ preset: 'music-hd', bitrate: '48k' }, {})
    assert.strictEqual(r.q.bitrate, '48k', 'explicit field beats preset')
    r = resolveAudioQuality({}, { CALL_OPUS_ESCAPE: '1' })
    assert.strictEqual(r.escape, true); assert.strictEqual(r.q.bitrate, '24k'); assert.strictEqual(r.q.sampleRate, 16000)
    r = resolveAudioQuality({ preset: 'music' }, { CALL_OPUS_BITRATE: '32k' })
    assert.strictEqual(r.q.bitrate, '32k', 'env bitrate beats preset')
    r = resolveAudioQuality({}, { CALL_AUDIO_PRESET: 'music-hd' })
    assert.strictEqual(r.escape, true); assert.strictEqual(r.q.bitrate, '64k', 'env preset selects without code')
    r = resolveAudioQuality({ preset: 'music-hd', escape: false }, {})
    assert.strictEqual(r.escape, false, 'explicit escape:false wins over preset')
    r = resolveAudioQuality({ preset: 'nope' }, {})
    assert.strictEqual(r.escape, false); assert.strictEqual(r.q.bitrate, '16k', 'unknown preset ignored')
    r = resolveAudioQuality({ preset: 'music-max' }, { CALL_OPUS_SAMPLE_RATE: '32000' })
    assert.strictEqual(r.q.sampleRate, 32000); assert.strictEqual(r.q.channels, 2)

    // 8. extended preset ladder (9 tiers)
    const ladder = Object.keys(AUDIO_QUALITY_PRESETS)
    assert.strictEqual(ladder.length, 9, 'nine presets: ' + ladder.join(','))
    r = resolveAudioQuality({ preset: 'speech-hd' }, {})
    assert.strictEqual(r.escape, false); assert.strictEqual(r.q.bitrate, '32k'); assert.strictEqual(r.q.application, 'voip')
    r = resolveAudioQuality({ preset: 'music-plus' }, {})
    assert.strictEqual(r.escape, true); assert.strictEqual(r.q.bitrate, '32k'); assert.strictEqual(r.q.sampleRate, 16000)
    r = resolveAudioQuality({ preset: 'music-stereo' }, {})
    assert.strictEqual(r.escape, true); assert.strictEqual(r.q.sampleRate, 48000); assert.strictEqual(r.q.bitrate, '64k'); assert.strictEqual(r.q.channels, 2)
    r = resolveAudioQuality({ preset: 'music-hd-96' }, {})
    assert.strictEqual(r.q.bitrate, '96k'); assert.strictEqual(r.q.channels, 1); assert.strictEqual(r.q.sampleRate, 48000)
    r = resolveAudioQuality({ preset: 'music-max-128' }, {})
    assert.strictEqual(r.q.bitrate, '128k'); assert.strictEqual(r.q.channels, 2); assert.strictEqual(r.escape, true)

    console.log('opus-escape shaping + quality presets: 8/8 passed')
}

run()
