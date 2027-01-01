/**
 * Verifies connectCall / joinGroupCall media-source wiring (audio + video).
 * Run: node tests/call-connect.test.cjs
 */
'use strict'
const assert = require('assert')
const { EventEmitter } = require('events')
const crypto = require('crypto')
const Module = require('module')

const WACallMediaSession = require('../lib/Utils/call-media').WACallMediaSession
const silentLogger = { info() {}, warn() {}, debug() {}, trace() {}, error() {}, level: 'silent', child() { return silentLogger } }

let mockSendSocket = null
const origLoad = Module._load
Module._load = function (request, parent, isMain) {
    if (request === './messages-send' && parent && parent.filename.endsWith('messages-recv.js')) {
        return { makeMessagesSocket: () => mockSendSocket }
    }
    return origLoad.apply(this, arguments)
}

const { makeMessagesRecvSocket } = require('../lib/Socket/messages-recv')

const started = []
const origConnect = WACallMediaSession.prototype.connect
const origAudio = WACallMediaSession.prototype.streamAudio
const origVideo = WACallMediaSession.prototype.streamVideo
const origClose = WACallMediaSession.prototype.close
WACallMediaSession.prototype.connect = async function () { started.push(this); this.connected = true; return this }
WACallMediaSession.prototype.streamAudio = function (input, quality) { this._testAudio = { input, quality }; return this }
WACallMediaSession.prototype.streamVideo = function (input, quality) { this._testVideo = { input, quality }; return this }
WACallMediaSession.prototype.close = function () { this.closed = true }

function makeSock() {
    const sent = []
    const ws = new EventEmitter()
    ws.isOpen = true
    const ev = new EventEmitter()
    ev.buffer = () => {}
    ev.flush = () => {}
    ev.isBuffering = () => false
    ev.process = () => {}
    ev.createBufferedFunction = f => f
    mockSendSocket = {
        ev, ws,
        authState: { creds: { me: { id: '15550001111:12@s.whatsapp.net', lid: '99887766:12@lid' }, account: {} } },
        messageMutex: {}, notificationMutex: {}, receiptMutex: {},
        signalRepository: {
            decryptMessage: async () => { throw new Error('no session') },
            encryptMessage: async () => ({ type: 'msg', ciphertext: Buffer.alloc(8) }),
            jidToSignalProtocolAddress: j => j,
            lidMapping: { getLIDForPN: async () => undefined, getPNForLID: async () => undefined },
        },
        generateMessageTag: () => 'TAG',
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
        getUSyncDevices: async () => [],
        createParticipantNodes: async () => ({ nodes: [], shouldIncludeDeviceIdentity: false }),
        messageRetryManager: null,
        sendPeerDataOperationMessage: async () => {},
    }
    return makeMessagesRecvSocket({ logger: silentLogger, getMessage: async () => undefined })
}

async function run() {
    const sock = makeSock()
    const callId = 'AABBCCDDEEFF00112233445566778899'
    const callKey = crypto.randomBytes(32)

    // seed the offer cache through a real <offer> stanza so all internal state is set
    const { encodeWAMessage } = require('../lib/Utils')
    const plaintext = encodeWAMessage({ call: { callKey } })
    mockSendSocket.signalRepository.decryptMessage = async () => plaintext
    sock.ws.emit('CB:call', {
        tag: 'call',
        attrs: { from: '15559998888:28@lid', id: 'stanza-1' },
        content: [{
            tag: 'offer',
            attrs: { 'call-id': callId, 'call-creator': '15559998888:28@lid' },
            content: [
                { tag: 'audio', attrs: { enc: 'opus', rate: '16000' }, content: undefined },
                { tag: 'enc', attrs: { type: 'msg', v: '2', count: '0' }, content: Buffer.from('cipher') },
                {
                    tag: 'relay', attrs: {}, content: [
                        { tag: 'te2', attrs: { relay_name: 'gru1c02', token_id: '0' }, content: Buffer.from([157, 240, 9, 51, 13, 152]) },
                        { tag: 'token', attrs: {}, content: crypto.randomBytes(64) },
                        { tag: 'key', attrs: {}, content: crypto.randomBytes(32) },
                    ],
                },
            ],
        }],
    })
    await new Promise(r => setTimeout(r, 60))

    // 1. audio string + videoInput option
    const s1 = await sock.connectCall(callId, '15559998888:28@lid', 'song.mp3', {
        videoInput: 'clip.mp4', videoQuality: { preset: '720p' }, audioQuality: { bitrate: '64k' },
    })
    assert.strictEqual(s1._testAudio.input, 'song.mp3')
    assert.strictEqual(s1._testAudio.quality.bitrate, '64k')
    assert.strictEqual(s1._testVideo.input, 'clip.mp4')
    assert.strictEqual(s1._testVideo.quality.preset, '720p')

    // 2. object form { audio, video }
    const s2 = await sock.connectCall(callId, '15559998888:28@lid', {
        audio: 'a.mp3', video: 'v.mp4', audioQuality: { channels: 2 }, videoQuality: { fps: 24 },
    })
    assert.strictEqual(s2, s1, 'must reuse live session')
    assert.strictEqual(s2._testAudio.input, 'a.mp3')
    assert.strictEqual(s2._testAudio.quality.channels, 2)
    assert.strictEqual(s2._testVideo.input, 'v.mp4')
    assert.strictEqual(s2._testVideo.quality.fps, 24)

    // 3. video-only via audio:false
    s1._testAudio = undefined
    s1._testVideo = undefined
    const s3 = await sock.connectCall(callId, '15559998888:28@lid', null, { audio: false, videoInput: 'only.mp4' })
    assert.strictEqual(s3, s1)
    assert.strictEqual(s3._testAudio, undefined, 'audio:false must not start audio')
    assert.strictEqual(s3._testVideo.input, 'only.mp4')

    await sock.stopCallMedia(callId)
    assert.strictEqual(sock.getCallMediaSession(callId), null)
    console.log('connectCall video wiring: 3/3 passed')
    process.exit(process.exitCode || 0)
}

run().catch(e => { console.error(e); process.exitCode = 1 }).finally(() => {
    WACallMediaSession.prototype.connect = origConnect
    WACallMediaSession.prototype.streamAudio = origAudio
    WACallMediaSession.prototype.streamVideo = origVideo
    WACallMediaSession.prototype.close = origClose
    Module._load = origLoad
})
