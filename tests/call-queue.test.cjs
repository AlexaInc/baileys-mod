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

    // 4. pause: pipeline kept intact (seamless pause), position kept
    assert.strictEqual(ses.pause(), true)
    assert.strictEqual(ses._testSrc, 'a.wav', 'paused -> pipeline kept (no teardown)')
    assert.strictEqual(ses.getQueue().paused, true)
    assert.ok(Math.abs(ses.getQueue().current.positionSec - 7.2) < 1e-9, 'paused position frozen at 7.2')
    assert.strictEqual(ses.pause(), false, 'double pause is a no-op')
    console.log('  ok 4: pause keeps position')

    // 4b. regression: paused tick must NOT consume/send song frames even when
    // no idle silence was ever cached (_silencePayload null after the
    // track-start forceReset) -- it sends silence frames instead.
    {
        const sent = []
        const realProtect = ses.protectAudio
        const realDc = ses._dcSend
        ses.protectAudio = (pl) => pl
        ses._dcSend = (pl) => sent.push(Buffer.from(pl))
        ses._silencePayload = null
        ses._frameQueue = [Buffer.from([1, 2, 3]), Buffer.from([4, 5, 6])]
        ses._tick()
        assert.strictEqual(ses._frameQueue.length, 2, 'paused tick must not consume song frames')
        assert.ok(sent.length >= 1, 'paused tick sends silence frames')
        ses.protectAudio = realProtect
        ses._dcSend = realDc
        ses._sendAnchor = null; ses._sendSent = 0 // leave pacing anchor as found
        console.log('  ok 4b: paused tick sends silence, consumes no song frames (null-cache regression)')
    }

    // 5. resume: seamless flip-back, no restart/seek (buffered frames kept)
    assert.strictEqual(ses.resume(), true)
    assert.strictEqual(ses._testSrc, 'a.wav')
    assert.ok(Math.abs(ses.getQueue().current.positionSec - 7.2) < 1e-9, 'resume continues at 7.2 without restart')
    assert.strictEqual(ses.getQueue().paused, false)
    console.log('  ok 5: resume seamless (no restart)')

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

    // 15. seek / seekBack / seekForward (absolute + relative, _fpp=1 @60ms)
    ses.stopQueue()
    ses.append('seek.wav')
    ses._trackFramesDequeued = 200 // 12.0s
    assert.strictEqual(ses.seekBack(5), true)
    assert.ok(Math.abs(ses._testSrcOpts.seekSec - 7) < 1e-9, 'seekBack 12-5=7')
    assert.ok(Math.abs(ses.getQueue().current.positionSec - 7) < 1e-9)
    assert.strictEqual(ses.seekForward(3), true)
    assert.ok(Math.abs(ses._testSrcOpts.seekSec - 10) < 1e-9, 'seekForward 7+3=10')
    assert.strictEqual(ses.seek(0), true)
    assert.ok(Math.abs(ses._testSrcOpts.seekSec) < 1e-9)
    // seek while paused only moves the resume offset
    ses._trackFramesDequeued = 100 // 6s
    ses.pause()
    assert.strictEqual(ses.seek(2), true)
    assert.strictEqual(ses.getQueue().paused, true)
    assert.ok(Math.abs(ses.getQueue().current.positionSec - 2) < 1e-9)
    ses.resume()
    assert.ok(Math.abs(ses._testSrcOpts.seekSec - 2) < 1e-9, 'resume after paused-seek -> 2s')
    ses.stopQueue()
    assert.strictEqual(ses.seek(5), false, 'seek with nothing playing')
    assert.strictEqual(ses.seekBack(), false)
    console.log('  ok 15: seek/seekBack/seekForward')

    // 16. parseM3UPlaylist: titles, relative/absolute/URL resolution, comments
    const { parseM3UPlaylist } = require('../lib/Utils/call-media')
    const list = '#EXTM3U\r\n#EXTINF:-1,First Song\r\nsub/one.wav\r\n#EXTINF:42,Second\r\nhttps://example.com/two.mp3\r\n# a comment\r\n/abs/three.wav\r\n'
    const parsed = parseM3UPlaylist(list, '/music/pl')
    assert.strictEqual(parsed.length, 3)
    assert.strictEqual(parsed[0].audio, '/music/pl/sub/one.wav')
    assert.strictEqual(parsed[0].title, 'First Song')
    assert.strictEqual(parsed[1].audio, 'https://example.com/two.mp3')
    assert.strictEqual(parsed[1].title, 'Second')
    assert.strictEqual(parsed[2].audio, '/abs/three.wav')
    assert.strictEqual(parsed[2].title, undefined)
    const parsedUrl = parseM3UPlaylist(list, 'https://x.test/pl/list.m3u')
    assert.strictEqual(parsedUrl[0].audio, 'https://x.test/pl/sub/one.wav')
    console.log('  ok 16: parseM3UPlaylist')

    // 17. append(local .m3u file) enqueues whole playlist with titles
    const fs = require('fs'), os = require('os'), path = require('path')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u-test-'))
    const m3uPath = path.join(dir, 'list.m3u')
    fs.writeFileSync(m3uPath, '#EXTM3U\n#EXTINF:-1,Alpha\none.wav\n#EXTINF:-1,Beta\nsub/two.wav\nthree.wav\n')
    ses.stopQueue()
    const snap17 = ses.append(m3uPath)
    assert.strictEqual(snap17.current.audio, path.join(dir, 'one.wav'))
    assert.strictEqual(snap17.current.title, 'Alpha')
    assert.strictEqual(snap17.length, 2)
    assert.strictEqual(snap17.upcoming[0].audio, path.join(dir, 'sub', 'two.wav'))
    assert.strictEqual(snap17.upcoming[0].title, 'Beta')
    console.log('  ok 17: append(local m3u)')

    // 18. HLS .m3u8 -> single stream track (not a track list)
    const hlsPath = path.join(dir, 'live.m3u8')
    fs.writeFileSync(hlsPath, '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\nseg1.ts\nseg2.ts\n')
    ses.stopQueue()
    const snap18 = ses.append(hlsPath)
    assert.strictEqual(snap18.current.audio, hlsPath)
    assert.strictEqual(snap18.length, 0)
    console.log('  ok 18: HLS m3u8 as single stream')

    // 19. appendM3U(http url) resolves entries against the playlist URL
    const http = require('http')
    const server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/x-mpegURL')
        res.end('#EXTM3U\n#EXTINF:-1,Remote One\nr1.wav\nhttps://cdn.example.com/r2.wav\n')
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    try {
        ses.stopQueue()
        const port = server.address().port
        const snap19 = await ses.appendM3U(`http://127.0.0.1:${port}/pl/list.m3u`)
        assert.strictEqual(snap19.current.audio, `http://127.0.0.1:${port}/pl/r1.wav`)
        assert.strictEqual(snap19.current.title, 'Remote One')
        assert.strictEqual(snap19.upcoming[0].audio, 'https://cdn.example.com/r2.wav')
    } finally {
        server.close()
    }
    console.log('  ok 19: appendM3U(url)')

    // 20. producer backpressure: pause at high-water, resume at low-water
    {
        const ses2 = makeSession()
        let paused = 0, resumed = 0
        ses2._ff = { stdout: { pause: () => paused++, resume: () => resumed++ } }
        ses2._frameQueue = new Array(12000).fill(Buffer.from([1]))
        ses2._pauseProducerIfNeeded()
        assert.strictEqual(paused, 1, 'producer paused at high-water')
        ses2._pauseProducerIfNeeded()
        assert.strictEqual(paused, 1, 'pause is idempotent while paused')
        ses2._frameQueue.length = 5000
        ses2._resumeProducerIfNeeded()
        assert.strictEqual(resumed, 0, 'no resume above low-water')
        ses2._frameQueue.length = 4000
        ses2._resumeProducerIfNeeded()
        assert.strictEqual(resumed, 1, 'producer resumed at low-water')
        console.log('  ok 20: producer backpressure watermarks')
    }

    // 21. _stopFfmpeg invalidates producer generation + destroys stdout
    // (stale buffered tail must never reach the next track's demuxer)
    {
        const ses4 = makeSession()
        let destroyed = 0, killed = 0
        ses4._ff = { pid: 424242, kill: () => { killed++; return true }, stdout: { destroy: () => destroyed++ } }
        const genBefore = ses4._ffGen || 0
        ses4._stopFfmpeg()
        assert.strictEqual(ses4._ff, null, 'producer cleared')
        assert.strictEqual(destroyed, 1, 'producer stdout destroyed (buffered tail discarded)')
        assert.strictEqual(killed, 1, 'producer SIGKILLed')
        assert.ok((ses4._ffGen || 0) > genBefore, 'producer generation bumped')
        console.log('  ok 21: stopFfmpeg generation guard + stdout destroy')
    }

    console.log('call-queue: 21/21 passed')
    process.exit(process.exitCode || 0)
}

run().catch((e) => { console.error(e); process.exitCode = 1; setTimeout(() => process.exit(1), 100) }).finally(() => {
    WACallMediaSession.prototype._startFfmpeg = origStart
    WACallMediaSession.prototype._startFfmpegVideo = origStartVideo
    WACallMediaSession.prototype._stopFfmpegVideo = origStopVideo
})
