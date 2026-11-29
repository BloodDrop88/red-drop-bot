import { Bot, InlineKeyboard, Keyboard } from 'grammy';
import { env } from './config/env.js';
import { callBackend } from './backend.js';
import { replies } from './templates.js';

// The bot never decides anything: it forwards to the backend and shows the answer.
export function createBot() {
    const bot = new Bot(env.TELEGRAM_BOT_TOKEN);

    // Linking and unlinking only make sense in a one-to-one chat with the bot.
    const privateChats = bot.chatType('private');

    // t.me/<bot>?start=<token> arrives as "/start <token>".
    privateChats.command('start', async (ctx) => {
        const token = typeof ctx.match === 'string' ? ctx.match.trim() : '';
        // t.me/<bot>?start=login_<token>: Continue with Telegram on the website (api.md, Log in through the Telegram app).
        if (token.startsWith('login_')) return startLogin(ctx, token.slice('login_'.length));
        if (!token) {
            // A plain /start (or Telegram's Restart button): greet a connected user, otherwise explain how to connect.
            const { status, data } = await callBackend('/bot/status', { chatId: String(ctx.chat.id) });
            return ctx.reply(status === 200 && data.linked ? replies.alreadyLinked(data) : replies.welcome());
        }

        const { status, data } = await callBackend('/bot/link', {
            token,
            chatId: String(ctx.chat.id),
            username: ctx.from?.username ?? null,
        });
        console.log(`link chat=${ctx.chat.id} status=${status}`);
        if (status === 200) return ctx.reply(replies.linked(data));
        if (status === 410 || status === 400) return ctx.reply(replies.linkExpired());
        return ctx.reply(replies.backendDown());
    });

    bot.command('help', (ctx) => ctx.reply(replies.help()));

    privateChats.command('unlink', async (ctx) => {
        const { status, data } = await callBackend('/bot/unlink', { chatId: String(ctx.chat.id) });
        console.log(`unlink chat=${ctx.chat.id} status=${status}`);
        if (status !== 200) return ctx.reply(replies.backendDown());
        return ctx.reply(data.unlinked ? replies.unlinked() : replies.notLinked());
    });

    // "Yes, received" and "Not yet" under a confirm_prompt, and the three walk-in outcomes under a walkin_staff.
    // Callback data is "<action>:<id>" (api.md).
    bot.callbackQuery(/^(recv_yes|recv_no|walkin_donated|walkin_ineligible|walkin_noshow):([0-9a-f-]{36})$/, async (ctx) => {
        const [, action, entityId] = ctx.match;
        const { status, data } = await callBackend('/bot/actions', {
            action,
            entityId,
            chatId: String(ctx.chat.id),
            messageId: ctx.callbackQuery.message?.message_id,
            telegramUserId: String(ctx.from.id),
        });
        console.log(`action ${action} chat=${ctx.chat.id} status=${status}`);
        const note = actionNote(status, data, action);
        // Always answer the tap, or the button keeps spinning (bot-guide.md).
        await ctx.answerCallbackQuery({ text: note });
        // Handled, by this tap or an earlier one: show the outcome under the question and remove the buttons.
        if (status === 200 || status === 409) {
            const question = ctx.callbackQuery.message?.text ?? '';
            await ctx.editMessageText(`${question}\n\n${note}`).catch(() => {});
        }
    });

    // "Yes, log me in" or "No" under a login question. Callback data is "tglogin_yes:<loginId>" or "tglogin_no:<loginId>".
    bot.callbackQuery(/^tglogin_(yes|no):([0-9a-f-]{36})$/, async (ctx) => {
        const approve = ctx.match[1] === 'yes';
        const { status } = await callBackend('/auth/bot/telegram-login/answer', {
            loginId: ctx.match[2],
            chatId: String(ctx.chat.id),
            approve,
        });
        console.log(`login ${approve ? 'yes' : 'no'} chat=${ctx.chat.id} status=${status}`);
        const text =
            status === 200 ? (approve ? replies.loginApproved() : replies.loginDeclined())
            : status === 410 ? replies.loginExpired()
            : replies.backendDown();
        await ctx.answerCallbackQuery({ text: status === 200 && approve ? replies.loginApprovedShort() : undefined });
        // Answered, or no longer possible: replace the question so the buttons cannot be tapped again.
        if (status === 200 || status === 410) await ctx.editMessageText(text).catch(() => {});
        else await ctx.reply(text);
    });

    // A new person's keyboard under the login question: share their phone number, log in without it, or No.
    // These carry no login id: the backend answers that chat's latest open question.
    privateChats.on('message:contact', async (ctx) => {
        const contact = ctx.message.contact;
        await answerFromKeyboard(ctx, {
            approve: true,
            phone: contact.phone_number,
            contactUserId: contact.user_id != null ? String(contact.user_id) : undefined,
        });
    });
    privateChats.hears(replies.loginWithoutPhoneButton(), (ctx) => answerFromKeyboard(ctx, { approve: true }));
    privateChats.hears(replies.loginNoButton(), (ctx) => answerFromKeyboard(ctx, { approve: false }));

    // Buttons from old messages, or anything this bot does not know.
    bot.on('callback_query:data', (ctx) => ctx.answerCallbackQuery({ text: replies.buttonExpired() }));

    // Log the error but keep the bot running.
    bot.catch(({ error, ctx }) => {
        console.error(`Error handling update ${ctx.update.update_id}:`, error.message);
    });

    return bot;
}

// Someone tapped Start on a website login link: the backend records who, and the bot asks before logging them in.
async function startLogin(ctx, token) {
    const { status, data } = await callBackend('/auth/bot/telegram-login', {
        token,
        chatId: String(ctx.chat.id),
        username: ctx.from?.username ?? null,
        firstName: ctx.from?.first_name ?? null,
        lastName: ctx.from?.last_name ?? null,
    });
    console.log(`login start chat=${ctx.chat.id} status=${status}`);
    if (status === 200 && data.needsPhone) {
        // Someone new: sharing their Telegram phone number makes their account with nothing typed on the website.
        const keyboard = new Keyboard()
            .requestContact(replies.sharePhoneButton())
            .row()
            .text(replies.loginWithoutPhoneButton())
            .row()
            .text(replies.loginNoButton())
            .resized()
            .oneTime();
        return ctx.reply(replies.loginQuestionNew(data), { reply_markup: keyboard });
    }
    if (status === 200) {
        const keyboard = new InlineKeyboard()
            .text('Yes, log me in', `tglogin_yes:${data.loginId}`)
            .text('No', `tglogin_no:${data.loginId}`);
        return ctx.reply(replies.loginQuestion(data), { reply_markup: keyboard });
    }
    if (status === 410 || status === 400) return ctx.reply(replies.loginExpired());
    return ctx.reply(replies.backendDown());
}

// An answer from the new person's keyboard. The keyboard goes away once the question is answered or gone.
async function answerFromKeyboard(ctx, answer) {
    const { status, data } = await callBackend('/auth/bot/telegram-login/answer', { chatId: String(ctx.chat.id), ...answer });
    console.log(`login keyboard ${answer.phone ? 'phone' : answer.approve ? 'yes' : 'no'} chat=${ctx.chat.id} status=${status}`);
    const removeKeyboard = { reply_markup: { remove_keyboard: true } };
    if (status === 422) return ctx.reply(replies.notOwnPhone());
    if (status === 410) return ctx.reply(replies.loginExpired(), removeKeyboard);
    if (status !== 200) return ctx.reply(replies.backendDown());
    if (!answer.approve) return ctx.reply(replies.loginDeclined(), removeKeyboard);
    if (answer.phone) {
        return ctx.reply(data.phoneSaved ? replies.loginApprovedWithPhone() : replies.loginApprovedPhoneNotSaved(), removeKeyboard);
    }
    return ctx.reply(replies.loginApproved(), removeKeyboard);
}

// What to tell the person who tapped, from the backend's answer.
function actionNote(status, data, action) {
    if (status === 200) return data.text;
    if (status === 409) {
        const handledBy = data?.error?.details?.handledBy;
        if (!handledBy) return data?.error?.message ?? replies.alreadyHandled();
        return action.startsWith('walkin_') ? replies.walkInHandledBy({ name: handledBy }) : replies.alreadyHandledBy({ name: handledBy });
    }
    if (status === 403) return replies.notAllowed();
    return replies.backendDown();
}
