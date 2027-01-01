/**
 * Verifies the playback queue on WACallMediaSession:
 *   append / enqueue / pause / resume / skip / clearQueue / stopQueue / getQueue
 * Run: node tests/call-queue.test.cjs
 */
'use strict'
const assert = require('assert')
const crypto = require('crypto')

const { WACallMediaSession } = require('../lib/Utils/call-media')
const silentLogger = { info() {}, warn() {}, debug() {}, trace() {}, error() {}, level: 'silent', child() { return silentLogger } }

// stub the ffmpeg spawners — queue logic is exercised without real processes
const origStart = WACallMediaSession.prototype._startFfmpeg
const origStartVideo = WACallMediaSession.prototype._startFfmpegVideo
const origStopVideo = WACallMediaSession.prototype._stopFfmpegVideo
WACallMediaSession.prototype._startFfmpeg = function (input, opts = {}) {
    this._testSrc = input
    this._testSrcOpts = opts
    this._trackEnded = false
    if (opts.forceReset) this._frameQueue = []
}
WACallMediaSession.prototype._startFfmpegVideo = function (input, quality = {}, opts = {}) {
    this._testVideoSrc = input
    this._testVideoOpts = opts
}
WACallMediaSession.prototype._stopFfmpegVideo = function () { this._testVideoSrc = null }

function makeSession() {
    const ses = new WACallMediaSession({
        callId: 'QueueTestCall',
        callKey: crypto.randomBytes(32),
        selfLid: '111:11@lid',
        peerLid: '222:30@lid',
        inbound: false,
        logger: silentLogger,
    })
    ses.connected = true
    return ses
}

async function run() {
    const ses = makeSession()
    const events = []
    ses.on('trackStart', (i) => events.push(['trackStart', i.track.audio || i.track.video]))
    ses.on('queueUpdate', (q) => events.push(['queueUpdate', q.current?.audio || null, q.length]))

    // 1. append on idle starts immediately
    let snap = ses.append('a.wav')
    assert.strictEqual(snap.current.audio, 'a.wav')
    assert.strictEqual(ses._testSrc, 'a.wav')
    assert.strictEqual(snap.length, 0)
    console.log('  ok 1: append on idle plays')

    // 2. append/enqueue queue up in order
    snap = ses.append('b.wav')
    assert.strictEqual(snap.length, 1)
    assert.strictEqual(snap.upcoming[0].audio, 'b.wav')
    snap = ses.enqueue({ audio: 'c.wav', title: 'C' })
    assert.strictEqual(snap.length, 2)
    assert.strictEqual(snap.upcoming[1].title, 'C')
    assert.strictEqual(ses._testSrc, 'a.wav', 'still playing first track')
    console.log('  ok 2: append/enqueue FIFO')

    // 3. position tracking: _fpp=1 -> 60ms frames; 120 frames = 7.2s
    ses._trackFramesDequeued = 120
    assert.ok(Math.abs(ses.getQueue().current.positionSec - 7.2) < 1e-9, 'positionSec=7.2')
    console.log('  ok 3: positionSec tracking')

    // 4. pause: silence source, position kept
    assert.strictEqual(ses.pause(), true)
    assert.strictEqual(ses._testSrc, null, 'paused -> silence source')
    assert.strictEqual(ses.getQueue().paused, true)
    assert.ok(Math.abs(ses.getQueue().current.positionSec - 7.2) < 1e-9, 'paused position frozen at 7.2')
    assert.strictEqual(ses.pause(), false, 'double pause is a no-op')
    console.log('  ok 4: pause keeps position')

    // 5. resume: input-seek back to the kept offset
    assert.strictEqual(ses.resume(), true)
    assert.strictEqual(ses._testSrc, 'a.wav')
    assert.ok(Math.abs(ses._testSrcOpts.seekSec - 7.2) < 1e-9, 'resume seeks to 7.2')
    assert.strictEqual(ses.getQueue().paused, false)
    console.log('  ok 5: resume seeks to offset')

    // 6. skip: next track, queue shrinks
    assert.strictEqual(ses.skip(), true)
    assert.strictEqual(ses._testSrc, 'b.wav')
    assert.strictEqual(ses.getQueue().current.audio, 'b.wav')
    assert.strictEqual(ses.getQueue().length, 1)
    console.log('  ok 6: skip advances')

    // 7. natural end: source EOF + drained queue -> tick advances
    ses._trackEnded = true
    ses._frameQueue = []
    ses._tick()
    assert.strictEqual(ses._testSrc, 'c.wav', 'tick advanced to last track')
    assert.strictEqual(ses.getQueue().length, 0)
    console.log('  ok 7: natural end advances via tick')

    // 8. skip on last track -> silence, queue empty, no current
    assert.strictEqual(ses.skip(), true)
    assert.strictEqual(ses._testSrc, null)
    assert.strictEqual(ses.getQueue().current, null)
    assert.strictEqual(ses.skip(), false, 'skip with nothing playing is a no-op')
    console.log('  ok 8: skip to silence')

    // 9. append after idle (post-drain) plays immediately again
    snap = ses.append('d.wav', { video: 'd.mp4' })
    assert.strictEqual(snap.current.audio, 'd.wav')
    assert.strictEqual(ses._testVideoSrc, 'd.mp4', 'track video started with track')
    console.log('  ok 9: append after idle + paired video')

    // 10. clearQueue drops upcoming only
    ses.append('e.wav')
    snap = ses.clearQueue()
    assert.strictEqual(snap.length, 0)
    assert.strictEqual(snap.current.audio, 'd.wav', 'current keeps playing after clearQueue')
    console.log('  ok 10: clearQueue')

    // 11. stopQueue: silence + video stopped + empty snapshot
    snap = ses.stopQueue()
    assert.strictEqual(snap.current, null)
    assert.strictEqual(ses._testSrc, null)
    assert.strictEqual(ses._testVideoSrc, null, 'queue video stopped')
    console.log('  ok 11: stopQueue')

    // 12. manual streamAudio exits queue mode (legacy behavior preserved)
    ses.append('f.wav'); ses.append('g.wav')
    ses.streamAudio('manual.wav')
    assert.strictEqual(ses.getQueue().current, null)
    assert.strictEqual(ses.getQueue().length, 0)
    assert.strictEqual(ses._testSrc, 'manual.wav')
    console.log('  ok 12: streamAudio exits queue mode')

    // 13. invalid track rejected
    assert.throws(() => ses.append({}), /requires an audio/)
    console.log('  ok 13: invalid track rejected')

    // 14. events fired
    const kinds = events.map((e) => e[0])
    assert.ok(kinds.includes('trackStart') && kinds.includes('queueUpdate'))
    console.log('  ok 14: trackStart/queueUpdate events')

    console.log('call-queue: 14/14 passed')
    process.exit(process.exitCode || 0)
}

run().catch((e) => { console.error(e); process.exitCode = 1; setTimeout(() => process.exit(1), 100) }).finally(() => {
    WACallMediaSession.prototype._startFfmpeg = origStart
    WACallMediaSession.prototype._startFfmpegVideo = origStartVideo
    WACallMediaSession.prototype._stopFfmpegVideo = origStopVideo
})
