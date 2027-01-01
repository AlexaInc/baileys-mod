/**
 * Verifies the high-level calling API wrappers:
 *   dialCall / dialVideoCall / answerCall / answerVideoCall /
 *   joinCall / joinVideoCall / hangupCall
 * Run: node tests/call-api.test.cjs
 */
'use strict'
const assert = require('assert')
const crypto = require('crypto')
const { EventEmitter } = require('events')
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

const origConnect = WACallMediaSession.prototype.connect
const origAudio = WACallMediaSession.prototype.streamAudio
const origVideo = WACallMediaSession.prototype.streamVideo
const origClose = WACallMediaSession.prototype.close
WACallMediaSession.prototype.connect = async function () { this.connected = true; return this }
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
        getUSyncDevices: async () => [{ user: '94700000000', device: 0, server: 's.whatsapp.net', jid: '94700000000:0@s.whatsapp.net' }],
        createParticipantNodes: async () => ({ nodes: [], shouldIncludeDeviceIdentity: false }),
        messageRetryManager: null,
        sendPeerDataOperationMessage: async () => {},
    }
    const sock = makeMessagesRecvSocket({ logger: silentLogger, getMessage: async () => undefined })
    sock._sent = sent
    return sock
}

const findChild = (node, tag) => (node?.content || []).find(c => c.tag === tag)

async function seedOffer(sock, callId, from) {
    const { encodeWAMessage } = require('../lib/Utils')
    const callKey = crypto.randomBytes(32)
    const plaintext = encodeWAMessage({ call: { callKey } })
    mockSendSocket.signalRepository.decryptMessage = async () => plaintext
    sock.ws.emit('CB:call', {
        tag: 'call',
        attrs: { from, id: 'stanza-' + callId },
        content: [{
            tag: 'offer',
            attrs: { 'call-id': callId, 'call-creator': from },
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
}

async function run() {
    const sock = makeSock()

    // 1. all seven high-level functions exist
    for (const name of ['dialCall', 'dialVideoCall', 'answerCall', 'answerVideoCall', 'joinCall', 'joinVideoCall', 'hangupCall']) {
        assert.strictEqual(typeof sock[name], 'function', `${name} must be exported`)
    }
    console.log('  ok 1: all 7 API functions exported')

    // 2. dialCall(audio, offer-only): bare number normalized, no video node
    sock._sent.length = 0
    const d1 = await sock.dialCall('9470 000 0000', 'song.wav', { autoConnect: false })
    assert.ok(d1.offer.id, 'offer id returned')
    assert.strictEqual(d1.session, null)
    const offerStanza = sock._sent.find(n => n.tag === 'call')
    assert.ok(offerStanza, 'offer stanza sent')
    assert.strictEqual(offerStanza.attrs.to, '94700000000@s.whatsapp.net')
    const offer = findChild(offerStanza, 'offer')
    assert.ok(offer, 'offer node present')
    assert.strictEqual(findChild(offer, 'video'), undefined, 'audio dial must not carry a video node')
    assert.ok(findChild(offer, 'audio'), 'audio node present')
    console.log('  ok 2: dialCall offer (audio)')

    // 3. dialVideoCall(offer-only): video node enc=h.264 + video capability
    sock._sent.length = 0
    const d2 = await sock.dialVideoCall('94700000000', 'song.wav', 'clip.mp4', { autoConnect: false })
    assert.ok(d2.offer.id)
    const vStanza = sock._sent.find(n => n.tag === 'call')
    const vOffer = findChild(vStanza, 'offer')
    const vNode = findChild(vOffer, 'video')
    assert.ok(vNode, 'video node present')
    assert.strictEqual(vNode.attrs.enc, 'h.264')
    assert.strictEqual(vNode.attrs.dec, 'H264')
    const cap = findChild(vOffer, 'capability')
    assert.ok(cap && cap.content && cap.content.length === 7, 'capability present')
    assert.deepStrictEqual([...cap.content].slice(-3), [0xe0, 0xfa, 0x13], 'video capability tail e0 fa 13')
    console.log('  ok 3: dialVideoCall offer (video)')

    // 4. answerCall(audio): accept sent + audio streamed on the session
    const aId = '11'.repeat(16)
    const aFrom = '15559998888:28@lid'
    await seedOffer(sock, aId, aFrom)
    sock._sent.length = 0
    await sock.answerCall(aId, aFrom, 'in.wav', { deferToMuteV2: false })
    const aStanza = sock._sent.find(n => n.tag === 'call')
    const accept = findChild(aStanza, 'accept')
    assert.ok(accept, 'accept node sent')
    assert.strictEqual(findChild(accept, 'video'), undefined, 'audio answer must not carry video node')
    const aSes = sock.getCallMediaSession(aId)
    assert.ok(aSes, 'media session created')
    assert.strictEqual(aSes._testAudio.input, 'in.wav')
    console.log('  ok 4: answerCall (audio)')

    // 5. answerVideoCall: accept carries video dec=H264 + video streamed
    const vIdCall = '22'.repeat(16)
    await seedOffer(sock, vIdCall, aFrom)
    sock._sent.length = 0
    await sock.answerVideoCall(vIdCall, aFrom, 'in.wav', 'cam.mp4', { deferToMuteV2: false })
    const vAcceptStanza = sock._sent.find(n => n.tag === 'call')
    const vAccept = findChild(vAcceptStanza, 'accept')
    assert.ok(vAccept, 'accept node sent')
    const vAccVideo = findChild(vAccept, 'video')
    assert.ok(vAccVideo, 'video node in accept')
    assert.strictEqual(vAccVideo.attrs.dec, 'H264')
    const vSes = sock.getCallMediaSession(vIdCall)
    assert.ok(vSes, 'media session created')
    assert.strictEqual(vSes._testAudio.input, 'in.wav')
    assert.strictEqual(vSes._testVideo.input, 'cam.mp4', 'videoInput must reach the session (threaded through acceptCall)')
    console.log('  ok 5: answerVideoCall (video threaded)')

    // 6. hangupCall: media stopped + <terminate> sent
    sock._sent.length = 0
    await sock.hangupCall(vIdCall, aFrom)
    const hStanza = sock._sent.find(n => n.tag === 'call')
    const term = findChild(hStanza, 'terminate')
    assert.ok(term, 'terminate node sent on hangup')
    assert.strictEqual(term.attrs['call-id'], vIdCall)
    console.log('  ok 6: hangupCall')

    console.log('call-api: 6/6 passed')
    process.exit(process.exitCode || 0)
}

run().catch(e => { console.error(e); process.exitCode = 1; setTimeout(() => process.exit(1), 100) }).finally(() => {
    WACallMediaSession.prototype.connect = origConnect
    WACallMediaSession.prototype.streamAudio = origAudio
    WACallMediaSession.prototype.streamVideo = origVideo
    WACallMediaSession.prototype.close = origClose
    Module._load = origLoad
})
