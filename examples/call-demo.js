/**
 * ============================================================================
 *  call-demo.js — interactive call test bot (voice + video + group)
 * ============================================================================
 *
 *  Part of @alexainc/baileys-mod — demonstrates the full calling API:
 *    dialCall / dialVideoCall / answerCall / answerVideoCall /
 *    joinCall / joinVideoCall / hangupCall
 *
 *  WHAT THIS DOES:
 *    - Connects to WhatsApp (QR in terminal, or pairing code with --pairing)
 *    - Incoming 1:1 calls  -> auto-answers (voice or video)
 *    - Incoming group calls -> auto-joins (audio or video)
 *    - Streams an audio file (and a video file on video calls) into the call
 *    - Places outgoing calls from WhatsApp text commands sent TO this bot
 *
 *  RUN:
 *    node examples/call-demo.js
 *    WA_NUMBER=94XXXXXXXXX node examples/call-demo.js --pairing   # pairing code
 *
 *  ENV:
 *    CALL_AUDIO=/path/to/song.wav        audio streamed into every call
 *    CALL_VIDEO=/path/to/clip.mp4        video streamed on video calls
 *    CALL_VIDEO_PRESET=360p              144p|240p|360p|480p|720p|1080p (default 360p)
 *    CALL_MLOWENC=/path/to/mlowenc       MLow encoder binary (recommended)
 *
 *  TEXT COMMANDS (send to this bot's number from any account):
 *    !call <number>        place voice call
 *    !vcall <number>       place video call
 *    !gcall <groupJid>     join group voice call
 *    !gvcall <groupJid>    join group video call
 *    !reject               reject the pending incoming call
 *    !hangup               hang up the active call
 *    !status               show call state
 *
 *  ⚠️  Automating calls can get a number banned. Use a throwaway number.
 * ============================================================================
 */

'use strict'

const path = require('path')
const P = require('pino')
const { Boom } = require('@hapi/boom')

const {
    default: makeWASocket,
    DisconnectReason,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
} = require('..')   // repo root (lib/index.js)

// ─── config ──────────────────────────────────────────────────────────────────
const ARGS = new Set(process.argv.slice(2))
const USE_PAIRING = ARGS.has('--pairing')
const WA_NUMBER = process.env.WA_NUMBER || ''
const AUTO_ANSWER = !ARGS.has('--no-auto-answer')
const AUDIO_FILE = process.env.CALL_AUDIO || undefined
const VIDEO_FILE = process.env.CALL_VIDEO || undefined
const VIDEO_PRESET = process.env.CALL_VIDEO_PRESET || '360p'
const AUTH_DIR = path.join(__dirname, 'call_demo_auth')

const logger = P({ level: process.env.LOG_LEVEL || 'info' })

// ─── runtime state ───────────────────────────────────────────────────────────
const pendingCalls = new Map()   // callId -> incoming call object (ringing)
const activeCalls = new Map()    // callId -> { id, from, isGroup, isVideo }

function logCall(label, call) {
    const ts = new Date().toISOString()
    logger.info(
        `[${ts}] *** CALL ${label} ***\n` +
        `  id:     ${call.id}\n` +
        `  from:   ${call.from || call.chatId}\n` +
        `  status: ${call.status}\n` +
        `  video:  ${call.isVideo ? 'yes' : 'no'}\n` +
        `  group:  ${call.isGroup ? 'yes' : ''}${call.groupJid || ''}`
    )
}

function watchSession(session, callId) {
    if (!session) return
    session.on('rtp', () => process.stdout.write('.'))
    session.on('closed', () => console.log(`\n[MEDIA] Session closed for ${callId}`))
    session.on('trackEnd', (info) => console.log(`\n[MEDIA] Track ended: ${JSON.stringify(info || {})}`))
}

async function waitSession(sock, callId, timeoutMs = 90000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        const ses = sock.getCallMediaSession(callId)
        if (ses && ses.connected) return ses
        await new Promise((r) => setTimeout(r, 500))
    }
    return null
}

// ─── answer / join helpers (new one-shot API) ────────────────────────────────
async function answerIncoming(sock, call) {
    const from = call.chatId || call.from
    pendingCalls.delete(call.id)
    try {
        if (call.isGroup) {
            const groupJid = call.groupJid || from
            console.log(`\n[JOIN GROUP] ${groupJid} video=${!!call.isVideo}`)
            const session = call.isVideo && VIDEO_FILE
                ? await sock.joinVideoCall(groupJid, AUDIO_FILE, VIDEO_FILE, { callId: call.id, videoQuality: { preset: VIDEO_PRESET } })
                : await sock.joinCall(groupJid, AUDIO_FILE, { callId: call.id })
            activeCalls.set(call.id, { id: call.id, from: groupJid, isGroup: true, isVideo: !!call.isVideo })
            watchSession(session, call.id)
            console.log(`✅  Joined group call ${call.id} — streaming ${AUDIO_FILE || '(silence)'}`)
        } else {
            console.log(`\n[ANSWER] ${call.id} from=${from} video=${!!call.isVideo}`)
            if (call.isVideo && VIDEO_FILE) {
                await sock.answerVideoCall(call.id, from, AUDIO_FILE, VIDEO_FILE, { videoQuality: { preset: VIDEO_PRESET } })
            } else {
                await sock.answerCall(call.id, from, AUDIO_FILE)
            }
            activeCalls.set(call.id, { id: call.id, from, isGroup: false, isVideo: !!call.isVideo })
            // acceptCall is deferred to the caller's mute_v2 — wait for the media session
            const session = await waitSession(sock, call.id)
            watchSession(session, call.id)
            console.log(`✅  Call connected (${call.id}) session=${!!session} — streaming ${AUDIO_FILE || '(silence)'}`)
        }
    } catch (e) {
        console.error('[ANSWER ERROR]', e.message)
        logger.error(e, 'answerIncoming failed')
        activeCalls.delete(call.id)
    }
}

async function start() {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
    const { version, isLatest } = await fetchLatestBaileysVersion()
    logger.info({ version, isLatest }, 'WA version')

    const sock = makeWASocket({
        version,
        logger: logger.child({ name: 'sock' }),
        printQRInTerminal: !USE_PAIRING,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        browser: ['CallDemoBot', 'Chrome', '1.0.0'],
    })

    // ── pairing code path ──────────────────────────────────────────────────
    if (USE_PAIRING && !sock.authState.creds.registered) {
        if (!WA_NUMBER) {
            logger.error('Set WA_NUMBER=<number> for --pairing mode')
            process.exit(1)
        }
        setTimeout(async () => {
            const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
            let pairingCode = ''
            for (let i = 0; i < 8; i++) pairingCode += chars.charAt(Math.floor(Math.random() * chars.length))
            const code = await sock.requestPairingCode(WA_NUMBER, pairingCode)
            const formattedCode = code.match(/.{1,4}/g)?.join('-') || code
            console.log('\n╔══════════════════════════════╗')
            console.log('║  PAIRING CODE: ' + formattedCode.padEnd(11) + '   ║')
            console.log('╚══════════════════════════════╝\n')
            console.log('Enter this code in WhatsApp → Linked Devices → Link a Device\n')
        }, 3000)
    }

    sock.ev.on('creds.update', saveCreds)

    // ── connection status ──────────────────────────────────────────────────
    sock.ev.on('connection.update', (u) => {
        const { connection, lastDisconnect, qr } = u
        if (qr) console.log('\n✅  Scan the QR code above with WhatsApp to link your account.\n')
        if (connection === 'open') {
            const me = sock.authState.creds.me
            console.log('\n╔════════════════════════════════════════╗')
            console.log('║  ✅  CONNECTED TO WHATSAPP              ║')
            console.log(`║  Number: ${(me?.id || '').split(':')[0].padEnd(30)}║`)
            console.log('╠════════════════════════════════════════╣')
            console.log('║  CALL COMMANDS (send to this bot):     ║')
            console.log('║  !call <number>     — voice call       ║')
            console.log('║  !vcall <number>    — video call       ║')
            console.log('║  !gcall <groupJid>  — join group call  ║')
            console.log('║  !gvcall <groupJid> — join group video ║')
            console.log('║  !reject            — reject pending   ║')
            console.log('║  !hangup            — hang up          ║')
            console.log('║  !status            — show call state  ║')
            console.log('╚════════════════════════════════════════╝\n')
            console.log(`↓  audio=${AUDIO_FILE || '(none)'} video=${VIDEO_FILE || '(none)'}\n`)
        }
        if (connection === 'close') {
            const code = new Boom(lastDisconnect?.error)?.output?.statusCode
            logger.warn({ code }, 'Connection closed')
            if (code !== DisconnectReason.loggedOut) {
                logger.info('Reconnecting in 3 s...')
                setTimeout(start, 3000)
            } else {
                logger.error('Logged out — delete call_demo_auth/ and restart to re-login')
                process.exit(1)
            }
        }
    })

    // ─────────────────────────────────────────────────────────────────────────
    //  CALL EVENT HANDLER — answer 1:1, join group calls
    // ─────────────────────────────────────────────────────────────────────────
    sock.ev.on('call', async (calls) => {
        for (const call of calls) {
            logCall(call.status.toUpperCase(), call)

            if (call.status === 'offer') {
                if (pendingCalls.has(call.id) || activeCalls.has(call.id)) {
                    console.log(`\n[SKIP] Duplicate offer for ${call.id} — already handled\n`)
                    continue
                }
                pendingCalls.set(call.id, call)
                if (AUTO_ANSWER) {
                    console.log(`\n[AUTO-ANSWER] Answering ${call.id} in 1 s...\n`)
                    setTimeout(() => answerIncoming(sock, call), 1000)
                } else {
                    console.log(`\n[INCOMING CALL] Use !reject to reject or !status to check\n`)
                }
                continue
            }

            if (call.status === 'accept') {
                console.log(`\n✅  Remote side accepted call ${call.id}`)
                continue
            }

            if (['terminate', 'reject', 'timeout'].includes(call.status)) {
                const wasActive = activeCalls.has(call.id)
                pendingCalls.delete(call.id)
                activeCalls.delete(call.id)
                if (wasActive) {
                    await sock.hangupCall(call.id, call.from || call.chatId).catch(() => {})
                }
                console.log(`\n📵  Call ${call.id} ended (${call.status})\n`)
            }
        }
    })

    // ─────────────────────────────────────────────────────────────────────────
    //  TEXT COMMAND HANDLER (send messages TO THIS BOT from any account)
    // ─────────────────────────────────────────────────────────────────────────
    sock.ev.on('messages.upsert', async ({ messages }) => {
        for (const m of messages) {
            if (!m.message || m.key.fromMe) continue
            const text = m.message.conversation || m.message.extendedTextMessage?.text || ''
            if (!text.startsWith('!')) continue

            const [cmd, ...rest] = text.trim().split(/\s+/)
            const arg = rest.join('').trim()
            const jid = m.key.remoteJid
            const reply = (t) => sock.sendMessage(jid, { text: t }, { quoted: m })

            try {
                switch (cmd.toLowerCase()) {
                    case '!call':
                    case '!vcall': {
                        if (!arg) { await reply(`Usage: ${cmd.toLowerCase()} <number>  (digits only, no spaces)`); break }
                        const isVideo = cmd.toLowerCase() === '!vcall'
                        if (isVideo && !VIDEO_FILE) { await reply('⚠️ Set CALL_VIDEO=/path/to/video.mp4 first'); break }
                        await reply(`📞 Placing ${isVideo ? 'video ' : ''}call to ${arg}…`)
                        const res = isVideo
                            ? await sock.dialVideoCall(arg, AUDIO_FILE, VIDEO_FILE, { videoQuality: { preset: VIDEO_PRESET } })
                            : await sock.dialCall(arg, AUDIO_FILE)
                        activeCalls.set(res.offer.id, { id: res.offer.id, from: res.offer.to, isGroup: false, isVideo })
                        watchSession(res.session, res.offer.id)
                        console.log(`\n[OUTGOING ${isVideo ? 'VIDEO ' : ''}CALL] callId=${res.offer.id} to=${res.offer.to}\n`)
                        await reply(`✅ Call connected + streaming. callId: ${res.offer.id}`)
                        break
                    }
                    case '!gcall':
                    case '!gvcall': {
                        if (!arg) { await reply(`Usage: ${cmd.toLowerCase()} <groupJid@g.us>`); break }
                        const isVideo = cmd.toLowerCase() === '!gvcall'
                        if (isVideo && !VIDEO_FILE) { await reply('⚠️ Set CALL_VIDEO=/path/to/video.mp4 first'); break }
                        await reply(`👥 Joining group ${isVideo ? 'video ' : ''}call ${arg}…`)
                        const session = isVideo
                            ? await sock.joinVideoCall(arg, AUDIO_FILE, VIDEO_FILE, { videoQuality: { preset: VIDEO_PRESET } })
                            : await sock.joinCall(arg, AUDIO_FILE)
                        activeCalls.set(session.callId, { id: session.callId, from: arg, isGroup: true, isVideo })
                        watchSession(session, session.callId)
                        await reply(`✅ Joined group call. callId: ${session.callId}`)
                        break
                    }
                    case '!reject': {
                        const pending = pendingCalls.values().next().value
                        if (!pending) { await reply('No pending call to reject'); break }
                        await sock.rejectCall(pending.id, pending.chatId || pending.from)
                        pendingCalls.delete(pending.id)
                        await reply('📵 Call rejected')
                        break
                    }
                    case '!hangup': {
                        const current = activeCalls.values().next().value
                        if (!current) { await reply('No active call to hang up'); break }
                        await sock.hangupCall(current.id, current.isGroup ? `${current.id}@call` : current.from)
                        activeCalls.delete(current.id)
                        pendingCalls.delete(current.id)
                        await reply('📵 Hung up')
                        break
                    }
                    case '!status': {
                        const pending = [...pendingCalls.values()].map(c => `⏳ PENDING  ${c.id.substring(0, 12)} from=${c.from || c.chatId} video=${!!c.isVideo}`).join('\n') || '(none)'
                        const active = [...activeCalls.values()].map(c => `✅ ACTIVE   ${c.id.substring(0, 12)} group=${c.isGroup} video=${c.isVideo}`).join('\n') || '(none)'
                        await reply(`📊 Call Status\nPending:\n${pending}\nActive:\n${active}`)
                        break
                    }
                    default:
                        break
                }
            } catch (err) {
                logger.error(err, 'command error')
                await reply('⚠️ ' + (err.message || 'error'))
            }
        }
    })

    return sock
}

// ─── entry point ─────────────────────────────────────────────────────────────
start().catch((e) => { logger.error(e, 'fatal'); process.exit(1) })
