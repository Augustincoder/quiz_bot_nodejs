'use strict';

const { Markup } = require('telegraf');
const mutex = require('../core/mutex');
const sessionService = require('../services/sessionService');
const dbService = require('../services/dbService');
const { resolveShareParam } = require('../services/shareService');
const { safeDelete, escapeHtml, truncateText, naturalSortBlocks } = require('../core/utils');
const { createQuizSessionFields, bumpRevision } = require('../domain/quiz/QuizStateMachine');
const logger = require('../core/logger');

// CON-005: Unified lobby lifecycle states
const LOBBY_STATES = Object.freeze({
  OPEN: 'LOBBY_OPEN',
  STARTING: 'STARTING',
  RUNNING: 'RUNNING',
  CANCELLED: 'CANCELLED',
});

// Kutish zalini chizish (yaratish yoki yangilash) uchun yordamchi funksiya
async function renderLobby(ctx, chatId, room, messageId = null) {
  const users = Object.values(room.readyUsers);
  const lines = [];
  let len = 0;
  for (let i = 0; i < Math.min(users.length, 30); i++) {
    const line = `<b>${i + 1}.</b> ${escapeHtml(truncateText(String(users[i] || 'Talaba'), 36))}`;
    if (lines.length > 0 && len + line.length + 1 > 3000) break;
    lines.push(line);
    len += line.length + 1;
  }
  let usersList = lines.join('\n');
  if (users.length > lines.length) {
    usersList += `\n<i>...va yana ${users.length - lines.length} nafar qatnashchi</i>`;
  }
  
  if (!usersList) {
    usersList = "<i>Hali hech kim qo'shilmadi...</i>";
  }

  const modeText = room.mode === 'marathon' ? '🏆 <b>Rejim:</b> MARAFON (Barcha bloklar)' : '📝 <b>Rejim:</b> Bitta Blok';
  const isAuto = room.autoAdvance !== false;
  const autoModeText = isAuto
    ? '⚡ <b>Savol almashishi:</b> Hamma qatnashchilar javob berganda (Avto)'
    : '⏱ <b>Savol almashishi:</b> Faqat vaqt tugaganda (30 soniya)';
  
  const text = `🎯 <b>MUSOBAQA KUTISH ZALI</b>\n\n` +
               `${modeText}\n` +
               `📚 <b>Fan:</b> ${escapeHtml(room.testData?.subject || '')} ${room.mode === 'block' ? '| 🔖 ' + escapeHtml(room.testData?.block_name || '') : ''}\n` +
               `${autoModeText}\n\n` +
               `👥 <b>Qatnashchilar (${users.length}):</b>\n${usersList}\n\n` +
               `<i>⚠️ Sozlamani o'zgartirish va testni boshlash faqat muallif (${escapeHtml(room.initiatorName || 'Muallif')}) yoki guruh adminiga ruxsat etilgan.</i>`;

  const buttons = [
    [Markup.button.callback('✋ Qatnashish', 'room_ready')],
    [
      Markup.button.callback(
        isAuto ? '⚡ Avto-o\'tish: YOQILGAN ✅' : '⏱ Avto-o\'tish: O\'CHIQ (30s) ❌',
        'room_toggle_auto'
      )
    ],
    [
      Markup.button.callback('▶️ Boshlash', 'room_start'),
      Markup.button.callback('❌ Bekor qilish', 'room_cancel')
    ]
  ];

  if (messageId) {
    // Agar oldin yuborilgan bo'lsa, xabarni tahrirlaymiz
    await ctx.telegram.editMessageText(chatId, messageId, undefined, text, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard(buttons)
    }).catch((err) => {
      if (!err?.description?.includes('message is not modified')) {
        logger.error('renderLobby edit error:', { error: err.message });
      }
    });
  } else {
    const sendOpts = {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard(buttons)
    };
    if (room.messageThreadId) sendOpts.message_thread_id = room.messageThreadId;
    await ctx.telegram.sendMessage(chatId, text, sendOpts).catch((err) => logger.error('renderLobby send error:', { error: err.message }));
  }
}

// 1. Kutish zalini yaratish (startgroup dan kelganda)
async function createLobby(ctx, param) {
  const chatId = ctx.chat.id;
  const activeSession = await sessionService.getActiveTest(chatId);
  if (activeSession && activeSession.status === 'running') {
    return ctx.reply("⚠️ Ushbu guruhda allaqachon faol test ketmoqda!\n\nYangi test boshlash uchun avval joriy testni yakunlang yoki /stop buyrug'ini yuboring.");
  }
  const messageThreadId = ctx.message?.message_thread_id || ctx.callbackQuery?.message?.message_thread_id || null;
  let testData = null;
  let mode = '';
  let isOfficial = false;
  const memDb = require('../core/bot').memoryDb || {};

  const resolved = resolveShareParam(param);

  if (resolved.type === 't') {
    if (resolved.isInvalid || !resolved.id) return ctx.reply("❌ Test topilmadi yoki havola yaroqsiz.");
    testData = await dbService.getUserTest(resolved.id);
    if (!testData) {
      const isDbDown = dbService.isRecentDbError();
      return ctx.reply(
        isDbDown
          ? "⚠️ <b>Ma'lumotlar bazasida vaqtinchalik uzilish yuz berdi.</b>\n\nIltimos, birozdan so'ng qayta urinib ko'ring."
          : "❌ Test topilmadi yoki o'chirilgan.",
        { parse_mode: 'HTML' }
      );
    }
    mode = 'block';
  } else if (resolved.type === 's') {
    if (resolved.isInvalid || !resolved.id) return ctx.reply("❌ Fan topilmadi yoki havola yaroqsiz.");
    const rawId = resolved.id;
    let subject = await dbService.getSubjectById(rawId);
    if (subject) {
      const blocks = await dbService.getSubjectBlocks(subject.id);
      if (!blocks.length) return ctx.reply("❌ Bu fanda bloklar topilmadi.");
      testData = {
        ...blocks[0],
        subject: subject.name,
        subject_id: subject.id,
      };
    } else {
      testData = await dbService.getUserTest(rawId);
      if (!testData) {
        const isDbDown = dbService.isRecentDbError();
        return ctx.reply(
          isDbDown
            ? "⚠️ <b>Ma'lumotlar bazasida vaqtinchalik uzilish yuz berdi.</b>\n\nIltimos, birozdan so'ng qayta urinib ko'ring."
            : "❌ Fan topilmadi yoki o'chirilgan.",
          { parse_mode: 'HTML' }
        );
      }
      if (testData.subject_id) {
        const s = await dbService.getSubjectById(testData.subject_id);
        if (s) testData.subject = s.name;
      }
    }
    mode = 'marathon';
  } else if (param.startsWith('offt_')) { 
    // Rasmiy test (Blok)
    const parts = param.split('_');
    const testId = parts.pop();
    const subject = parts.slice(1).join('_');
    const rawTestData = (memDb[subject] || {})[testId];
    if (!rawTestData) return ctx.reply("❌ Rasmiy test topilmadi.");
    testData = {
      ...rawTestData,
      subject,
      block_name: `${testId}-Blok`,
    };
    mode = 'block';
    isOfficial = true;
  } else if (param.startsWith('offs_')) { 
    // Rasmiy test (Marafon)
    const subject = param.replace('offs_', '');
    const blocks = memDb[subject] || {};
    const firstBlockId = Object.keys(blocks)[0];
    if (!firstBlockId) return ctx.reply("❌ Bu fanda rasmiy testlar yo'q.");
    const rawFirstBlock = blocks[firstBlockId];
    testData = {
      ...rawFirstBlock,
      subject,
      block_name: rawFirstBlock.block_name || `${firstBlockId}-Blok`,
    };
    mode = 'marathon';
    isOfficial = true;
  } else {
    return ctx.reply("⚠️ Noma'lum havola.");
  }

  const room = {
    status: LOBBY_STATES.OPEN,
    initiatorId: ctx.from.id,
    initiatorName: ctx.from.first_name || 'Muallif',
    param: param,
    testData: testData,
    mode: mode,
    isOfficial: isOfficial, // Rasmiy ekanligini belgilab qo'yamiz
    messageThreadId: messageThreadId,
    autoAdvance: true,
    readyUsers: {} 
  };
  
  room.readyUsers[ctx.from.id] = room.initiatorName;
  const unlockLobby = await mutex.lock(`lobby:${chatId}`);
  try {
    await sessionService.setWaitingRoom(chatId, room);
  } finally {
    unlockLobby();
  }
  await renderLobby(ctx, chatId, room);
}

// 2. Qatnashish tugmasi bosilganda
async function cbRoomReady(ctx) {
  const chatId = ctx.chat.id;
  const unlock = await mutex.lock(`lobby:${chatId}`);
  try {
    const room = await sessionService.getWaitingRoom(chatId);
    if (!room || (room.status && room.status !== LOBBY_STATES.OPEN)) {
      return ctx.answerCbQuery('Kutish zali yopilgan!', { show_alert: true }).catch(() => {});
    }

    if (room.readyUsers[ctx.from.id]) {
      return ctx.answerCbQuery("✅ Siz allaqachon ro'yxatdasiz!", { show_alert: true }).catch(() => {});
    }

    // Foydalanuvchini qo'shamiz va xotirani yangilaymiz
    room.readyUsers[ctx.from.id] = ctx.from.first_name || 'Foydalanuvchi';
    await sessionService.setWaitingRoom(chatId, room);
    
    // Ro'yxatni jonli yangilaymiz
    await renderLobby(ctx, chatId, room, ctx.callbackQuery.message.message_id);
    await ctx.answerCbQuery("Ro'yxatga qo'shildingiz!").catch(() => {});
  } catch (e) {
    logger.error('cbRoomReady error:', { error: e.message });
  } finally {
    unlock();
  }
}

async function canManageLobbyOrGame(ctx, chatId, userId, initiatorId) {
  if (userId === initiatorId) return true;
  const config = require('../config/config');
  if (config.ADMIN_IDS && config.ADMIN_IDS.map(Number).includes(Number(userId))) return true;
  if (ctx.chat?.type !== 'private') {
    try {
      const member = await ctx.telegram.getChatMember(chatId, userId);
      if (member && (member.status === 'creator' || member.status === 'administrator')) {
        return true;
      }
    } catch {}
  }
  return false;
}

// 2.1. Avto-o'tish sozlamasini o'zgartirish (Toggle Auto-Advance)
async function cbRoomToggleAuto(ctx) {
  const chatId = ctx.chat.id;
  const unlock = await mutex.lock(`lobby:${chatId}`);
  try {
    const room = await sessionService.getWaitingRoom(chatId);
    if (!room || (room.status && room.status !== LOBBY_STATES.OPEN)) {
      return ctx.answerCbQuery('Kutish zali yopilgan!', { show_alert: true }).catch(() => {});
    }

    const canManage = await canManageLobbyOrGame(ctx, chatId, ctx.from.id, room.initiatorId);
    if (!canManage) {
      return ctx.answerCbQuery('⚠️ Faqat test muallifi yoki guruh admini bu sozlamani o\'zgartira oladi!', { show_alert: true }).catch(() => {});
    }

    room.autoAdvance = room.autoAdvance === false ? true : false;
    await sessionService.setWaitingRoom(chatId, room);

    await renderLobby(ctx, chatId, room, ctx.callbackQuery.message.message_id);
    const statusMsg = room.autoAdvance
      ? '⚡ Yoqildi: Barcha qatnashchilar javob berganda keyingi savolga o\'tiladi!'
      : '⏱ O\'chirildi: Har bir savol to\'liq 30 soniya davom etadi!';
    await ctx.answerCbQuery(statusMsg, { show_alert: false }).catch(() => {});
  } catch (e) {
    logger.error('cbRoomToggleAuto error:', { error: e.message });
  } finally {
    unlock();
  }
}

// 3. Testni boshlash tugmasi bosilganda (Muallif yoki Guruh Admini uchun)
async function cbRoomStart(ctx) {
  const chatId = ctx.chat.id;
  const unlock = await mutex.lock(`lobby:${chatId}`);
  let room;
  let messageThreadId;
  let marathonBlocks = [];
  let readyUserIds = [];
  let blockName = '';
  let lockReleased = false;
  try {
    room = await sessionService.getWaitingRoom(chatId);
    if (!room || (room.status && room.status !== LOBBY_STATES.OPEN)) {
      return ctx.answerCbQuery('Kutish zali yopilgan!', { show_alert: true }).catch(() => {});
    }

    const canManage = await canManageLobbyOrGame(ctx, chatId, ctx.from.id, room.initiatorId);
    if (!canManage) {
      return ctx.answerCbQuery('⚠️ Faqat test muallifi yoki guruh admini ishga tushira oladi!', { show_alert: true }).catch(() => {});
    }

    if (Object.keys(room.readyUsers).length < 2) {
      return ctx.answerCbQuery("⚠️ O'yinni boshlash uchun kamida 2 kishi qo'shilishi kerak!", { show_alert: true }).catch(() => {});
    }

    // CON-005: Atomically transition OPEN -> STARTING and remove waiting room under lobby lock
    room.status = LOBBY_STATES.STARTING;
    await sessionService.deleteWaitingRoom(chatId);
    const { groupTestCache } = require('./coreQuiz');
    await groupTestCache.delete(chatId);
    const { safeDelete } = require('../core/utils');
    await safeDelete(ctx); // Kutish zali xabarini o'chiramiz

    let currentBlockIdx = 0;
    let sessionQ = [];
    let testId = '';

    const { prepareShuffledQuestions, deepClone } = require('../core/questionUtils');
    const dbService = require('../services/dbService');
    const { memoryDb: memDb } = require('../core/bot');

    messageThreadId = room.messageThreadId || ctx.message?.message_thread_id || ctx.callbackQuery?.message?.message_thread_id || null;

    if (room.mode === 'marathon') {
      const subjectKey = room.testData.subject;
      
      if (room.isOfficial) {
        // Rasmiy testlar marafoni
        const blocksInfo = memDb[subjectKey] || {};
        marathonBlocks = Object.values(blocksInfo).map(b => ({
             test_id: b.test_id,
             block_name: `${b.test_id}-Blok`,
             questions: deepClone(b.questions || [])
        })).sort((a, b) => parseInt(a.test_id) - parseInt(b.test_id));
      } else {
        // UGC (Foydalanuvchi) testlar marafoni
        if (room.testData.subject_id) {
          const blocks = await dbService.getSubjectBlocks(room.testData.subject_id);
          marathonBlocks = blocks.map(t => ({
            ...t,
            questions: deepClone(t.questions || [])
          }));
        } else {
          const tests = await dbService.getUserCreatedTests(room.testData.creator_id);
          marathonBlocks = naturalSortBlocks(tests
              .filter(t => t.subject === subjectKey)
              .map(t => ({
                ...t,
                questions: deepClone(t.questions || [])
              }))
          );
        }
      }
          
      if (!marathonBlocks.length) return ctx.reply("❌ Bu fanda bloklar topilmadi.");

      sessionQ = prepareShuffledQuestions(marathonBlocks[0].questions);
      testId = marathonBlocks[0].test_id || (marathonBlocks[0].id ? `ugc_${marathonBlocks[0].id}` : marathonBlocks[0].id); // Rasmiy va UGC IDlari
      blockName = marathonBlocks[0].block_name;
    } else {
      sessionQ = prepareShuffledQuestions(deepClone(room.testData.questions || []));
      testId = room.isOfficial ? room.param.split('_').pop() : (room.testData?.id ? `ugc_${room.testData.id}` : room.testId || room.param); 
      blockName = room.testData.block_name;
    }

    readyUserIds = Object.keys(room.readyUsers || {}).map(String);
    const trackingFields = createQuizSessionFields({ isUgc: !room.isOfficial, segmentStartedAt: Date.now() });
    const totalMarathonQuestions = room.mode === 'marathon'
      ? marathonBlocks.reduce((sum, b) => sum + (Array.isArray(b.questions) ? b.questions.length : 0), 0)
      : sessionQ.length;

    // O'yin sessiyasini yaratamiz
    await sessionService.setActiveTest(chatId, {
      ...trackingFields,
      chatType: 'group',
      initiatorId: room.initiatorId,
      creatorId: room.testData?.creator_id || null,
      subjectKey: room.testData.subject,
      subjectId: room.testData.subject_id || null,
      testId: testId,
      blockName: blockName,
      messageThreadId: messageThreadId,
      sessionQuestions: sessionQ,
      qIdx: 0,
      startTime: Date.now(),
      pollId: null,
      msgId: null,
      correct: 0,
      wrong: 0,
      mistakes: [],
      consecutiveTimeouts: 0,
      groupScores: {},
      expectedParticipantsCount: readyUserIds.length,
      readyUserIds: readyUserIds,
      autoAdvance: room.autoAdvance !== false,
      finished: false,
      status: 'running',
      transitionLock: null,
      questionState: LOBBY_STATES.RUNNING,
      totalMarathonQuestions,
      
      // Marafon uchun maxsus xotira (RAM-003: compact refs without cloning all question arrays)
      isMarathon: room.mode === 'marathon',
      marathonBlocks: require('../domain/quiz/marathonBlockRefs').toMarathonBlockRefs(marathonBlocks),
      currentBlockIdx: currentBlockIdx,
      marathonGlobalScores: {} 
    });

    // CON-002: Release lobby lock BEFORE 3-second countdown and Telegram sendPoll I/O!
    lockReleased = true;
    unlock();

    const modeLabel = room.mode === 'marathon' ? `🏆 MARAFON: ${marathonBlocks.length} ta blok ketma-ket` : `📝 Bitta Blok: ${blockName}`;
    
    const startMsgOpts = { parse_mode: 'HTML' };
    if (messageThreadId) startMsgOpts.message_thread_id = messageThreadId;

    const msg = await ctx.telegram.sendMessage(
      chatId,
      `🚀 <b>Musobaqa boshlanmoqda!</b>\n\n👥 <b>Qatnashchilar:</b> ${readyUserIds.length} ta\n${modeLabel}\n\n<b>3️⃣</b>`,
      startMsgOpts
    );

    // Sanoq
    for (const emoji of ['2️⃣', '1️⃣']) {
      await new Promise(r => setTimeout(r, 1000));
      await ctx.telegram.editMessageText(chatId, msg.message_id, undefined, 
        `🚀 <b>Musobaqa boshlanmoqda!</b>\n\n👥 <b>Qatnashchilar:</b> ${readyUserIds.length} ta\n${modeLabel}\n\n<b>${emoji}</b>`, 
        { parse_mode: 'HTML' }).catch(() => {});
    }
    await new Promise(r => setTimeout(r, 1000));
    await ctx.telegram.editMessageText(chatId, msg.message_id, undefined, '🚀 <b>BOSHLADIK!</b> Diqqat qiling, javob berish uchun 30 soniya vaqtingiz bor! 🍀', { parse_mode: 'HTML' }).catch(() => {});

    // 1-savolni yuboramiz
    const { sendNextQuestion } = require('./coreQuiz');
    await sendNextQuestion(chatId, ctx.telegram);

  } catch (e) {
    logger.error('cbRoomStart error:', { error: e.message });
  } finally {
    if (!lockReleased) unlock();
  }
}

// 4. Bekor qilish tugmasi (Muallif yoki Guruh Admini uchun)
async function cbRoomCancel(ctx) {
  const chatId = ctx.chat.id;
  const unlock = await mutex.lock(`lobby:${chatId}`);
  try {
    const room = await sessionService.getWaitingRoom(chatId);
    if (!room || (room.status && room.status !== LOBBY_STATES.OPEN)) {
      return ctx.answerCbQuery('Kutish zali allaqachon yopilgan.', { show_alert: true }).catch(() => {});
    }

    const canManage = await canManageLobbyOrGame(ctx, chatId, ctx.from.id, room.initiatorId);
    if (!canManage) {
      return ctx.answerCbQuery('⚠️ Faqat test muallifi yoki guruh admini bekor qila oladi!', { show_alert: true }).catch(() => {});
    }

    room.status = LOBBY_STATES.CANCELLED;
    await sessionService.deleteWaitingRoom(chatId);
    await safeDelete(ctx);
    await ctx.reply("❌ Musobaqa bekor qilindi.");
  } catch (e) {
    logger.error('cbRoomCancel error:', { error: e.message });
  } finally {
    unlock();
  }
}
// 5. Marafonda keyingi blokni boshlash tugmasi (Muallif yoki Guruh Admini uchun)
async function cbRoomNextBlock(ctx) {
  const chatId = ctx.chat.id;
  const unlock = await mutex.lock(`room_next:${chatId}`);
  try {
     const session = await sessionService.getActiveTest(chatId);
     if (!session || !session.isMarathon) return ctx.answerCbQuery("Test topilmadi", {show_alert: true}).catch(()=>{});
     
     const canManage = await canManageLobbyOrGame(ctx, chatId, ctx.from.id, session.initiatorId);
     if (!canManage) {
         return ctx.answerCbQuery("⚠️ Faqat test muallifi yoki guruh admini keyingi blokni boshlay oladi!", {show_alert: true}).catch(()=>{});
     }

     if (session.questionState !== "PREPARING" || session.questionState === "ACTIVE" || session.qIdx > 0) {
         return ctx.answerCbQuery("⚠️ Ushbu blok allaqachon boshlangan!", {show_alert: true}).catch(()=>{});
     }

     session.questionState = "STARTING";
     session.segmentStartedAt = Date.now();
     bumpRevision(session);
     await sessionService.setActiveTest(chatId, session);

     try {
       const { quizTimerQueue } = require('../jobs/queues');
       await quizTimerQueue.getJob(`marathon_wait:${chatId}:${session.currentBlockIdx}`).then(j => j && j.remove()).catch(() => {});
     } catch {}

     await ctx.answerCbQuery().catch(()=>{});
     const { safeDelete } = require('../core/utils');
     await safeDelete(ctx); // Tugmali xabarni o'chiramiz

     const nextBlock = session.marathonBlocks?.[session.currentBlockIdx] || {};
     const blockName = nextBlock.block_name || `${session.currentBlockIdx + 1}-Blok`;
     const nextBlockOpts = { parse_mode: "HTML" };
     if (session.messageThreadId) nextBlockOpts.message_thread_id = session.messageThreadId;
     await ctx.telegram.sendMessage(chatId, `🚀 <b>${session.currentBlockIdx + 1}-Blok (${blockName}) boshlanmoqda!</b>\n\nDiqqatni jamlang!`, nextBlockOpts);
     
     const { sendNextQuestion } = require('./coreQuiz');
     await sendNextQuestion(chatId, ctx.telegram);
  } catch(e) {
     logger.error('cbRoomNextBlock err:', { error: e.message });
  } finally {
     unlock();
  }
}
module.exports = { 
  LOBBY_STATES,
  createLobby, 
  cbRoomReady, 
  cbRoomToggleAuto,
  cbRoomStart, 
  cbRoomCancel,
  cbRoomNextBlock,
  canManageLobbyOrGame,
};