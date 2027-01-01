/**
 * Regression tests for WhatsApp call answering + media streaming.
 *
 * These cover the bugs that made `acceptCall` crash and made `callKey` /
 * `mediakey` come back undefined:
 *
 *   1. `jidEncode is not defined`         -> ReferenceError inside acceptCall
 *   2. acceptCall minted a RANDOM key     -> returned a key nobody uses
 *   3. callKey was never unpadded         -> proto decode failed
 *   4. callKey only on the first event    -> undefined on every later event
 *   5. offer cache dropped on 'accept'    -> connectCall lost the offer
 *   6. candidates parsed from attributes  -> 0 candidates on real offers
 *   7. Opus cut into fixed-size chunks    -> undecodable audio
 */
const { EventEmitter } = require('events')
const dgram = require('dgram')
const crypto = require('crypto')

const { encodeWAMessage } = require('../lib/Utils')
const {
    WACallMediaSession,
    extractCandidates,
    extractRelayToken,
    decodeEndpoint,
    OggOpusDemuxer,
    callKdf,
    CALL_KDF_LABELS,
    aesCmKdf,
    buildE2eRtpIV,
    SendRocTracker,
    stunMessageType,
} = require('../lib/Utils/call-media')
const { getCallStatusFromNode } = require('../lib/Utils/generics')

const CALLER = '15559998888@s.whatsapp.net'
const CALL_ID = 'CALL_TEST_1'
const REAL_KEY = Buffer.from('deadbeef'.repeat(8), 'hex')

const silentLogger = {
    info() {}, warn() {}, debug() {}, trace() {}, error() {},
    level: 'silent',
    child() { return silentLogger }
}

// messages-recv builds its whole socket stack on top of messages-send (which
// would open a real WebSocket). Swap it for a mock we control per test.
let mockSendSocket = null
jest.mock('../lib/Socket/messages-send', () => ({
    makeMessagesSocket: () => mockSendSocket
}))

/** Build a socket whose messages-send dependency is mocked out. */
function makeSock({ decryptOk = true } = {}) {
    const sent = []
    const ws = new EventEmitter()
    ws.isOpen = true
    const stats = { decrypts: 0 }

    const ev = new EventEmitter()
    ev.buffer = () => {}
    ev.flush = () => {}
    ev.isBuffering = () => false
    ev.process = () => {}
    ev.createBufferedFunction = f => f

    const plaintext = encodeWAMessage({ call: { callKey: REAL_KEY } })

    const mock = {
        ev,
        ws,
        authState: {
            creds: {
                me: { id: '15550001111:12@s.whatsapp.net', lid: '99887766:12@lid' },
                account: {}
            }
        },
        messageMutex: {}, notificationMutex: {}, receiptMutex: {},
        signalRepository: {
            decryptMessage: async ({ jid }) => {
                stats.decrypts++
                if (decryptOk && jid.startsWith('15559998888')) return plaintext
                throw new Error('no session for ' + jid)
            },
            encryptMessage: async () => ({ type: 'msg', ciphertext: Buffer.alloc(8) }),
            jidToSignalProtocolAddress: j => j,
            validateSession: async () => ({ exists: true }),
            lidMapping: {
                getLIDForPN: async () => undefined,
                getPNForLID: async () => undefined
            }
        },
        generateMessageTag: () => 'TESTMESSAGETAG',
        query: async n => { sent.push(n); return { tag: 'call', attrs: {} } },
        sendNode: async n => { sent.push(n) },
        upsertMessage: async () => {},
        resyncAppState: async () => {},
        onUnexpectedError: () => {},
        assertSessions: async () => {},
        relayMessage: async () => {},
        sendReceipt: async () => {},
        uploadPreKeys: async () => {},
        groupMetadata: async () => ({}),
        getUSyncDevices: async () => ([
            { user: '15559998888', device: 0, server: 's.whatsapp.net', jid: '15559998888:0@s.whatsapp.net' }
        ]),
        createParticipantNodes: async () => ({ nodes: [], shouldIncludeDeviceIdentity: false }),
        messageRetryManager: null,
        sendPeerDataOperationMessage: async () => {}
    }

    mockSendSocket = mock
    const { makeMessagesRecvSocket } = require('../lib/Socket/messages-recv')
    const sock = makeMessagesRecvSocket({
        logger: silentLogger,
        getMessage: async () => undefined
    })
    return { sock, ws, sent, stats }
}

/** A realistic incoming-call stanza, shaped like the real wire format. */
function offerStanza() {
    return {
        tag: 'call',
        attrs: { from: CALLER, t: String(Math.floor(Date.now() / 1000)), id: 'stanza-1' },
        content: [{
            tag: 'offer',
            attrs: { 'call-id': CALL_ID, 'call-creator': CALLER },
            content: [
                { tag: 'audio', attrs: { rate: '16000', enc: 'opus' } },
                { tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: Buffer.from('ciphertext') },
                { tag: 'encopt', attrs: { keygen: '2' } },
                { tag: 'relay', attrs: {}, content: [
                    { tag: 'token', attrs: {}, content: Buffer.from('relay-token') },
                    // real captured endpoints
                    { tag: 'te2', attrs: { relay_id: '0' }, content: Buffer.from('nfAJMw2W', 'base64') },
                    { tag: 'te2', attrs: { relay_id: '0' }, content: Buffer.from('KgMogPIoAMP6zrAMAAABdw2W', 'base64') }
                ] },
                { tag: 'rte', attrs: {}, content: Buffer.from('UdWB2JN1', 'base64') }
            ]
        }]
    }
}

const settle = (ms = 250) => new Promise(r => setTimeout(r, ms))

describe('call offer parsing', () => {
    test('decodes packed IPv4 and IPv6 transport endpoints', () => {
        expect(decodeEndpoint(Buffer.from('nfAJMw2W', 'base64')))
            .toEqual({ ip: '157.240.9.51', port: 3478, family: 4 })
        expect(decodeEndpoint(Buffer.from('KgMogPIoAMP6zrAMAAABdw2W', 'base64')))
            .toEqual({ ip: '2a03:2880:f228:c3:face:b00c:0:177', port: 3478, family: 6 })
        expect(decodeEndpoint(Buffer.alloc(5))).toBeNull()
    })

    test('extracts candidates from binary te2/rte nodes (not just attributes)', () => {
        const cands = extractCandidates(offerStanza().content[0])
        expect(cands.length).toBe(3)
        // the peer's own reflexive endpoint must be preferred over relays
        expect(cands[0]).toMatchObject({ ip: '81.213.129.216', port: 37749, type: 'srflx' })
        expect(cands.some(c => c.type === 'relay' && c.ip === '157.240.9.51')).toBe(true)
        // IPv4 ordered before IPv6
        expect(cands.findIndex(c => c.family === 4))
            .toBeLessThan(cands.findIndex(c => c.family === 6))
    })

    test('still supports attribute-style candidates', () => {
        const cands = extractCandidates({
            tag: 'offer', attrs: {},
            content: [{ tag: 'candidate', attrs: { ip: '10.0.0.5', port: '5000', type: 'host' } }]
        })
        expect(cands).toEqual([
            expect.objectContaining({ ip: '10.0.0.5', port: 5000, type: 'host' })
        ])
    })

    test('extracts the relay auth token', () => {
        expect(extractRelayToken(offerStanza().content[0]).toString()).toBe('relay-token')
    })

    test('maps preaccept/transport/relaylatency to call statuses', () => {
        expect(getCallStatusFromNode({ tag: 'preaccept', attrs: {} })).toBe('preaccept')
        expect(getCallStatusFromNode({ tag: 'transport', attrs: {} })).toBe('transport')
        expect(getCallStatusFromNode({ tag: 'relaylatency', attrs: {} })).toBe('relaylatency')
        expect(getCallStatusFromNode({ tag: 'offer', attrs: {} })).toBe('offer')
    })
})

describe('incoming call -> event -> accept', () => {
    test('offer event exposes the real decrypted media key', async () => {
        const { sock, ws } = makeSock()
        const events = []
        sock.ev.on('call', calls => events.push(...calls))

        ws.emit('CB:call', offerStanza())
        await settle()

        const offer = events.find(e => e.status === 'offer')
        expect(offer).toBeDefined()
        expect(offer.from).toBe(CALLER)
        expect(Buffer.isBuffer(offer.callKey)).toBe(true)
        expect(offer.callKey.equals(REAL_KEY)).toBe(true)
        expect(offer.callKeyHex).toBe(REAL_KEY.toString('hex'))
    })

    test('acceptCall does not throw ReferenceError and returns the OFFER key', async () => {
        const { sock, ws, sent } = makeSock()
        ws.emit('CB:call', offerStanza())
        await settle()

        const res = await sock.acceptCall(CALL_ID, CALLER, { deferToMuteV2: false })

        // regression #2: must be the caller's key, never a freshly minted one
        expect(res.callKey.equals(REAL_KEY)).toBe(true)
        expect(res.callKeyHex).toBe(REAL_KEY.toString('hex'))
        expect(res.id).toBe(CALL_ID)

        // regression: real clients preaccept before accept
        const tags = sent.filter(s => s.tag === 'call').map(s => s.content[0].tag)
        expect(tags).toEqual(['preaccept', 'accept'])

        const accept = sent.find(s => s.tag === 'call' && s.content[0].tag === 'accept')
        expect(accept.content[0].attrs).toMatchObject({
            'call-id': CALL_ID,
            'call-creator': CALLER
        })
    })

    test('acceptCall forces video without re-sending preaccept', async () => {
        const { sock, ws, sent } = makeSock()
        ws.emit('CB:call', offerStanza())
        await settle()

        await sock.acceptCall(CALL_ID, CALLER, { deferToMuteV2: false, isVideo: true })
        const calls = sent.filter(s => s.tag === 'call').map(s => s.content[0].tag)
        // eager <preaccept> is sent once on the offer; acceptCall sends only <accept>
        expect(calls).toEqual(['preaccept', 'accept'])

        const accept = sent.find(s => s.content?.[0]?.tag === 'accept')
        expect(accept.content[0].content.some(c => c.tag === 'video')).toBe(true)
    })

    test('the media key persists onto follow-up call events', async () => {
        const { sock, ws } = makeSock()
        const events = []
        sock.ev.on('call', calls => events.push(...calls))

        ws.emit('CB:call', offerStanza())
        await settle()
        ws.emit('CB:call', {
            tag: 'call',
            attrs: { from: CALLER, t: '1', id: 'stanza-2' },
            content: [{ tag: 'accept', attrs: { 'call-id': CALL_ID, 'call-creator': CALLER }, content: [] }]
        })
        await settle()

        const acc = events.find(e => e.status === 'accept')
        expect(acc).toBeDefined()
        expect(acc.callKeyHex).toBe(REAL_KEY.toString('hex'))
    })

    test("the offer cache survives 'accept' so connectCall still works", async () => {
        const { sock, ws } = makeSock()
        ws.emit('CB:call', offerStanza())
        await settle()
        ws.emit('CB:call', {
            tag: 'call',
            attrs: { from: CALLER, t: '1', id: 'stanza-3' },
            content: [{ tag: 'accept', attrs: { 'call-id': CALL_ID, 'call-creator': CALLER }, content: [] }]
        })
        await settle()

        // must fail waiting for the relay/key at connectCall, NOT "No cached offer"
        await expect(
            sock.connectCall(CALL_ID, CALLER, undefined, { relayTimeoutMs: 400 })
        ).rejects.toThrow(/timed out/)
    })

    test('a malformed call node is still acked instead of killing the handler', async () => {
        const { sock, ws, sent } = makeSock()
        ws.emit('CB:call', { tag: 'call', attrs: { from: CALLER, t: '1', id: 'bad' }, content: [] })
        await settle()
        expect(sent.some(s => s.tag === 'ack')).toBe(true)
    })

    test('accept still signals when the key cannot be decrypted', async () => {
        const { sock, ws, sent } = makeSock({ decryptOk: false })
        ws.emit('CB:call', offerStanza())
        await settle()

        const res = await sock.acceptCall(CALL_ID, CALLER, { deferToMuteV2: false })
        expect(res.callKey).toBeNull()
        expect(sent.some(s => s.content?.[0]?.tag === 'accept')).toBe(true)
    })

    // Regression for the live-capture bug: WhatsApp retransmitted the offer,
    // the 2nd Signal decrypt failed with MessageCounterError ("Key used
    // already or never filled") and the keyless duplicate overwrote the
    // cached key -> acceptCall logged "no media callKey available", the demo
    // auto-answered twice, and ICE failed with "Missing media callKey".
    test('retransmitted offers: one event, one Signal decrypt, key survives', async () => {
        const { sock, ws, stats } = makeSock()
        const events = []
        sock.ev.on('call', calls => events.push(...calls))

        ws.emit('CB:call', offerStanza())
        await settle()
        const duplicate = offerStanza()
        duplicate.attrs.id = 'stanza-1-retry'
        ws.emit('CB:call', duplicate)
        await settle()

        // exactly one offer event -> no double auto-answer / double accept
        const offers = events.filter(e => e.status === 'offer')
        expect(offers).toHaveLength(1)
        expect(offers[0].callKeyHex).toBe(REAL_KEY.toString('hex'))

        // the duplicate must NOT re-consume the Signal ratchet
        expect(stats.decrypts).toBe(1)

        // and acceptCall must still have the real key afterwards
        const res = await sock.acceptCall(CALL_ID, CALLER, { deferToMuteV2: false })
        expect(res.callKeyHex).toBe(REAL_KEY.toString('hex'))
        expect(stats.decrypts).toBe(1) // late lookup served from the memo
    })

    test('after terminate, a fresh offer with the same call-id is emitted again', async () => {
        const { sock, ws } = makeSock()
        const events = []
        sock.ev.on('call', calls => events.push(...calls))

        ws.emit('CB:call', offerStanza())
        await settle()
        ws.emit('CB:call', {
            tag: 'call',
            attrs: { from: CALLER, t: '1', id: 'stanza-4' },
            content: [{ tag: 'terminate', attrs: { 'call-id': CALL_ID, 'call-creator': CALLER }, content: [] }]
        })
        await settle()
        ws.emit('CB:call', offerStanza())
        await settle(400) // decrypt of the re-offer is slower after cleanup

        const offers = events.filter(e => e.status === 'offer')
        expect(offers).toHaveLength(2)
    })
})

describe('outgoing calls', () => {
    test('offerCall caches and returns the minted media key', async () => {
        const { sock } = makeSock()

        const res = await sock.offerCall(CALLER, false)
        expect(res.id).toBeDefined()
        expect(Buffer.isBuffer(res.callKey)).toBe(true)
        expect(res.callKeyHex).toBe(res.callKey.toString('hex'))

        // previously: "No cached offer for callId" / "Missing media callKey"
        // because the minted key was thrown away after sending the offer.
        const err = await sock.connectCall(res.id, CALLER, undefined, { relayTimeoutMs: 300 })
            .then(() => null, e => e)
        expect(err).toBeTruthy()
        expect(err.message).toMatch(/timed out/)
        expect(err.message).not.toMatch(/No cached offer|Missing media callKey/)
    })
})

describe('media transport (DTLS DataChannel + WARP/E2E-SRTP)', () => {
    const relay = {
        key: Buffer.alloc(32, 7),
        tokens: [Buffer.alloc(64, 3)],
        endpoints: [{ ip: '157.240.9.51', port: 3480, tokenId: 0 }],
    }

    /** Make a session whose relay channel is a captured DataChannel stand-in. */
    async function connectedSession(extra = {}) {
        const out = []
        const dc = { send: (b) => out.push(Buffer.from(b)), close() {} }
        const session = new WACallMediaSession({
            callId: CALL_ID, callKey: REAL_KEY, relay,
            selfLid: '111111111111111:0@lid', peerLid: '222222222222222:0@lid',
            logger: silentLogger, ...extra,
        })
        session._startFfmpeg = () => {} // no ffmpeg needed in unit tests
        session._openRelayChannel = async () => ({ pc: { close() {} }, dc })
        await session.connect()
        return { session, out }
    }

    test('connect() rejects clearly when the relay has no endpoint', async () => {
        const session = new WACallMediaSession({
            callId: CALL_ID, callKey: REAL_KEY, relay: { key: Buffer.alloc(32) }, logger: silentLogger
        })
        await expect(session.connect()).rejects.toThrow(/no usable endpoint/)
        session.close()
    })

    test('connect() sends STUN Allocate (0x0003) and WhatsApp ping (0x0801)', async () => {
        const { session, out } = await connectedSession()
        try {
            expect(session.connected).toBe(true)
            const types = out.map(p => stunMessageType(p))
            expect(types).toContain(0x0003)
            expect(types).toContain(0x0801)
        } finally {
            session.close()
        }
    })

    test('RTP packets are well-formed, E2E encrypted and authenticated with WARP', async () => {
        const { session, out } = await connectedSession()
        try {
            const frame = Buffer.from('an-opus-frame-payload')
            const pkt = session.protectAudio(frame)
            // simulate the callee's receive pipeline (caller keys under :0@lid)
            const rx = new WACallMediaSession({
                callId: CALL_ID, callKey: REAL_KEY, relay,
                selfLid: '222222222222222:0@lid', peerLid: '111111111111111:0@lid',
                inbound: true, logger: silentLogger,
            })
            const parsed = rx.unprotectRtp(pkt)
            rx.close()

            expect(pkt[0]).toBe(0x80) // RTP v2, no extension for speech
            expect(parsed.header.payloadType).toBe(120)
            expect(parsed.header.ssrc).toBe(session.ssrc)
            expect(parsed.verified).toBe(true)
            expect(parsed.payload.equals(frame)).toBe(true)
            // 16-byte WhatsApp header + ciphertext + 4-byte WARP MI tag
            expect(pkt.length).toBe(16 + frame.length + 4)
            expect(pkt.subarray(16, 16 + frame.length).equals(frame)).toBe(false)

            // deliver through the relay DataChannel and verify rx path
            out.length = 0
            session._dcSend(pkt)
            expect(out.length).toBe(1)
            expect(out[0].equals(pkt)).toBe(true)
        } finally {
            session.close()
        }
    })

    test('audio/video use independent SSRCs and sequence spaces', () => {
        const session = new WACallMediaSession({
            callId: CALL_ID, callKey: REAL_KEY, relay,
            selfLid: '111111111111111:0@lid', peerLid: '222222222222222:0@lid',
            logger: silentLogger,
        })
        const a = session.protectAudio(Buffer.alloc(8))
        session.connected = true
        session._dcSend = () => {}
        session.sendVideoFrame(Buffer.concat([
            Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xc0]),
            Buffer.from([0, 0, 0, 1, 0x65, 1, 2, 3]),
        ]), 33)
        expect(session.ssrc).not.toBe(session.videoSsrc)
        expect(session.stream.seq).toBe(2) // one audio packet sent
        expect(session.videoStream.seq).toBe(2) // one video packet sent (single FU/single NAL)
        expect(a.readUInt32BE(8)).toBe(session.ssrc)
        session.close()
    })
})

describe('call crypto (WARP / E2E-SRTP)', () => {
    test('uses the real HKDF labels recovered from WhatsApp Web VoIP WASM', () => {
        expect(CALL_KDF_LABELS).toMatchObject({
            SRTP_KEY: 'hbh srtp key',
            SRTP_SALT: 'hbh srtp salt',
            SRTCP_UPLINK_KEY: 'uplink hbh srtcp key',
            WARP_AUTH_KEY: 'warp auth key',
            E2E_SFRAME_KEY: 'e2e sframe key'
        })
    })

    test('callKdf is HKDF-SHA256 (RFC 5869 test vectors)', () => {
        expect(callKdf(
            Buffer.alloc(22, 0x0b),
            Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex'),
            42,
            Buffer.from('000102030405060708090a0b0c', 'hex')
        ).toString('hex')).toBe(
            '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf' +
            '34007208d5b887185865'
        )
        expect(callKdf(Buffer.alloc(22, 0x0b), Buffer.alloc(0), 42, null).toString('hex')).toBe(
            '8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d' +
            '9d201395faa4b61a96c8'
        )
    })

    test('AES-CM PRF matches RFC 3711 §B.3 session-key derivation', () => {
        const mk = Buffer.from('E1F97A0D3E018BE0D64FA32C06DE4139', 'hex')
        const ms = Buffer.from('0EC675AD498AFEEBB6960B3AABE6', 'hex')
        expect(aesCmKdf(mk, ms, 0x00, 16).toString('hex').toUpperCase())
            .toBe('C61E7A93744F39EE10734AFE3FF7A087')
        expect(aesCmKdf(mk, ms, 0x01, 20).toString('hex').toUpperCase())
            .toBe('CEBE321F6FF7716B6FD4AB49AF256A156D38BAA4')
        expect(aesCmKdf(mk, ms, 0x02, 14).toString('hex').toUpperCase())
            .toBe('30CBBC08863D8C85D49DB34A9AE1')
    })

    test('session derives distinct SRTP / SRTCP material of the right sizes', () => {
        const s = new WACallMediaSession({
            callId: CALL_ID, callKey: REAL_KEY, logger: silentLogger,
            selfLid: '111111111111111:0@lid', peerLid: '222222222222222:0@lid',
        })
        expect(s.sendKeys.cipherKey).toHaveLength(16)
        expect(s.sendKeys.authKey).toHaveLength(20)
        expect(s.sendKeys.salt).toHaveLength(14)
        expect(s.sendSrtcpKeys.cipherKey).toHaveLength(16)
        expect(s.sendKeys.cipherKey.equals(s.sendSrtcpKeys.cipherKey)).toBe(false)
        expect(s.recvKeys.cipherKey.equals(s.sendKeys.cipherKey)).toBe(false)
        s.close()
    })

    test('the packet index rolls over into the ROC on sequence wrap', () => {
        const roc = new SendRocTracker()
        expect(roc.advance(0xfffe)).toBe(0)
        expect(roc.advance(0xffff)).toBe(0)
        expect(roc.advance(0x0000)).toBe(1)
        expect(roc.advance(0x0001)).toBe(1)
    })

    test('E2E IV construction folds in SSRC and packet index', () => {
        const salt = Buffer.alloc(14, 0)
        const a = buildE2eRtpIV(salt, 0x12345678, 0, 0)
        expect(a.length).toBe(16)
        expect(a.subarray(4, 8).toString('hex')).toBe('12345678')
        expect(buildE2eRtpIV(salt, 0x12345678, 0, 1).equals(a)).toBe(false)
        expect(a.subarray(14).toString('hex')).toBe('0000')
    })
})

describe('OggOpusDemuxer', () => {
    function page(serial, seq, packets, headerType = 0) {
        const table = []
        for (const p of packets) {
            let n = p.length
            while (n >= 255) { table.push(255); n -= 255 }
            table.push(n)
        }
        const head = Buffer.alloc(27)
        head.write('OggS', 0)
        head[5] = headerType
        head.writeUInt32LE(serial, 14)
        head.writeUInt32LE(seq, 18)
        head[26] = table.length
        return Buffer.concat([head, Buffer.from(table), Buffer.concat(packets)])
    }

    test('yields whole Opus frames and drops OpusHead/OpusTags', () => {
        const f1 = Buffer.alloc(80, 1)
        const f2 = Buffer.alloc(120, 2)
        const f3 = Buffer.alloc(300, 3) // spans multiple 255-byte segments
        const stream = Buffer.concat([
            page(7, 0, [Buffer.concat([Buffer.from('OpusHead'), Buffer.alloc(11)])], 2),
            page(7, 1, [Buffer.concat([Buffer.from('OpusTags'), Buffer.alloc(20)])]),
            page(7, 2, [f1, f2]),
            page(7, 3, [f3])
        ])

        // feed in awkward chunk sizes to prove streaming reassembly
        const d = new OggOpusDemuxer()
        const out = []
        for (let i = 0; i < stream.length; i += 17) {
            out.push(...d.push(stream.subarray(i, i + 17)))
        }

        expect(out.length).toBe(3)
        expect(out[0].equals(f1)).toBe(true)
        expect(out[1].equals(f2)).toBe(true)
        expect(out[2].equals(f3)).toBe(true)
    })
})
