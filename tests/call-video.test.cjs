/**
 * Node-native regression tests for the WhatsApp PT-97 video send path and
 * connectCall/joinGroupCall media source wiring.
 *
 * Run: node tests/call-video.test.cjs
 * (jest is not used here: babel-jest transforming WAProto exceeds the sandbox
 * memory limit; these tests exercise the real module directly.)
 */
'use strict'
const assert = require('assert')
const { EventEmitter } = require('events')
const crypto = require('crypto')

const M = require('../lib/Utils/call-media')
const {
    encodeVideoRtpExtension,
    encodeRtpHeader,
    parseRtpHeader,
    rtpHeaderByteLength,
    VideoRtpStream,
    splitAnnexB,
    auHasIdr,
    compactAnnexB,
    packageH264Nalu,
    H264AnnexBFrameSplitter,
    WACallMediaSession,
    VIDEO_PRESETS,
    DEFAULT_VIDEO_QUALITY,
    deriveE2eKeys,
    unprotectRtp: _unused,
} = M

// trivial test runner
let passed = 0
function test(name, fn) {
    try {
        fn()
        passed++
    } catch (e) {
        console.error('FAIL:', name, '\n', e.stack)
        process.exitCode = 1
    }
}

const SPS = Buffer.from([0x67, 0x42, 0xc0, 0x1e, 0xd9, 0x00, 0xa0])
const PPS = Buffer.from([0x68, 0xce, 0x38, 0x80])
const IDR = Buffer.from([0x65, ...crypto.randomBytes(1200)])
const P = Buffer.from([0x41, ...crypto.randomBytes(40)])
const au = (...nalus) => Buffer.concat(nalus.map(n => Buffer.concat([Buffer.from([0, 0, 0, 1]), n])))

test('video 0xdebe extension byte layout (12B and 16B)', () => {
    const ext = encodeVideoRtpExtension({ mediaFrameInfo: 0x08, transportSequence: 0x0003 })
    assert.strictEqual(ext.length, 12)
    assert.deepStrictEqual([...ext.subarray(0, 2)], [0x30, 0x08])
    assert.deepStrictEqual([...ext.subarray(2, 5)], [0x51, 0x00, 0x00])
    assert.deepStrictEqual([...ext.subarray(5, 8)], [0x61, 0x00, 0x00])
    assert.deepStrictEqual([...ext.subarray(8, 11)], [0x91, 0x00, 0x03])
    assert.strictEqual(ext[11], 0)

    const ext2 = encodeVideoRtpExtension({ mediaFrameInfo: 0x20, frameNumber: 0x0102, transportSequence: 7 })
    assert.strictEqual(ext2.length, 16)
    assert.deepStrictEqual([...ext2.subarray(0, 4)], [0x32, 0x20, 0x01, 0x02])
    assert.deepStrictEqual([...ext2.subarray(11, 13)], [0x00, 0x07])
})

test('video RTP header is 28/32 bytes with PT 97 and 0xdebe profile', () => {
    const ext = encodeVideoRtpExtension({ mediaFrameInfo: 0x08 })
    const h = encodeRtpHeader({
        marker: true, payloadType: 97, sequenceNumber: 1,
        timestamp: 9000, ssrc: 0x11223344, videoExtension: ext,
    })
    assert.strictEqual(h.length, 28)
    assert.strictEqual(rtpHeaderByteLength(h), 28)
    assert.strictEqual(h[0], 0x90) // V=2, X=1
    assert.strictEqual(h.readUInt16BE(12), 0xdebe)
    assert.strictEqual(h.readUInt16BE(14), 3)
    const parsed = parseRtpHeader(h)
    assert.strictEqual(parsed.marker, true)
    assert.strictEqual(parsed.payloadType, 97)
    assert.strictEqual(parsed.timestamp, 9000)
    assert.strictEqual(parsed.ssrc, 0x11223344)
})

test('audio RTP headers unchanged (16B speech, 20B DTX)', () => {
    const speech = encodeRtpHeader({ payloadType: 120, sequenceNumber: 1, timestamp: 0, ssrc: 1 })
    assert.strictEqual(speech.length, 16)
    assert.strictEqual(speech[0], 0x80)
    const dtx = encodeRtpHeader({ payloadType: 120, sequenceNumber: 2, timestamp: 960, ssrc: 1, extensionWord: 0x30010000 })
    assert.strictEqual(dtx.length, 20)
    assert.strictEqual(dtx[0], 0x90)
    assert.strictEqual(dtx.readUInt16BE(14), 1)
})

test('VideoRtpStream: shared AU timestamp, marker on last, stride 3000', () => {
    const s = new VideoRtpStream(0x55667788, 3000)
    const a = s.nextPacket(false, 0x08)
    const b = s.nextPacket(false, 0x08)
    const c = s.nextPacket(true, 0x08)
    assert.strictEqual(a.sequenceNumber, 1)
    assert.strictEqual(b.sequenceNumber, 2)
    assert.strictEqual(c.sequenceNumber, 3)
    assert.strictEqual(a.timestamp, 0)
    assert.strictEqual(c.timestamp, 0)
    assert.strictEqual(c.marker, true)
    assert.strictEqual(a.videoExtension[1], 0x08)
    assert.strictEqual(a.videoExtension.readUInt16BE(2), 1) // frameNumber on first packet
    assert.strictEqual(b.videoExtension[0], 0x30) // no frameNumber on continuations
    assert.strictEqual(s.timestamp, 3000)
    const d = s.nextPacket(true, 0x20)
    assert.strictEqual(d.timestamp, 3000)
    assert.strictEqual(d.videoExtension.readUInt16BE(2), 2)
})

test('splitAnnexB handles 3/4-byte start codes and trailing zeros', () => {
    const data = Buffer.concat([
        Buffer.from([0, 0, 1]), SPS, Buffer.from([0, 0, 0, 1]), PPS,
        Buffer.from([0, 0, 0, 1]), IDR, Buffer.from([0, 0]),
    ])
    const nalus = splitAnnexB(data)
    assert.strictEqual(nalus.length, 3)
    assert.deepStrictEqual(nalus[0], SPS)
    assert.deepStrictEqual(nalus[1], PPS)
    assert.deepStrictEqual(nalus[2], IDR)
})

test('auHasIdr / compactAnnexB', () => {
    const unit = au(SPS, PPS, Buffer.from([0x09, 0x10]), IDR)
    assert.strictEqual(auHasIdr(unit), true)
    assert.strictEqual(auHasIdr(au(SPS, PPS, P)), false)
    const compact = compactAnnexB(unit)
    // reference packing: first NAL bare, SC separators only between NALs
    assert.deepStrictEqual(compact, Buffer.concat([SPS, Buffer.from([0, 0, 0, 1]), PPS, Buffer.from([0, 0, 0, 1]), IDR]))
    // FU-A reassembly of the packed AU recovers the SPS-headed blob
    const frags = packageH264Nalu(compact, 800)
    const reassembled = Buffer.concat([Buffer.from([(compact[0] & 0xe0) | (frags[0][1] & 0x1f)]), ...frags.map(f => f.subarray(2))])
    assert.deepStrictEqual(reassembled, compact)
})

test('packageH264Nalu: single NAL and FU-A S/E fragments <= MTU', () => {
    assert.deepStrictEqual(packageH264Nalu(PPS, 800), [PPS])
    const frags = packageH264Nalu(IDR, 800)
    assert.ok(frags.length > 1)
    for (const f of frags) assert.ok(f.length <= 800)
    assert.strictEqual(frags[0][0] & 0x1f, 28) // FU-A
    assert.strictEqual(frags[0][1] & 0x80, 0x80) // S
    assert.strictEqual(frags[0][1] & 0x40, 0)
    assert.strictEqual(frags[frags.length - 1][1] & 0x40, 0x40) // E
    assert.strictEqual(frags[frags.length - 1][1] & 0x80, 0)
    const reassembled = Buffer.concat([Buffer.from([(IDR[0] & 0xe0) | (frags[0][1] & 0x1f)]),
        ...frags.map(f => f.subarray(2))])
    assert.deepStrictEqual(reassembled, IDR)
})

test('H264AnnexBFrameSplitter reassembles AUs across arbitrary chunks', () => {
    const frame1 = au(SPS, PPS, IDR)
    const frame2 = au(P)
    const stream = Buffer.concat([frame1, frame2])
    for (const chunkSize of [1, 3, 7, 64, 9999]) {
        const splitter = new H264AnnexBFrameSplitter()
        const frames = []
        for (let i = 0; i < stream.length; i += chunkSize) {
            frames.push(...splitter.push(stream.subarray(i, i + chunkSize)))
        }
        const tail = splitter.end()
        if (tail.length) frames.push(tail)
        assert.strictEqual(frames.length, 2, `chunkSize=${chunkSize}`)
        assert.deepStrictEqual(splitAnnexB(frames[0]), [SPS, PPS, IDR])
        assert.deepStrictEqual(splitAnnexB(frames[1]), [P])
    }
})

test('WACallMediaSession.sendVideoFrame produces authenticatable E2E-SRTP PT-97 packets', () => {
    const callKey = crypto.randomBytes(32)
    const selfLid = '111111111111111:0@lid'
    const peerLid = '222222222222222:0@lid'
    const ses = new WACallMediaSession({
        callId: 'AABBCCDDEEFF00112233445566778899',
        callKey, selfLid, peerLid,
        relay: { key: crypto.randomBytes(32), endpoints: [{ ip: '157.240.9.51', port: 3480, tokenId: 0 }], tokens: [crypto.randomBytes(64)] },
        inbound: false, group: false,
        logger: { info() {}, warn() {}, debug() {}, error() {} },
    })
    const sent = []
    ses._dcSend = (buf) => sent.push(Buffer.from(buf))
    ses.connected = true
    const count = ses.sendVideoFrame(au(SPS, PPS, IDR), 33.33)
    assert.ok(count > 1)
    assert.strictEqual(sent.length, count)
    // receiver side derives the same E2E keys for the sender's participant id
    ses._recvCandidates = [selfLid]
    ses._recvKeysCache = {}
    ses._recvRocs = {}
    const frames = []
    for (const pkt of sent) {
        const res = ses.unprotectRtp(pkt)
        assert.ok(res && res.verified, 'WARP MI tag must verify')
        assert.strictEqual(res.header.payloadType, 97)
        assert.strictEqual(res.header.ssrc, ses.videoSsrc)
        assert.strictEqual(rtpHeaderByteLength(pkt), res.header.headerLength)
        frames.push(res.payload)
    }
    // reassemble FU-A back to the packed access unit (reference packing:
    // first NAL bare — its header byte is the FU-A original type)
    const firstHeader = Buffer.from([(SPS[0] & 0xe0) | (frames[0][1] & 0x1f)])
    const packed = Buffer.concat([firstHeader, ...frames.map(f => f.subarray(2))])
    assert.deepStrictEqual(packed, compactAnnexB(au(SPS, PPS, IDR)))
    assert.deepStrictEqual(splitAnnexB(Buffer.concat([Buffer.from([0, 0, 0, 1]), packed])), [SPS, PPS, IDR])
    assert.strictEqual(sent[sent.length - 1][1] & 0x80, 0x80) // marker on last packet
    ses.close()
})

test('audio file-end silence restart preserves queued frames (no glitch truncate)', () => {
    const callKey = crypto.randomBytes(32)
    const ses = new WACallMediaSession({
        callId: 'AABBCCDDEEFF00112233445566778899',
        callKey,
        selfLid: '111111111111111:0@lid',
        peerLid: '222222222222222:0@lid',
        relay: { key: crypto.randomBytes(32), endpoints: [{ ip: '157.240.9.51', port: 3480, tokenId: 0 }], tokens: [crypto.randomBytes(64)] },
        inbound: false, group: false,
        logger: { info() {}, warn() {}, debug() {}, error() {} },
    })
    const queued = [Buffer.from([0x50, 1, 2, 3]), Buffer.from([0x50, 4, 5, 6])]
    ses._frameQueue = queued
    const origStop = ses._stopFfmpeg.bind(ses)
    ses._stopFfmpeg = () => {}
    try {
        ses._startFfmpeg(null, { preserveQueue: true })
    } finally {
        ses._stopFfmpeg = origStop
    }
    assert.strictEqual(ses._frameQueue, queued, 'file-end silence restart must keep queued song frames')
    assert.strictEqual(ses._frameQueue[0][0], 0x50)
    ses.close()
})

test('presets exist and video default matches 360p', () => {
    assert.strictEqual(DEFAULT_VIDEO_QUALITY.width, VIDEO_PRESETS['360p'].width)
    for (const k of ['144p', '240p', '360p', '480p', '720p', '1080p']) {
        assert.ok(VIDEO_PRESETS[k].width > 0 && VIDEO_PRESETS[k].fps > 0)
    }
})

console.log(`video tests: ${passed}/11 passed`)
