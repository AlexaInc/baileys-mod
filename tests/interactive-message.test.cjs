/**
 * Verifies legacy interactiveButtons generation for strict clients (iOS):
 * header media must set hasMediaAttachment (iOS drops the whole message
 * otherwise) and single_select rows are normalized (header/description
 * default ''). Regression: alexa-v3 .menu was invisible on iPhone while
 * rendering on Android.
 * Run: node tests/interactive-message.test.cjs
 */
'use strict'
const assert = require('assert')
const { generateWAMessageContent, normalizeInteractiveButtons, splitSingleSelectInteractive, translateSingleSelectToList, planSingleSelectPerDevice, planQrUrlExtras, planQrCombos } = require('../lib/Utils/messages')
const { mirrorListResponseAsSingleSelect } = require('../lib/Utils/decode-wa-message')
const WAProto = require('../WAProto').proto

const silentLogger = { info() {}, warn() {}, debug() {}, trace() {}, error() {}, level: 'silent', child() { return silentLogger } }
const options = {
    logger: silentLogger,
    upload: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/test', directPath: '/testdirect' }),
    jid: '12345@s.whatsapp.net',
    userJid: '12345:1@s.whatsapp.net',
}
const IMG = Buffer.alloc(2048, 9)
const buttons = () => ([
    {
        name: 'single_select',
        buttonParamsJson: JSON.stringify({
            title: 'Select a menu to open',
            sections: [{
                title: 'select a Menu',
                rows: [
                    { title: 'Main', id: '.menu_util' },
                    { header: ' ', title: 'Owners', id: '.menu_owner', description: 'owner cmds' },
                ],
            }],
        }),
    },
    { name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'Open Web Panel', url: 'https://example.com/' }) },
])

async function run() {
    const b = buttons()
    // 1. image + caption + footer + buttons (the .menu shape)
    let m = await generateWAMessageContent(
        { image: IMG, caption: 'MENU TEXT', footer: 'Powered by HANSAKA', interactiveButtons: b },
        options
    )
    let im = m.interactiveMessage
    assert.ok(im, 'interactiveMessage present')
    assert.strictEqual(im.header.hasMediaAttachment, true, 'image header must set hasMediaAttachment (iOS strictness)')
    assert.ok(im.header.imageMessage, 'header carries imageMessage')
    assert.strictEqual(im.body.text, 'MENU TEXT')
    assert.strictEqual(im.footer.text, 'Powered by HANSAKA')
    const rows = JSON.parse(im.nativeFlowMessage.buttons[0].buttonParamsJson).sections[0].rows
    assert.strictEqual(rows[0].header, '', 'missing row header normalized to empty string')
    assert.strictEqual(rows[0].description, '', 'missing row description normalized to empty string')
    assert.strictEqual(rows[1].header, ' ', 'existing row header preserved')
    assert.strictEqual(rows[1].description, 'owner cmds', 'existing row description preserved')
    assert.strictEqual(im.nativeFlowMessage.buttons[1].buttonParamsJson, b[1].buttonParamsJson, 'cta_url params untouched')
    // wire round-trip: what the client actually receives
    const wire = WAProto.Message.decode(WAProto.Message.encode({ interactiveMessage: im }).finish())
    assert.strictEqual(wire.interactiveMessage.header.hasMediaAttachment, true, 'wire hasMediaAttachment true')
    assert.strictEqual(im.nativeFlowMessage.messageVersion, 1, 'nativeFlow messageVersion set (WA Web placeholder otherwise)')
    assert.strictEqual(wire.interactiveMessage.nativeFlowMessage.messageVersion, 1, 'wire messageVersion 1')
    assert.ok(wire.interactiveMessage.header.imageMessage, 'wire header image present')

    // 2. video header media flagged the same way
    m = await generateWAMessageContent(
        { video: Buffer.alloc(4096, 3), caption: 'MENU TEXT', interactiveButtons: buttons() },
        options
    )
    assert.ok(m.interactiveMessage.header.videoMessage, 'header carries videoMessage')
    assert.strictEqual(m.interactiveMessage.header.hasMediaAttachment, true)

    // 3. explicit hasMediaAttachment:false still wins over derivation
    m = await generateWAMessageContent(
        { image: IMG, caption: 'MENU TEXT', hasMediaAttachment: false, interactiveButtons: buttons() },
        options
    )
    assert.strictEqual(m.interactiveMessage.header.hasMediaAttachment, false, 'explicit user flag wins')

    // 4. title + image: media copied into header and flagged
    m = await generateWAMessageContent(
        { image: IMG, title: 'TITLE', caption: 'MENU TEXT', interactiveButtons: buttons() },
        options
    )
    assert.strictEqual(m.interactiveMessage.header.title, 'TITLE')
    assert.ok(m.interactiveMessage.header.imageMessage, 'title branch carries image')
    assert.strictEqual(m.interactiveMessage.header.hasMediaAttachment, true)

    // 5. normalize helper passthroughs
    assert.strictEqual(normalizeInteractiveButtons('nope'), 'nope', 'non-array passthrough')
    const bad = [{ name: 'single_select', buttonParamsJson: '{bad json' }]
    assert.strictEqual(normalizeInteractiveButtons(bad)[0].buttonParamsJson, '{bad json', 'malformed JSON untouched')

    // 6. carousel: messageVersion on carousel + card native flows (Web placeholder otherwise)
    m = await generateWAMessageContent(
        { text: 'carousel intro', cards: [{ image: IMG, body: 'card body', footer: 'card footer', buttons: [{ name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'Open', url: 'https://example.com/' }) }] }] },
        options
    )
    assert.strictEqual(m.interactiveMessage.carouselMessage.messageVersion, 1, 'carousel messageVersion 1')
    assert.strictEqual(m.interactiveMessage.carouselMessage.cards[0].nativeFlowMessage.messageVersion, 1, 'card nativeFlow messageVersion 1')
    assert.strictEqual(m.interactiveMessage.carouselMessage.cards[0].header.hasMediaAttachment, true, 'card header flagged')

    // 7. sections/list payload must emit a CLEAN listMessage only: the text
    // branch sets extendedTextMessage first, and a dual-content proto
    // (extendedTextMessage + listMessage) placeholders on WA Web.
    m = await generateWAMessageContent(
        { title: 'ALEXA MENU', buttonText: 'Open menu', footer: 'Powered by HANSAKA', text: '*T4* pick below.', sections: [{ title: 'select a Menu', rows: [{ title: 'Main', description: 'main menu', rowId: '.menu_util' }] }] },
        { ...options, getUrlInfo: async () => undefined }
    )
    assert.deepStrictEqual(Object.keys(m), ['listMessage'], 'list payload emits listMessage only (no dual extendedTextMessage)')
    const wireList = WAProto.Message.decode(WAProto.Message.encode(m).finish())
    assert.ok(wireList.listMessage, 'wire listMessage present')
    assert.ok(!wireList.extendedTextMessage, 'wire has no extendedTextMessage alongside list')
    assert.strictEqual(wireList.listMessage.description, '*T4* pick below.', 'list description carries text')
    assert.strictEqual(Number(wireList.listMessage.listType), WAProto.Message.ListMessage.ListType.SINGLE_SELECT, 'listType SINGLE_SELECT on wire')

    // 8. single_select -> single listMessage translation (bot payload unchanged):
    // body (caption + CTA link lines), footer, buttonText and rows carried over;
    // generated payload is a clean listMessage; tap mirror restores paramsJson.id.
    const listContent = translateSingleSelectToList({ image: IMG, caption: 'MENU TEXT', footer: 'Powered by HANSAKA', interactiveButtons: buttons() })
    assert.ok(listContent, 'translation applies to single_select payload')
    assert.strictEqual(listContent.buttonText, 'Select a menu to open', 'list buttonText = single_select title')
    assert.strictEqual(listContent.footer, 'Powered by HANSAKA', 'footer carried over')
    assert.ok(listContent.text.includes('MENU TEXT'), 'caption carried into list description')
    assert.ok(listContent.text.includes('Open Web Panel: https://example.com/'), 'cta_url button appended as link line')
    assert.strictEqual(listContent.sections[0].rows.length, 2, 'list rows carried over')
    assert.strictEqual(listContent.sections[0].rows[0].rowId, '.menu_util', 'row id mapped to rowId')
    assert.strictEqual(listContent.sections[0].rows[1].description, 'owner cmds', 'row description carried over')
    assert.strictEqual(translateSingleSelectToList({ text: 'hi' }), null, 'no interactiveButtons -> no translation')
    assert.strictEqual(translateSingleSelectToList({ interactiveButtons: [{ name: 'cta_url', buttonParamsJson: '{}' }] }), null, 'no single_select -> no translation')
    const alias = splitSingleSelectInteractive({ caption: 'MENU TEXT', interactiveButtons: buttons() })
    assert.ok(alias && alias.listContent && alias.restContent === null, 'split alias returns single listContent, no rest split')
    // per-device plan (current send path): rest keeps CTA buttons as buttons
    const plan = planSingleSelectPerDevice({ image: IMG, caption: 'MENU TEXT', footer: 'Powered by HANSAKA', interactiveButtons: buttons() })
    assert.ok(plan, 'per-device plan applies')
    assert.strictEqual(plan.restContent.interactiveButtons.length, 1, 'plan rest keeps only cta_url as a real button')
    assert.strictEqual(plan.restContent.interactiveButtons[0].name, 'cta_url', 'plan rest button is cta_url')
    assert.strictEqual(plan.restContent.caption, 'MENU TEXT', 'plan rest keeps caption')
    assert.strictEqual(plan.buttonText, 'Select a menu to open', 'plan Send2 buttonText')
    assert.strictEqual(plan.sections[0].rows[0].rowId, '.menu_util', 'plan Send2 rows carried over')
    assert.strictEqual(planSingleSelectPerDevice({ text: 'hi' }), null, 'plan: no interactiveButtons -> null')
    assert.strictEqual(planSingleSelectPerDevice({ interactiveButtons: [{ name: 'cta_url', buttonParamsJson: '{}' }] }), null, 'plan: no single_select -> null')
    const qrBtn = (t, id) => ({ name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: t, id }) })
    const urlBtn = (t, url) => ({ name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: t, url }) })
    const qrPlan = planQrUrlExtras({ image: IMG, caption: 'MENU', footer: 'Powered by HANSAKA', interactiveButtons: [qrBtn('Main', '.menu_util'), qrBtn('Owners', '.menu_owner'), urlBtn('Panel', 'https://example.com'), urlBtn('Explore', 'https://example.org')] })
    assert.ok(qrPlan, 'qrplan: QR+URL -> plan')
    assert.strictEqual(qrPlan.sections[0].rows.length, 2, 'qrplan: 2 QR rows')
    assert.strictEqual(qrPlan.sections[0].rows[0].rowId, '.menu_util', 'qrplan: row id carries QR id')
    assert.strictEqual(qrPlan.urlButtons.length, 2, 'qrplan: 2 url buttons')
    assert.strictEqual(planQrUrlExtras({ interactiveButtons: [qrBtn('Main', '.menu_util')] }), null, 'qrplan: QR only -> null')
    assert.strictEqual(planQrUrlExtras({ interactiveButtons: [urlBtn('Panel', 'https://example.com')] }), null, 'qrplan: URL only -> null')
    assert.strictEqual(planQrUrlExtras({ interactiveButtons: [qrBtn('Main', '.menu_util'), { name: 'single_select', buttonParamsJson: '{}' }, urlBtn('Panel', 'https://example.com')] }), null, 'qrplan: single_select present -> null (SS flow owns it)')
    assert.strictEqual(planQrUrlExtras({ text: 'hi' }), null, 'qrplan: no interactiveButtons -> null')
    const ssComboBtn = (rows) => ({ name: 'single_select', buttonParamsJson: JSON.stringify({ title: 'Select menu', sections: [{ title: 'Menu', rows }] }) })
    const ssRows = [{ title: 'Main', id: '.menu_util' }, { title: 'Owners', id: '.menu_owner' }]
    const triplePlan = planQrCombos({ interactiveButtons: [ssComboBtn(ssRows), qrBtn('Main', '.menu_util'), urlBtn('Panel', 'https://example.com')] })
    assert.ok(triplePlan, 'combo: SS+QR+URL -> plan')
    assert.strictEqual(triplePlan.kind, 'triple', 'combo: triple kind')
    assert.strictEqual(triplePlan.sections[0].rows.length, 2, 'combo: SS rows carried')
    assert.strictEqual(planQrCombos({ interactiveButtons: [ssComboBtn(ssRows), qrBtn('Main', '.menu_util')] })?.kind, 'qr_ss', 'combo: SS+QR -> qr_ss')
    assert.strictEqual(planQrCombos({ interactiveButtons: [ssComboBtn(ssRows), urlBtn('Panel', 'https://example.com')] }), null, 'combo: SS+URL -> null (SS flow owns it)')
    assert.strictEqual(planQrCombos({ interactiveButtons: [qrBtn('Main', '.menu_util'), urlBtn('Panel', 'https://example.com')] }), null, 'combo: QR+URL -> null (QR extras flow owns it)')
    assert.strictEqual(planQrCombos({ interactiveButtons: [ssComboBtn(ssRows)] }), null, 'combo: SS only -> null')
    assert.strictEqual(planQrCombos({ interactiveButtons: [ssComboBtn(ssRows), qrBtn('Main', '.menu_util'), { name: 'cta_call', buttonParamsJson: '{}' }] }), null, 'combo: other button type -> null')
    // generated list payload is clean single-content
    m = await generateWAMessageContent(listContent, { ...options, getUrlInfo: async () => undefined })
    assert.deepStrictEqual(Object.keys(m), ['listMessage'], 'translated list generates clean listMessage only')
    assert.ok(m.listMessage.description.includes('Open Web Panel: https://example.com/'), 'wire description carries CTA link')
    const mirrorTap = mirrorListResponseAsSingleSelect
    // tap mirror: listResponseMessage -> interactiveResponseMessage paramsJson.id (bot extraction)
    const tapMsg = { listResponseMessage: { title: 'Main', singleSelectReply: { selectedRowId: '.menu_util' } } }
    mirrorTap(tapMsg)
    assert.ok(tapMsg.listResponseMessage, 'original listResponse preserved')
    assert.strictEqual(tapMsg.interactiveResponseMessage.nativeFlowResponseMessage.name, 'single_select', 'mirror names single_select')
    assert.strictEqual(JSON.parse(tapMsg.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson).id, '.menu_util', 'bot paramsJson.id extraction works')
    const wrapped = { ephemeralMessage: { message: { listResponseMessage: { singleSelectReply: { selectedRowId: '.menu_owner' } } } } }
    mirrorTap(wrapped)
    assert.strictEqual(JSON.parse(wrapped.ephemeralMessage.message.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson).id, '.menu_owner', 'mirror works inside wrappers')

    console.log('interactive-message (iOS header/rows + Web messageVersion + clean list + single_select list translation/mirror): 8/8 passed')
}

run().then(() => process.exit(process.exitCode || 0)).catch((e) => { console.error(e); process.exit(1) })
