/**
 * Verifies the WhatsApp Web version code bundled with this fork:
 *   - lib/Defaults/baileys-version.json matches official Baileys 7.4.0
 *     ([2, 3000, 1060740457], released 2026-12-31)
 *   - DEFAULT_CONNECTION_CONFIG.version uses the bundled value
 *   - fetchLatestBaileysVersion() fetches from official upstream
 *     (WhiskeySockets/Baileys), not a third-party fork
 * Live network checks run only with CHECK_LIVE_VERSION=1.
 * Run: node tests/whatsapp-version.test.cjs
 */
'use strict'
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const EXPECTED = [2, 3000, 1060740457]

async function run() {
    // 1. bundled version code
    const bundled = JSON.parse(
        fs.readFileSync(path.join(__dirname, '..', 'lib', 'Defaults', 'baileys-version.json'), 'utf8')
    ).version
    assert.deepStrictEqual(bundled, EXPECTED, `bundled WA version ${bundled} != official ${EXPECTED}`)
    console.log('  ok 1: bundled version code matches official Baileys 7.4.0')

    // 2. default connection config uses the bundled value
    const { DEFAULT_CONNECTION_CONFIG } = require('../lib/Defaults/connection')
    assert.deepStrictEqual([...DEFAULT_CONNECTION_CONFIG.version], EXPECTED)
    console.log('  ok 2: DEFAULT_CONNECTION_CONFIG.version = bundled code')

    // 3. fetchLatestBaileysVersion source points at official upstream
    const genericsSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'Utils', 'generics.js'), 'utf8')
    assert.ok(
        genericsSrc.includes('https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/baileys-version.json'),
        'fetchLatestBaileysVersion must fetch official WhiskeySockets version JSON'
    )
    assert.ok(!genericsSrc.includes('raw.githubusercontent.com/Itsukichann/Baileys'), 'version fetch must not use third-party fork')
    console.log('  ok 3: fetchLatestBaileysVersion -> official upstream')

    // 4. optional live checks (network)
    if (process.env.CHECK_LIVE_VERSION === '1') {
        const { fetchLatestBaileysVersion, fetchLatestWaWebVersion } = require('../lib/Utils/generics')
        const a = await fetchLatestBaileysVersion()
        assert.strictEqual(a.isLatest, true, `fetchLatestBaileysVersion not latest: ${JSON.stringify(a)}`)
        assert.ok(a.version[2] >= EXPECTED[2], `upstream version ${a.version} behind bundled`)
        console.log(`  ok 4a: live fetchLatestBaileysVersion = ${a.version.join('.')}`)
        const b = await fetchLatestWaWebVersion()
        assert.strictEqual(b.isLatest, true, `fetchLatestWaWebVersion not latest: ${JSON.stringify(b)}`)
        assert.strictEqual(b.version[0], 2)
        assert.strictEqual(b.version[1], 3000)
        assert.ok(b.version[2] >= EXPECTED[2], `live WA Web version ${b.version} behind bundled`)
        console.log(`  ok 4b: live fetchLatestWaWebVersion = ${b.version.join('.')}`)
    } else {
        console.log('  -- 4: live checks skipped (set CHECK_LIVE_VERSION=1)')
    }

    console.log('whatsapp-version: passed')
}

run().catch((e) => { console.error(e); process.exit(1) })
