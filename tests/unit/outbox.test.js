import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.TELEGRAM_BOT_TOKEN = '123456:TEST-token-for-unit-tests-only-abcdefgh';
process.env.BACKEND_URL = 'http://backend.test/api/v1';
process.env.BOT_SHARED_SECRET = 'test-secret';
process.env.WEB_APP_URL = 'https://reddrop.example';

const { GrammyError } = await import('grammy');
const { deliver } = await import('../../src/outbox.js');
const { renderNotification } = await import('../../src/templates.js');

// Fake backend that records each reported result.
let reports;
globalThis.fetch = async (url, options) => {
    reports.push({ path: url.replace('http://backend.test/api/v1', ''), body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
};

beforeEach(() => {
    reports = [];
});

const alert = {
    id: 'n1',
    chatId: '4242',
    template: 'request_alert',
    params: { requestId: 'r1', bloodType: 'O+', urgency: 'critical', units: 2, hospital: 'Calmette Hospital', distanceKm: 1.6 },
};

// A fake Telegram API whose sendMessage succeeds, or fails with the given Telegram error code.
function fakeApi(errorCode) {
    const sent = [];
    return {
        sent,
        sendMessage: async (chatId, text, extra) => {
            if (errorCode) {
                throw new GrammyError('call failed', { ok: false, error_code: errorCode, description: `Telegram ${errorCode}` }, 'sendMessage', {});
            }
            sent.push({ chatId, text, extra });
            return { message_id: 99 };
        },
    };
}

test('request_alert text follows bot-guide.md and links to the request', () => {
    const { text, buttons } = renderNotification(alert.template, alert.params, 'https://reddrop.example');
    assert.equal(text, 'Critical: O+ needed.\nCalmette Hospital, 1.6 km from you.\n2 units needed.');
    assert.deepEqual(buttons, [[{ text: 'View request', url: 'https://reddrop.example/requests/r1' }]]);
});

test('no button when the website is on localhost, because Telegram refuses those links', () => {
    assert.deepEqual(renderNotification(alert.template, alert.params, 'http://localhost:5173').buttons, []);
});

test('a sent message is reported with its Telegram message id', async () => {
    const api = fakeApi();
    await deliver(api, alert);
    assert.equal(api.sent[0].chatId, '4242');
    assert.equal(api.sent[0].extra.reply_markup.inline_keyboard[0][0].url, 'https://reddrop.example/requests/r1');
    assert.deepEqual(reports, [{ path: '/bot/outbox/n1/result', body: { ok: true, messageId: 99 } }]);
});

test('a user who blocked the bot is reported as blocked, not retried', async () => {
    await deliver(fakeApi(403), alert);
    assert.equal(reports[0].body.blocked, true);
    assert.equal(reports[0].body.retry, false);
});

test('Telegram rate limiting is retried', async () => {
    await deliver(fakeApi(429), alert);
    assert.equal(reports[0].body.retry, true);
    assert.equal(reports[0].body.blocked, false);
});

test('an unknown template is reported as failed without calling Telegram', async () => {
    const api = fakeApi();
    await deliver(api, { ...alert, template: 'nope' });
    assert.equal(api.sent.length, 0);
    assert.deepEqual(reports[0].body, { ok: false, error: 'Unknown template nope', retry: false });
});

test('request_rejected includes the admin reason', () => {
    const { text } = renderNotification(
        'request_rejected',
        { requestId: 'r2', bloodType: 'A+', hospital: 'Preah Kossamak Hospital', reason: 'The document is not readable.' },
        'https://reddrop.example',
    );
    assert.match(text, /rejected: The document is not readable\./);
});

test('confirm_prompt has Yes, received and Not yet, with callback data under 64 bytes', () => {
    const responseId = '0e2f7c1a-5b9d-4c3e-8f1a-2b3c4d5e6f70';
    const { text, buttons } = renderNotification(
        'confirm_prompt',
        { requestId: 'r1', responseId, donorFirstName: 'Sophea', hospital: 'Calmette Hospital' },
        'http://localhost:5173',
    );
    assert.equal(text, 'Did you receive the blood from Sophea at Calmette Hospital?');
    assert.deepEqual(buttons, [
        [
            { text: 'Yes, received', callbackData: `recv_yes:${responseId}` },
            { text: 'Not yet', callbackData: `recv_no:${responseId}` },
        ],
    ]);
    for (const button of buttons[0]) assert.ok(Buffer.byteLength(button.callbackData) <= 64);
});

test('arrival_details gives directions even when the website is local', () => {
    const { text, buttons } = renderNotification(
        'arrival_details',
        { requestId: 'r1', hospital: 'Calmette Hospital', address: '3 Monivong Blvd', phone: '+855 23 426 948', lat: 11.58, lng: 104.918 },
        'http://localhost:5173',
    );
    assert.match(text, /Please go to Calmette Hospital, 3 Monivong Blvd\.\nHospital phone: \+855 23 426 948\.\nBring your ID\./);
    assert.deepEqual(buttons, [[{ text: 'Get directions', url: 'https://www.google.com/maps/dir/?api=1&destination=11.58,104.918' }]]);
});

test('request_closed explains each reason', () => {
    const text = (reason) => renderNotification('request_closed', { hospital: 'Calmette Hospital', reason }, 'https://reddrop.example').text;
    assert.match(text('cancelled'), /was cancelled\. There is no need to go/);
    assert.match(text('fulfilled'), /now has all the blood it needs/);
    assert.match(text('expired'), /has expired/);
});

test('a confirm_prompt is sent with an inline keyboard of callback buttons', async () => {
    const api = fakeApi();
    await deliver(api, {
        id: 'n2',
        chatId: '4242',
        template: 'confirm_prompt',
        params: { requestId: 'r1', responseId: '0e2f7c1a-5b9d-4c3e-8f1a-2b3c4d5e6f70', donorFirstName: 'Sophea', hospital: 'Calmette Hospital' },
    });
    const keyboard = api.sent[0].extra.reply_markup.inline_keyboard;
    assert.equal(keyboard[0][0].callback_data, 'recv_yes:0e2f7c1a-5b9d-4c3e-8f1a-2b3c4d5e6f70');
    assert.equal(keyboard[0][1].callback_data, 'recv_no:0e2f7c1a-5b9d-4c3e-8f1a-2b3c4d5e6f70');
});

test('stale_admin and request_expired link to the request', () => {
    const params = { requestId: 'r9', bloodType: 'O+', hospital: 'Calmette Hospital' };
    const stale = renderNotification('stale_admin', params, 'https://reddrop.example');
    assert.match(stale.text, /O\+ request at Calmette Hospital has a donor on the way/);
    assert.deepEqual(stale.buttons, [[{ text: 'Open in Red Drop', url: 'https://reddrop.example/requests/r9' }]]);
    const expired = renderNotification('request_expired', params, 'https://reddrop.example');
    assert.match(expired.text, /has expired and is closed/);
});

test('organization templates say what was decided', () => {
    const url = 'https://reddrop.example';
    const join = renderNotification('join_request', { organization: 'Calmette', applicantFirstName: 'Dara', title: 'Nurse' }, url);
    const unmanaged = renderNotification('join_request_unmanaged', { organization: 'Preah Kossamak', applicantFirstName: 'Dara', title: 'Nurse' }, url);
    assert.match(unmanaged.text, /Dara \(Nurse\) asked to join Preah Kossamak, which has no admin on Red Drop yet/);
    assert.deepEqual(unmanaged.buttons, [[{ text: 'Review request', url: `${url}/admin/orgs` }]]);
    assert.match(join.text, /Dara \(Nurse\) asked to join Calmette/);
    assert.deepEqual(join.buttons, [[{ text: 'Review request', url: `${url}/profile/organization` }]]);
    assert.match(renderNotification('join_decided', { organization: 'Calmette', approved: true }, url).text, /now a member/);
    assert.match(renderNotification('join_decided', { organization: 'Calmette', approved: false }, url).text, /was declined/);
    const registered = renderNotification('org_registered', { organization: 'New Clinic' }, url);
    assert.deepEqual(registered.buttons, [[{ text: 'Review organization', url: `${url}/admin/orgs` }]]);
    assert.match(renderNotification('org_decided', { organization: 'New Clinic', approved: true }, url).text, /is verified/);
    const declined = renderNotification('org_decided', { organization: 'New Clinic', approved: false, reason: 'Unreadable.' }, url);
    assert.match(declined.text, /declined: Unreadable\./);
});

test('walk-in templates: staff get three buttons, then a handled message', () => {
    const url = 'https://reddrop.example';
    const staff = renderNotification('walkin_staff', { walkInId: 'w1', donorName: 'Sokun Meas', bloodType: 'A+', bloodBank: 'Calmette' }, url);
    assert.match(staff.text, /Sokun Meas, A\+, at Calmette/);
    assert.deepEqual(staff.buttons.flat().map((b) => b.callbackData), ['walkin_donated:w1', 'walkin_ineligible:w1', 'walkin_noshow:w1']);
    const handled = renderNotification('walkin_staff_handled', { donorName: 'Sokun Meas', outcome: 'ineligible', staffName: 'Dara Sok' }, url);
    assert.equal(handled.text, 'Walk-in donor Sokun Meas: not eligible today. Handled by Dara Sok.');
    assert.deepEqual(handled.buttons, []);
    const expired = renderNotification('walkin_staff_handled', { donorName: 'Sokun Meas', outcome: 'expired', staffName: null }, url);
    assert.match(expired.text, /nothing was counted/);
    assert.match(renderNotification('walkin_ineligible_donor', { bloodBank: 'Calmette' }, url).text, /not eligible today/);
});

test('a notification with editMessageId edits that message instead of sending a new one', async () => {
    const calls = [];
    const api = {
        sendMessage: async () => { throw new Error('should not send'); },
        editMessageText: async (chatId, messageId, text, extra) => {
            calls.push({ chatId, messageId, text, extra });
            return { message_id: messageId };
        },
    };
    await deliver(api, {
        id: 'n9',
        chatId: '42',
        template: 'walkin_staff_handled',
        params: { donorName: 'Sokun Meas', outcome: 'donated', staffName: 'Dara Sok' },
        editMessageId: 77,
    });
    assert.deepEqual(calls, [{ chatId: '42', messageId: 77, text: 'Walk-in donor Sokun Meas: donated. Handled by Dara Sok.', extra: {} }]);
    assert.deepEqual(reports[0].body, { ok: true, messageId: 77 });
});

