import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Fake configuration, set before the bot code reads it.
process.env.TELEGRAM_BOT_TOKEN = '123456:TEST-token-for-unit-tests-only-abcdefgh';
process.env.BACKEND_URL = 'http://backend.test/api/v1';
process.env.BOT_SHARED_SECRET = 'test-secret';

const { createBot } = await import('../../src/bot.js');
const { replies } = await import('../../src/templates.js');

// Fake backend: answers by path. Records what the bot sent it.
let backendAnswers;
let backendCalls;
globalThis.fetch = async (url, options) => {
    const path = url.replace('http://backend.test/api/v1', '');
    backendCalls.push({ path, headers: options.headers, body: JSON.parse(options.body) });
    const answer = backendAnswers[path];
    if (!answer) throw new Error('network down');
    return new Response(JSON.stringify(answer.data), { status: answer.status });
};

// Fake Telegram: every API call the bot makes is captured instead of sent.
function makeBot() {
    const bot = createBot();
    bot.botInfo = { id: 1, is_bot: true, first_name: 'Red Drop', username: 'RedDropKH_bot' };
    const sent = [];
    bot.api.config.use(async (prev, method, payload) => {
        sent.push({ method, payload });
        return { ok: true, result: true };
    });
    return { bot, sent };
}

function message(text, chatType = 'private') {
    const entities = text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] : [];
    return {
        update_id: 1,
        message: {
            message_id: 1,
            date: 0,
            text,
            entities,
            chat: { id: 4242, type: chatType },
            from: { id: 4242, is_bot: false, first_name: 'Sophea', username: 'sophea_c' },
        },
    };
}

const replyTexts = (sent) => sent.filter((c) => c.method === 'sendMessage').map((c) => c.payload.text);

beforeEach(() => {
    backendAnswers = {};
    backendCalls = [];
});

test('/start with a valid token links the chat', async () => {
    backendAnswers['/bot/link'] = { status: 200, data: { linked: true, firstName: 'Sophea' } };
    const { bot, sent } = makeBot();
    await bot.handleUpdate(message('/start abc123'));

    assert.deepEqual(backendCalls[0].body, { token: 'abc123', chatId: '4242', username: 'sophea_c' });
    assert.equal(backendCalls[0].headers['X-Bot-Secret'], 'test-secret');
    assert.deepEqual(replyTexts(sent), [replies.linked({ firstName: 'Sophea' })]);
});

test('/start with an expired token says so', async () => {
    backendAnswers['/bot/link'] = { status: 410, data: { error: { code: 'LINK_TOKEN_INVALID' } } };
    const { bot, sent } = makeBot();
    await bot.handleUpdate(message('/start old'));
    assert.deepEqual(replyTexts(sent), [replies.linkExpired()]);
});

test('/start when the backend is unreachable', async () => {
    const { bot, sent } = makeBot();
    await bot.handleUpdate(message('/start abc123'));
    assert.deepEqual(replyTexts(sent), [replies.backendDown()]);
});

test('plain /start explains how to connect when the chat is not linked', async () => {
    backendAnswers['/bot/status'] = { status: 200, data: { linked: false, firstName: null } };
    const { bot, sent } = makeBot();
    await bot.handleUpdate(message('/start'));
    assert.deepEqual(backendCalls[0].body, { chatId: '4242' });
    assert.deepEqual(replyTexts(sent), [replies.welcome()]);
});

test('plain /start greets a chat that is already linked', async () => {
    backendAnswers['/bot/status'] = { status: 200, data: { linked: true, firstName: 'Sophea' } };
    const { bot, sent } = makeBot();
    await bot.handleUpdate(message('/start'));
    assert.deepEqual(replyTexts(sent), [replies.alreadyLinked({ firstName: 'Sophea' })]);
});

test('plain /start still explains the bot when the backend is unreachable', async () => {
    const { bot, sent } = makeBot();
    await bot.handleUpdate(message('/start'));
    assert.deepEqual(replyTexts(sent), [replies.welcome()]);
});

test('/unlink reports whether the chat was connected', async () => {
    backendAnswers['/bot/unlink'] = { status: 200, data: { unlinked: true } };
    let { bot, sent } = makeBot();
    await bot.handleUpdate(message('/unlink'));
    assert.deepEqual(replyTexts(sent), [replies.unlinked()]);

    backendAnswers['/bot/unlink'] = { status: 200, data: { unlinked: false } };
    ({ bot, sent } = makeBot());
    await bot.handleUpdate(message('/unlink'));
    assert.deepEqual(replyTexts(sent), [replies.notLinked()]);
});

test('linking is ignored in group chats', async () => {
    const { bot, sent } = makeBot();
    await bot.handleUpdate(message('/start abc123', 'group'));
    assert.equal(backendCalls.length, 0);
    assert.equal(replyTexts(sent).length, 0);
});

test('/help works anywhere', async () => {
    const { bot, sent } = makeBot();
    await bot.handleUpdate(message('/help', 'group'));
    assert.deepEqual(replyTexts(sent), [replies.help()]);
});

// A tap on an inline button under one of the bot's messages.
function buttonTap(data) {
    return {
        update_id: 2,
        callback_query: {
            id: 'cb1',
            data,
            chat_instance: '1',
            from: { id: 4242, is_bot: false, first_name: 'Dara' },
            message: { message_id: 7, date: 0, text: 'Did you receive the blood from Sophea at Calmette Hospital?', chat: { id: 4242, type: 'private' } },
        },
    };
}
const RESPONSE_ID = '0e2f7c1a-5b9d-4c3e-8f1a-2b3c4d5e6f70';

test('Yes, received is forwarded, answered, and the buttons are removed', async () => {
    backendAnswers['/bot/actions'] = { status: 200, data: { result: 'confirmed', text: 'Thank you. The donation is confirmed.' } };
    const { bot, sent } = makeBot();
    await bot.handleUpdate(buttonTap(`recv_yes:${RESPONSE_ID}`));

    assert.deepEqual(
        { action: backendCalls[0].body.action, entityId: backendCalls[0].body.entityId, chatId: backendCalls[0].body.chatId },
        { action: 'recv_yes', entityId: RESPONSE_ID, chatId: '4242' },
    );
    const answer = sent.find((c) => c.method === 'answerCallbackQuery');
    assert.equal(answer.payload.text, 'Thank you. The donation is confirmed.');
    const edit = sent.find((c) => c.method === 'editMessageText');
    assert.equal(edit.payload.text, 'Did you receive the blood from Sophea at Calmette Hospital?\n\nThank you. The donation is confirmed.');
    assert.equal(edit.payload.reply_markup, undefined);
});

test('a second tap after someone else confirmed says who did', async () => {
    backendAnswers['/bot/actions'] = {
        status: 409,
        data: { error: { code: 'INVALID_TRANSITION', message: 'This response is already confirmed.', details: { handledBy: 'Vanna Kim' } } },
    };
    const { bot, sent } = makeBot();
    await bot.handleUpdate(buttonTap(`recv_yes:${RESPONSE_ID}`));
    assert.equal(sent.find((c) => c.method === 'answerCallbackQuery').payload.text, replies.alreadyHandledBy({ name: 'Vanna Kim' }));
    assert.ok(sent.some((c) => c.method === 'editMessageText'));
});

test('a tap by someone who may not confirm keeps the buttons', async () => {
    backendAnswers['/bot/actions'] = { status: 403, data: { error: { code: 'FORBIDDEN' } } };
    const { bot, sent } = makeBot();
    await bot.handleUpdate(buttonTap(`recv_no:${RESPONSE_ID}`));
    assert.equal(sent.find((c) => c.method === 'answerCallbackQuery').payload.text, replies.notAllowed());
    assert.equal(sent.some((c) => c.method === 'editMessageText'), false);
});

test('an unknown button is still answered, so it stops spinning', async () => {
    const { bot, sent } = makeBot();
    await bot.handleUpdate(buttonTap('something_old:123'));
    assert.equal(backendCalls.length, 0);
    assert.equal(sent.find((c) => c.method === 'answerCallbackQuery').payload.text, replies.buttonExpired());
});

function walkInTap(action) {
    return {
        update_id: 2,
        callback_query: {
            id: 'cb1',
            from: { id: 4242, is_bot: false, first_name: 'Dara' },
            chat_instance: 'x',
            data: `${action}:11111111-1111-1111-1111-111111111111`,
            message: { message_id: 5, date: 0, chat: { id: 4242, type: 'private' }, text: 'Walk-in donor at the desk' },
        },
    };
}

test('a walk-in button forwards to the backend and shows the answer', async () => {
    backendAnswers['/bot/actions'] = { status: 200, data: { result: 'donated', text: 'Recorded: donated.' } };
    const { bot, sent } = makeBot();
    await bot.handleUpdate(walkInTap('walkin_donated'));
    assert.equal(backendCalls[0].body.action, 'walkin_donated');
    assert.equal(sent.find((c) => c.method === 'answerCallbackQuery').payload.text, 'Recorded: donated.');
    assert.match(sent.find((c) => c.method === 'editMessageText').payload.text, /Recorded: donated\./);
});

test('a walk-in button someone else already tapped says who handled it', async () => {
    backendAnswers['/bot/actions'] = { status: 409, data: { error: { code: 'INVALID_TRANSITION', details: { handledBy: 'Vanna Kim' } } } };
    const { bot, sent } = makeBot();
    await bot.handleUpdate(walkInTap('walkin_noshow'));
    assert.equal(sent.find((c) => c.method === 'answerCallbackQuery').payload.text, 'Already handled by Vanna Kim.');
    assert.ok(sent.find((c) => c.method === 'editMessageText'));
});


// Continue with Telegram through the app: /start login_<token>, then Yes or No.
const LOGIN_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

test('/start login_<token> asks before logging in, with the code and two buttons', async () => {
    backendAnswers['/auth/bot/telegram-login'] = { status: 200, data: { loginId: LOGIN_ID, code: '47', expiresAt: '2026-11-29T10:00:00Z' } };
    const { bot, sent } = makeBot();
    await bot.handleUpdate(message('/start login_abcdefghijklmnopqrstuvwx'));

    assert.equal(backendCalls[0].path, '/auth/bot/telegram-login');
    assert.deepEqual(backendCalls[0].body, {
        token: 'abcdefghijklmnopqrstuvwx', chatId: '4242', username: 'sophea_c', firstName: 'Sophea', lastName: null,
    });
    assert.equal(backendCalls[0].headers['X-Bot-Secret'], 'test-secret');
    const question = sent.find((c) => c.method === 'sendMessage');
    assert.equal(question.payload.text, replies.loginQuestion({ code: '47' }));
    assert.match(question.payload.text, /Code: 47/);
    const buttons = question.payload.reply_markup.inline_keyboard.flat();
    assert.deepEqual(buttons.map((b) => [b.text, b.callback_data]), [
        ['Yes, log me in', `tglogin_yes:${LOGIN_ID}`],
        ['No', `tglogin_no:${LOGIN_ID}`],
    ]);
    assert.ok(buttons.every((b) => Buffer.byteLength(b.callback_data) <= 64));
    // The normal link flow is not involved.
    assert.equal(backendCalls.some((c) => c.path === '/bot/link'), false);
});

test('/start login_<token> for an expired link says so', async () => {
    backendAnswers['/auth/bot/telegram-login'] = { status: 410, data: { error: { code: 'LOGIN_LINK_INVALID' } } };
    const { bot, sent } = makeBot();
    await bot.handleUpdate(message('/start login_abcdefghijklmnopqrstuvwx'));
    assert.deepEqual(replyTexts(sent), [replies.loginExpired()]);
});

function loginTap(answer) {
    return {
        update_id: 3,
        callback_query: {
            id: 'cb9',
            from: { id: 4242, is_bot: false, first_name: 'Sophea' },
            chat_instance: 'x',
            data: `tglogin_${answer}:${LOGIN_ID}`,
            message: { message_id: 9, date: 0, chat: { id: 4242, type: 'private' }, text: 'Log in to Red Drop?' },
        },
    };
}

test('Yes, log me in tells the backend, and the question becomes "You are logged in"', async () => {
    backendAnswers['/auth/bot/telegram-login/answer'] = { status: 200, data: { status: 'approved' } };
    const { bot, sent } = makeBot();
    await bot.handleUpdate(loginTap('yes'));
    assert.deepEqual(backendCalls[0].body, { loginId: LOGIN_ID, chatId: '4242', approve: true });
    assert.ok(sent.some((c) => c.method === 'answerCallbackQuery'));
    const edit = sent.find((c) => c.method === 'editMessageText');
    assert.equal(edit.payload.text, replies.loginApproved());
});

test('No tells the backend, and an answer that is too late says the link expired', async () => {
    backendAnswers['/auth/bot/telegram-login/answer'] = { status: 200, data: { status: 'declined' } };
    let { bot, sent } = makeBot();
    await bot.handleUpdate(loginTap('no'));
    assert.equal(backendCalls[0].body.approve, false);
    assert.equal(sent.find((c) => c.method === 'editMessageText').payload.text, replies.loginDeclined());

    backendAnswers['/auth/bot/telegram-login/answer'] = { status: 410, data: { error: { code: 'LOGIN_LINK_INVALID' } } };
    ({ bot, sent } = makeBot());
    await bot.handleUpdate(loginTap('yes'));
    assert.equal(sent.find((c) => c.method === 'editMessageText').payload.text, replies.loginExpired());
});

// A new person (needsPhone): a keyboard to share their phone number, log in without it, or say No.
function contactMessage(contactUserId, phone = '85512345678') {
    return {
        update_id: 4,
        message: {
            message_id: 11,
            date: 0,
            chat: { id: 4242, type: 'private' },
            from: { id: 4242, is_bot: false, first_name: 'Sophea' },
            contact: { phone_number: phone, first_name: 'Sophea', ...(contactUserId != null && { user_id: contactUserId }) },
        },
    };
}

test('a new person is offered to share their phone number, log in without it, or say No', async () => {
    backendAnswers['/auth/bot/telegram-login'] = { status: 200, data: { loginId: LOGIN_ID, code: '47', needsPhone: true } };
    const { bot, sent } = makeBot();
    await bot.handleUpdate(message('/start login_abcdefghijklmnopqrstuvwx'));
    const question = sent.find((c) => c.method === 'sendMessage');
    assert.equal(question.payload.text, replies.loginQuestionNew({ code: '47' }));
    const keys = question.payload.reply_markup.keyboard.flat();
    assert.deepEqual(keys[0], { text: replies.sharePhoneButton(), request_contact: true });
    assert.deepEqual(keys.slice(1).map((k) => k.text), [replies.loginWithoutPhoneButton(), replies.loginNoButton()]);
    assert.equal(question.payload.reply_markup.one_time_keyboard, true);
});

test('sharing their own phone number logs in with it, and the keyboard goes away', async () => {
    backendAnswers['/auth/bot/telegram-login/answer'] = { status: 200, data: { status: 'approved', phoneSaved: true } };
    const { bot, sent } = makeBot();
    await bot.handleUpdate(contactMessage(4242));
    assert.deepEqual(backendCalls[0].body, { chatId: '4242', approve: true, phone: '85512345678', contactUserId: '4242' });
    const reply = sent.find((c) => c.method === 'sendMessage');
    assert.equal(reply.payload.text, replies.loginApprovedWithPhone());
    assert.deepEqual(reply.payload.reply_markup, { remove_keyboard: true });
});

test('someone else\'s contact is refused and the keyboard stays', async () => {
    backendAnswers['/auth/bot/telegram-login/answer'] = { status: 422, data: { error: { code: 'NOT_OWN_PHONE' } } };
    const { bot, sent } = makeBot();
    await bot.handleUpdate(contactMessage(null));
    assert.equal(backendCalls[0].body.contactUserId, undefined);
    const reply = sent.find((c) => c.method === 'sendMessage');
    assert.equal(reply.payload.text, replies.notOwnPhone());
    assert.equal(reply.payload.reply_markup, undefined);
});

test('the keyboard\'s Log in without sharing and No answer the open question', async () => {
    backendAnswers['/auth/bot/telegram-login/answer'] = { status: 200, data: { status: 'approved', phoneSaved: false } };
    let { bot, sent } = makeBot();
    await bot.handleUpdate(message(replies.loginWithoutPhoneButton()));
    assert.deepEqual(backendCalls[0].body, { chatId: '4242', approve: true });
    assert.equal(replyTexts(sent)[0], replies.loginApproved());

    backendAnswers['/auth/bot/telegram-login/answer'] = { status: 200, data: { status: 'declined', phoneSaved: false } };
    ({ bot, sent } = makeBot());
    await bot.handleUpdate(message(replies.loginNoButton()));
    assert.equal(backendCalls[1].body.approve, false);
    assert.equal(replyTexts(sent)[0], replies.loginDeclined());
});
