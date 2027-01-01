/**
 * ============================================================================
 *  call-tester.js — REAL call tester (dial / answer / group join, audio+video)
 * ============================================================================
 *
 *  Part of @alexainc/baileys-mod. Launches WhatsApp (QR login), then shows an
 *  interactive console menu to exercise the full calling API against the
 *  live network:
 *
 *    1) Dial a number (voice)        dialCall
 *    2) Dial a number (video)        dialVideoCall
 *    3) Wait for incoming call       answerCall / answerVideoCall /
 *                                    joinCall / joinVideoCall (auto)
 *    4) Join group call              joinCall
 *    5) Join group video call        joinVideoCall
 *    6) Hang up current call         hangupCall
 *    0) Exit
 *
 *  RUN:
 *    npm run test:call:real
 *    # or directly:
 *    CALL_MLOWENC=/path/to/mlowenc node examples/call-tester.js
 *
 *  ENV:
 *    CALL_AUDIO=/path/to/song.wav        audio streamed into calls
 *                                         (default: bundled examples/assets/test-audio-30s.wav)
 *    CALL_VIDEO=/path/to/clip.mp4        video streamed on video calls
 *                                         (default: bundled examples/assets/test-video-30s.mp4)
 *    CALL_VIDEO_PRESET=360p              144p|240p|360p|480p|720p|1080p
 *    CALL_MLOWENC=/path/to/mlowenc       MLow encoder binary (recommended)
 *    CALL_TEST_AUTH_DIR=./auth           WA auth dir (default: examples/call_tester_auth)
 *    CALL_TEST_NUMBER=947XXXXXXXX        default target number for menu 1/2
 *    GROUP_JID=1203...@g.us              default group for menu 4/5
 *    CALL_TEST_INPUT_FILE=./input.txt    non-TTY command input file (see below)
 *    CALL_TEST_LOG_FILE=./call-tester.log
 *
 *  INPUT: in a real terminal the menu reads your keystrokes. When stdin is
 *  not a TTY (CI / pipes / sandboxes), append choice lines ("1", "3", ...)
 *  to CALL_TEST_INPUT_FILE and the menu reacts.
 *
 *  REQUIREMENTS (checked at startup — the tester refuses to dial without them):
 *    - ffmpeg: bundled via the ffmpeg-static dependency, or a system `ffmpeg`
 *      on PATH. Without it the audio source is silent.
 *    - mlowenc binary: modern WhatsApp clients negotiate MLow audio; without
 *      the encoder NO audio RTP flows, the relay closes the media leg right
 *      after accept and the call times out with no sound. A prebuilt binary
 *      is BUNDLED at tools/mlowenc/bin/ (auto-detected — nothing to install);
 *      override with CALL_MLOWENC=/path/to/mlowenc. Bypass with CALL_TEST_ALLOW_NO_MLOW=1.
 *
 *  ⚠️  Real calls are placed from your number. Use a throwaway/test account.
 * ============================================================================
 */

'use strict'

const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')
const readline = require('readline')
const P = require('pino')

const {
    default: makeWASocket,
    DisconnectReason,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
} = require('..')   // repo root (lib/index.js)

// ─── config ──────────────────────────────────────────────────────────────────
const AUTH_DIR = process.env.CALL_TEST_AUTH_DIR || path.join(__dirname, 'call_tester_auth')
// bundled, generated (non-copyrighted) 30s test media — used unless overridden
const AUDIO_FILE = process.env.CALL_AUDIO || path.join(__dirname, 'assets', 'test-audio-30s.wav')
const VIDEO_FILE = process.env.CALL_VIDEO || path.join(__dirname, 'assets', 'test-video-30s.mp4')
const VIDEO_PRESET = process.env.CALL_VIDEO_PRESET || '360p'
const DEFAULT_NUMBER = process.env.CALL_TEST_NUMBER || ''
const DEFAULT_GROUP = process.env.GROUP_JID || ''
const INPUT_FILE = process.env.CALL_TEST_INPUT_FILE || path.join(process.cwd(), 'call-tester-input.txt')
const LOG_FILE = process.env.CALL_TEST_LOG_FILE || path.join(process.cwd(), 'call-tester.log')
const RELAY_TIMEOUT = 90000

fs.mkdirSync(AUTH_DIR, { recursive: true })
try { if (!fs.existsSync(INPUT_FILE)) fs.writeFileSync(INPUT_FILE, '') } catch { /* read-only cwd */ }

const logger = P({ level: process.env.LOG_LEVEL || 'info' }, P.destination({ dest: LOG_FILE, sync: true }))
const say = (...a) => { console.log(...a); logger.info(a.join(' ')) }
const sayErr = (...a) => { console.error(...a); logger.error(a.join(' ')) }

/* ─── line input (TTY stdin, or appended lines in INPUT_FILE) ─────────────── */
const lineQueue = []
let lineWaiter = null
function pushLine(line) {
    line = String(line).replace(/\r$/, '')
    if (lineWaiter) { const w = lineWaiter; lineWaiter = null; w(line) }
    else lineQueue.push(line)
}
function nextLine() {
    if (lineQueue.length) return Promise.resolve(lineQueue.shift())
    return new Promise((resolve) => { lineWaiter = resolve })
}
async function ask(prompt) {
    process.stdout.write(prompt)
    return (await nextLine()).trim()
}

if (process.stdin.isTTY) {
    readline.createInterface({ input: process.stdin }).on('line', pushLine)
} else {
    say(`[tester] stdin is not a TTY — reading menu commands from ${INPUT_FILE}`)
    let offset = 0
    try { offset = fs.statSync(INPUT_FILE).size } catch { /* not created yet */ }
    setInterval(() => {
        try {
            const size = fs.statSync(INPUT_FILE).size
            if (size > offset) {
                const fd = fs.openSync(INPUT_FILE, 'r')
                const buf = Buffer.alloc(size - offset)
                fs.readSync(fd, buf, 0, buf.length, offset)
                fs.closeSync(fd)
                offset = size
                for (const l of buf.toString('utf8').split('\n')) if (l.trim() !== '') pushLine(l)
            }
        } catch { /* file momentarily unavailable */ }
    }, 300)
}

/* ─── state ───────────────────────────────────────────────────────────────── */
let sock = null
let waiting = false            // menu 3 active (auto-answer)
let currentCallId = null
let currentFrom = null
let currentIsGroup = false
let session = null
let busy = false               // a dial/join/answer flow is in progress

function watchSession(ses, callId) {
    session = ses
    try {
        ses.on('closed', () => say(`[tester] media session closed callId=${callId} packetsSent=${ses.stats?.packetsSent ?? '?'} (if this was not a hangup: the relay closed the media leg — usually because no audio RTP was flowing; see the [preflight] checks)`))
        ses.on('trackEnd', (info) => say(`[tester] audio track end ${JSON.stringify(info || {})}`))
    } catch { /* diagnostics only */ }
}

async function waitSession(callId, timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        let ses = null
        try { ses = sock?.getCallMediaSession(callId) } catch { /* ignore */ }
        if (ses && ses.connected) return ses
        await new Promise((r) => setTimeout(r, 500))
    }
    return null
}

async function hangupCurrent(reason = 'menu') {
    if (!currentCallId) { say('[tester] no active call to hang up'); return }
    const id = currentCallId
    say(`[tester] hanging up (${reason}) callId=${id}`)
    try { await sock.hangupCall(id, currentIsGroup ? `${id}@call` : currentFrom) }
    catch (e) { sayErr(`[tester] hangup failed: ${e?.message || e}`) }
    currentCallId = null; currentFrom = null; currentIsGroup = false; session = null
    say('[tester] hung up')
}

/* ─── incoming calls (menu 3) ─────────────────────────────────────────────── */
async function handleIncoming(call) {
    const from = call.from || call.chatId || ''
    say(`[tester] CALL EVENT status=${call.status} id=${call.id} from=${from} group=${!!call.isGroup} groupJid=${call.groupJid || ''} video=${!!call.isVideo}`)

    if (currentCallId && call.id === currentCallId && ['terminate', 'reject', 'timeout'].includes(call.status)) {
        say('[tester] remote ended the call')
        currentCallId = null; currentFrom = null; currentIsGroup = false; session = null
        return
    }
    if (call.status !== 'offer') return
    if (!waiting) { say('[tester] incoming offer ignored (not in "wait for call" mode — choose 3)'); return }
    if (busy || currentCallId) { say('[tester] incoming offer ignored (busy / already in a call)'); return }

    busy = true
    try {
        if (call.isGroup) {
            const gjid = call.groupJid || call.chatId
            currentCallId = call.id; currentFrom = gjid; currentIsGroup = true
            say(`[tester] joining group call ${gjid} video=${!!call.isVideo}`)
            const ses = (call.isVideo && VIDEO_FILE)
                ? await sock.joinVideoCall(gjid, AUDIO_FILE, VIDEO_FILE, { callId: call.id, relayTimeoutMs: RELAY_TIMEOUT, videoQuality: { preset: VIDEO_PRESET } })
                : await sock.joinCall(gjid, AUDIO_FILE, { callId: call.id, relayTimeoutMs: RELAY_TIMEOUT })
            if (ses) watchSession(ses, call.id)
            say('[tester] group call connected — streaming. Choose 6 to hang up, 3/0 to stop waiting.')
        } else {
            currentCallId = call.id; currentFrom = from; currentIsGroup = false
            say(`[tester] answering 1:1 call from=${from} video=${!!call.isVideo}`)
            if (call.isVideo && VIDEO_FILE) {
                await sock.answerVideoCall(call.id, from, AUDIO_FILE, VIDEO_FILE, { relayTimeoutMs: RELAY_TIMEOUT, muteTimeoutMs: 20000, videoQuality: { preset: VIDEO_PRESET } })
            } else {
                await sock.answerCall(call.id, from, AUDIO_FILE, { relayTimeoutMs: RELAY_TIMEOUT, muteTimeoutMs: 20000 })
            }
            const ses = await waitSession(call.id)
            if (ses) watchSession(ses, call.id)
            say(`[tester] 1:1 call connected session=${!!ses} — streaming. Choose 6 to hang up.`)
        }
    } catch (e) {
        sayErr(`[tester] failed to answer/join: ${e?.stack || e?.message || e}`)
        currentCallId = null; currentFrom = null; currentIsGroup = false
    } finally { busy = false }
}

/* ─── actions ─────────────────────────────────────────────────────────────── */
async function doDial(video) {
    const number = (await ask(`Enter number (or full JID) for ${video ? 'VIDEO' : 'VOICE'} call${DEFAULT_NUMBER ? ` [${DEFAULT_NUMBER}]` : ''}: `)) || DEFAULT_NUMBER
    if (!number) { say('[tester] cancelled'); return }
    if (video && !fs.existsSync(VIDEO_FILE)) { say(`[tester] video file not found: ${VIDEO_FILE} (set CALL_VIDEO)`); return }
    busy = true
    try {
        say(`[tester] dialling ${number} video=${!!video} ...`)
        const res = video
            ? await sock.dialVideoCall(number, AUDIO_FILE, VIDEO_FILE, { relayTimeoutMs: RELAY_TIMEOUT, videoQuality: { preset: VIDEO_PRESET } })
            : await sock.dialCall(number, AUDIO_FILE, { relayTimeoutMs: RELAY_TIMEOUT })
        currentCallId = res.offer.id
        currentFrom = res.offer.to
        currentIsGroup = false
        if (res.session) watchSession(res.session, res.offer.id)
        say(`[tester] call connected id=${res.offer.id} — streaming audio${video ? ' + video' : ''}. Choose 6 to hang up.`)
    } catch (e) {
        sayErr(`[tester] dial failed: ${e?.message || e}`)
        currentCallId = null; currentFrom = null
    } finally { busy = false }
}

async function doJoinGroup(video) {
    const gjid = (await ask(`Enter group JID${DEFAULT_GROUP ? ` [${DEFAULT_GROUP}]` : ''}: `)) || DEFAULT_GROUP
    if (!gjid) { say('[tester] cancelled'); return }
    if (video && !fs.existsSync(VIDEO_FILE)) { say(`[tester] video file not found: ${VIDEO_FILE} (set CALL_VIDEO)`); return }
    busy = true
    try {
        say(`[tester] joining group call ${gjid} video=${!!video} ...`)
        const ses = video
            ? await sock.joinVideoCall(gjid, AUDIO_FILE, VIDEO_FILE, { relayTimeoutMs: RELAY_TIMEOUT, videoQuality: { preset: VIDEO_PRESET } })
            : await sock.joinCall(gjid, AUDIO_FILE, { relayTimeoutMs: RELAY_TIMEOUT })
        currentCallId = ses?.callId || null
        currentFrom = gjid
        currentIsGroup = true
        if (ses) watchSession(ses, currentCallId)
        say(`[tester] group call joined id=${currentCallId} — streaming. Choose 6 to hang up.`)
    } catch (e) {
        sayErr(`[tester] group join failed: ${e?.message || e}`)
        currentCallId = null
    } finally { busy = false }
}

/* ─── menu loop ───────────────────────────────────────────────────────────── */
function showMenu() {
    say('')
    say('================ REAL CALL TESTER ================')
    say(' 1) Dial a number (voice)')
    say(' 2) Dial a number (video)')
    say(` 3) Wait for incoming call   ${waiting ? '(ACTIVE — auto-answer on)' : ''}`)
    say(' 4) Join group call')
    say(' 5) Join group video call')
    say(` 6) Hang up current call     ${currentCallId ? `(in call: ${currentCallId})` : '(no active call)'}`)
    say(' 0) Exit')
    say('==================================================')
}

async function menuLoop() {
    for (;;) {
        showMenu()
        const choice = await ask('Choose [0-6]: ')
        try {
            switch (choice) {
                case '1':
                    if (currentCallId) { say('[tester] already in a call — hang up first (6)'); break }
                    await doDial(false); break
                case '2':
                    if (currentCallId) { say('[tester] already in a call — hang up first (6)'); break }
                    await doDial(true); break
                case '3':
                    waiting = !waiting
                    say(waiting
                        ? '[tester] WAIT mode ON — call this number (or start a group call) and it answers/joins automatically. Choose 3 again to stop.'
                        : '[tester] WAIT mode OFF')
                    break
                case '4':
                    if (currentCallId) { say('[tester] already in a call — hang up first (6)'); break }
                    await doJoinGroup(false); break
                case '5':
                    if (currentCallId) { say('[tester] already in a call — hang up first (6)'); break }
                    await doJoinGroup(true); break
                case '6':
                    await hangupCurrent('menu-6'); break
                case '0':
                    if (waiting) { waiting = false; say('[tester] WAIT mode OFF (still running)'); break }
                    say('[tester] exiting — bye!')
                    try { await hangupCurrent('exit') } catch { /* ignore */ }
                    try { sock?.end() } catch { /* ignore */ }
                    setTimeout(() => process.exit(0), 500)
                    return
                case '':
                    break
                default:
                    say(`[tester] unknown choice "${choice}" — pick 0-6`)
            }
        } catch (e) {
            sayErr(`[tester] action failed: ${e?.stack || e?.message || e}`)
        }
    }
}

/* ─── boot / QR login ─────────────────────────────────────────────────────── */
async function start() {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
    let version
    try { version = (await fetchLatestBaileysVersion()).version } catch { /* use bundled default */ }

    sock = makeWASocket({
        ...(version ? { version } : {}),
        logger: logger.child({ name: 'call-tester' }),
        printQRInTerminal: true,
        auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
        browser: ['Call Tester', 'Chrome', '1.0.0'],
    })

    sock.ev.on('creds.update', saveCreds)
    sock.ev.on('call', async (calls) => {
        for (const c of calls || []) await handleIncoming(c).catch((e) => sayErr(`[tester] call handler failed: ${e?.message || e}`))
    })
    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update || {}
        if (qr) say('[tester] scan the QR code above with WhatsApp → Linked devices')
        if (connection === 'open') {
            const me = sock.authState?.creds?.me || {}
            say(`[tester] LOGIN OK id=${me.id || ''} lid=${me.lid || ''}`)
            say(`[tester] audio=${AUDIO_FILE} video=${VIDEO_FILE} preset=${VIDEO_PRESET}`)
            menuLoop().catch((e) => sayErr(`[tester] menu loop crashed: ${e?.stack || e?.message || e}`))
        }
        if (connection === 'close') {
            const code = lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error?.statusCode
            say(`[tester] connection closed code=${code} msg=${lastDisconnect?.error?.message || ''}`)
            if (code === DisconnectReason.loggedOut) { say('[tester] logged out — delete the auth dir and rescan'); process.exit(1) }
        }
    })

    say(`[tester] starting... authDir=${AUTH_DIR} (scan QR if prompted)`)
}

/* ─── preflight: fail LOUDLY before dialing if the media toolchain is missing.
   (Missing ffmpeg/mlowenc = silent call: no RTP -> relay drops the leg on
   accept -> server timeout. We'd rather stop here than waste a call.) ─── */
function preflight() {
    let problems = 0

    // ffmpeg — same resolution order as lib/Utils/call-media.js
    let ff = null
    try { ff = require('ffmpeg-static') } catch { /* not installed */ }
    if (!ff) {
        const probe = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' })
        if (!probe.error) ff = 'ffmpeg (PATH)'
    }
    if (ff) say(`[preflight] ffmpeg OK (${ff})`)
    else { problems++; sayErr('[preflight] ERROR: no ffmpeg found. Run `npm install` (ffmpeg-static is a dependency) or install ffmpeg on PATH.') }

    // mlowenc — required for MLow-negotiating peers (all modern WA clients).
    // Resolution mirrors lib/Utils/call-media.js: env → bundled → PATH.
    const exeName = process.platform === 'win32' ? 'mlowenc.exe' : 'mlowenc'
    const platName = process.platform === 'win32' ? 'windows' : process.platform
    const archName = process.arch === 'x64' ? 'amd64' : process.arch
    const bundledCandidates = [
        path.join(__dirname, '..', 'tools', 'mlowenc', 'bin', `${platName}-${archName}`, exeName),
        path.join(__dirname, '..', 'tools', 'mlowenc', 'bin', exeName),
    ]
    const bundledBin = bundledCandidates.find((p) => fs.existsSync(p))
    let mlowDesc = null
    if (process.env.CALL_MLOWENC && fs.existsSync(process.env.CALL_MLOWENC)) mlowDesc = `${process.env.CALL_MLOWENC} (CALL_MLOWENC)`
    else if (bundledBin) mlowDesc = `${bundledBin} (bundled)`
    else if (!spawnSync('mlowenc', [], { encoding: 'utf8' }).error) mlowDesc = 'mlowenc (PATH)'
    if (mlowDesc) {
        say(`[preflight] mlowenc OK (${mlowDesc})`)
    } else if (process.env.CALL_TEST_ALLOW_NO_MLOW === '1') {
        sayErr('[preflight] WARNING: mlowenc NOT found — MLow calls will carry NO audio (only proceed if your peer does not negotiate MLow).')
    } else {
        problems++
        sayErr('[preflight] ERROR: mlowenc encoder not found (env, bundled tools/mlowenc/bin, and PATH all missed).')
        sayErr('[preflight] The repo bundles prebuilt binaries — if they are missing, re-clone/pull. Or rebuild: cd tools/mlowenc && ./build.sh (build.ps1 on Windows).')
        sayErr('[preflight] Or set CALL_TEST_ALLOW_NO_MLOW=1 to continue anyway — signaling-only test.')
    }

    if (problems) {
        sayErr('[preflight] aborting before connecting — fix the above and re-run.')
        process.exit(2)
    }
}
preflight()

process.on('unhandledRejection', (e) => sayErr(`[tester] unhandledRejection ${e?.stack || e?.message || e}`))
process.on('uncaughtException', (e) => sayErr(`[tester] uncaughtException ${e?.stack || e?.message || e}`))

start().catch((e) => { sayErr(`[tester] fatal ${e?.stack || e?.message || e}`); process.exit(1) })
