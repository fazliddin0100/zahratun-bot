const path = require('path');
const TelegramBot = require('node-telegram-bot-api');
const { createClient } = require('@supabase/supabase-js');
const dotenv = require('dotenv');

const repoRoot = path.join(__dirname, '..');
dotenv.config({ path: path.join(repoRoot, '.env') });
dotenv.config({ path: path.join(repoRoot, '.env.local'), override: true });
dotenv.config({ path: path.join(__dirname, '.env'), override: true });

const token = process.env.TELEGRAM_BOT_TOKEN;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!token) {
  console.error('TELEGRAM_BOT_TOKEN .env da kerak.');
  process.exit(1);
}
if (!supabaseUrl || !supabaseKey) {
  console.error(
    'Supabase: NEXT_PUBLIC_SUPABASE_URL (yoki SUPABASE_URL) va SUPABASE_SERVICE_ROLE_KEY kerak.',
  );
  process.exit(1);
}

const keyTrim = supabaseKey.trim();
if (keyTrim.startsWith('sb_publishable_')) {
  console.error(
    '[Supabase] `sb_publishable_...` service_role emas. Dashboard → API → service_role kalitini qo‘ying.',
  );
}

const supabase = createClient(supabaseUrl, supabaseKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const bot = new TelegramBot(token, { polling: true });

/** Ro‘yxatdan o‘tish (xotira) */
const regSessions = new Map();

const MAIN_KB = {
  keyboard: [[{ text: '📋 Vazifalar' }, { text: '📝 Ro‘yxatdan o‘tish' }]],
  resize_keyboard: true,
};

const CONTACT_KB = {
  keyboard: [[{ text: '📱 Telefon raqamni yuborish', request_contact: true }]],
  resize_keyboard: true,
  one_time_keyboard: true,
};

const REMOVE_KB = { remove_keyboard: true };

function yesNoInline() {
  return {
    inline_keyboard: [[
      { text: 'Ha', callback_data: 'a:yes' },
      { text: 'Yo‘q', callback_data: 'a:no' },
    ]],
  };
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function parseChecklist(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === 'string');
}

function stripLeadingEmojiLabel(label) {
  const chars = [...String(label)];
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    if (ch === ' ' || ch === '\t') {
      i++;
      continue;
    }
    const cp = ch.codePointAt(0);
    if (ch === '\u200d' || ch === '\ufe0f') {
      i++;
      continue;
    }
    if (
      (cp >= 0x1f300 && cp <= 0x1faf6) ||
      (cp >= 0x2600 && cp <= 0x27bf) ||
      (cp >= 0x1f600 && cp <= 0x1f64f) ||
      (cp >= 0x1f680 && cp <= 0x1f6ff) ||
      (cp >= 0x1f1e6 && cp <= 0x1f1ff)
    ) {
      i++;
      continue;
    }
    break;
  }
  return chars.slice(i).join('').trimStart();
}

function effectiveChecklistIndices(stored, fullLen) {
  if (fullLen <= 0) return [];
  if (!Array.isArray(stored) || stored.length === 0) {
    return Array.from({ length: fullLen }, (_, i) => i);
  }
  const seen = new Set();
  const ordered = [];
  for (const x of stored) {
    const n = Number(x);
    if (!Number.isInteger(n) || n < 0 || n >= fullLen) continue;
    if (seen.has(n)) continue;
    seen.add(n);
    ordered.push(n);
  }
  return ordered.length > 0 ? ordered : Array.from({ length: fullLen }, (_, i) => i);
}

function truncateBtnLabel(text, max = 58) {
  const t = String(text || '').trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
}

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return null;
  return `+${digits}`;
}

function getRegSession(userId) {
  let s = regSessions.get(userId);
  if (!s) {
    s = { step: 'idle' };
    regSessions.set(userId, s);
  }
  return s;
}

async function loadBotSession(telegramUserId) {
  const { data, error } = await supabase
    .from('telegram_bot_sessions')
    .select('payload')
    .eq('telegram_user_id', telegramUserId)
    .maybeSingle();
  if (error || !data?.payload) return null;
  const p = data.payload;
  if (typeof p !== 'object' || p === null || p.flow !== 'answering' || p.v !== 2) return null;
  return p;
}

async function saveBotSession(telegramUserId, payload) {
  await supabase.from('telegram_bot_sessions').upsert(
    {
      telegram_user_id: telegramUserId,
      payload,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'telegram_user_id' },
  );
}

async function clearBotSession(telegramUserId) {
  await supabase.from('telegram_bot_sessions').delete().eq('telegram_user_id', telegramUserId);
}

function dbChecklistIndex(sess) {
  return sess.checklistIndices[sess.stepIndex];
}

async function getInspectorByTelegramUserId(uid) {
  const { data, error } = await supabase
    .from('inspectors')
    .select('id, full_name, direction_id, is_active, telegram_user_id')
    .eq('telegram_user_id', uid)
    .maybeSingle();
  if (error || !data || !data.is_active) return null;
  return data;
}

async function getDirectionQuestions(directionId) {
  const { data, error } = await supabase
    .from('inspection_directions')
    .select('checklist')
    .eq('id', directionId)
    .single();
  if (error || !data) return [];
  return parseChecklist(data.checklist).map((q) => stripLeadingEmojiLabel(q));
}

async function listPendingInspections(inspector) {
  const { data: dirRow, error: dirErr } = await supabase
    .from('inspection_directions')
    .select('checklist')
    .eq('id', inspector.direction_id)
    .single();
  if (dirErr || !dirRow) return [];

  const fullLen = parseChecklist(dirRow.checklist).length;
  if (fullLen === 0) return [];

  const { data: inspections, error: insErr } = await supabase
    .from('branch_inspections')
    .select('id, inspected_at, due_at, notes, branch_id, branches(name), telegram_assignment_checklist_indices')
    .eq('inspector_id', inspector.id)
    .order('inspected_at', { ascending: false })
    .limit(40);

  if (insErr) {
    console.error('listPendingInspections branch_inspections:', insErr.message);
    return [];
  }
  if (!inspections?.length) return [];

  const out = [];
  for (const row of inspections) {
    const insId = row.id;
    const branchRel = row.branches;
    const branchName = Array.isArray(branchRel) ? branchRel[0]?.name : branchRel?.name;
    const name = branchName ?? 'Filial';
    const indices = effectiveChecklistIndices(row.telegram_assignment_checklist_indices, fullLen);
    const totalQuestions = indices.length;

    const { count, error: cErr } = await supabase
      .from('inspection_answers')
      .select('id', { count: 'exact', head: true })
      .eq('inspection_id', insId)
      .eq('direction_id', inspector.direction_id)
      .not('answer_yes', 'is', null)
      .in('checklist_index', indices);

    if (cErr) continue;
    const answeredCount = count ?? 0;
    if (answeredCount < totalQuestions) {
      out.push({
        id: insId,
        branch_name: name,
        answeredCount,
        totalQuestions,
      });
    }
  }
  return out;
}

async function getFirstUnansweredStep(inspectionId, directionId, checklistIndices) {
  if (!checklistIndices.length) return null;
  const { data: rows } = await supabase
    .from('inspection_answers')
    .select('checklist_index, answer_yes')
    .eq('inspection_id', inspectionId)
    .eq('direction_id', directionId);

  const answered = new Set();
  for (const r of rows ?? []) {
    if (r.answer_yes !== null && r.answer_yes !== undefined) {
      answered.add(r.checklist_index);
    }
  }
  for (let step = 0; step < checklistIndices.length; step++) {
    if (!answered.has(checklistIndices[step])) return step;
  }
  return null;
}

async function getAssignmentIndices(inspectionId) {
  const { data, error } = await supabase
    .from('branch_inspections')
    .select('telegram_assignment_checklist_indices')
    .eq('id', inspectionId)
    .maybeSingle();
  if (error || !data) return null;
  return data.telegram_assignment_checklist_indices;
}

async function verifyInspectionForInspector(inspectionId, inspectorId) {
  const { data, error } = await supabase
    .from('branch_inspections')
    .select('id, inspector_id')
    .eq('id', inspectionId)
    .maybeSingle();
  if (error || !data) return { ok: false, reason: 'Vazifa topilmadi.' };
  if (data.inspector_id !== inspectorId) return { ok: false, reason: 'Bu vazifa sizga tegishli emas.' };
  return { ok: true };
}

async function upsertAnswerYesNo(params) {
  const { error } = await supabase.from('inspection_answers').upsert(
    {
      inspection_id: params.inspectionId,
      direction_id: params.directionId,
      checklist_index: params.checklistIndex,
      answer_yes: params.answerYes,
      photo_urls: [],
      comment: null,
    },
    { onConflict: 'inspection_id,direction_id,checklist_index' },
  );
  if (error) throw new Error(error.message);
}

async function setComment(params) {
  const { data: existing } = await supabase
    .from('inspection_answers')
    .select('answer_yes, photo_urls')
    .eq('inspection_id', params.inspectionId)
    .eq('direction_id', params.directionId)
    .eq('checklist_index', params.checklistIndex)
    .maybeSingle();

  const answerYes = existing?.answer_yes ?? false;
  const photos = existing?.photo_urls ?? [];

  const { error } = await supabase.from('inspection_answers').upsert(
    {
      inspection_id: params.inspectionId,
      direction_id: params.directionId,
      checklist_index: params.checklistIndex,
      answer_yes: answerYes,
      photo_urls: photos,
      comment: params.comment,
    },
    { onConflict: 'inspection_id,direction_id,checklist_index' },
  );
  if (error) throw new Error(error.message);
}

async function appendPhotoUrl(params) {
  const { data: row } = await supabase
    .from('inspection_answers')
    .select('photo_urls, answer_yes, comment')
    .eq('inspection_id', params.inspectionId)
    .eq('direction_id', params.directionId)
    .eq('checklist_index', params.checklistIndex)
    .maybeSingle();

  const ay = row?.answer_yes;
  if (ay === null || ay === undefined) {
    throw new Error("Avval savolga Ha yoki Yo‘q deb javob bering.");
  }
  const prev = row?.photo_urls ?? [];
  const next = prev.includes(params.url) ? prev : [...prev, params.url];

  const { error } = await supabase.from('inspection_answers').upsert(
    {
      inspection_id: params.inspectionId,
      direction_id: params.directionId,
      checklist_index: params.checklistIndex,
      answer_yes: ay,
      photo_urls: next,
      comment: row?.comment ?? null,
    },
    { onConflict: 'inspection_id,direction_id,checklist_index' },
  );
  if (error) throw new Error(error.message);
}

async function uploadInspectionPhoto(params) {
  const storagePath = `${params.inspectionId}/${params.directionId}/${params.checklistIndex}_${Date.now()}.${params.extension}`;
  const { error: upErr } = await supabase.storage.from('inspection-photos').upload(storagePath, params.bytes, {
    contentType: params.contentType,
    upsert: false,
  });
  if (upErr) throw new Error(upErr.message);
  const { data: pub } = supabase.storage.from('inspection-photos').getPublicUrl(storagePath);
  const url = pub?.publicUrl;
  if (!url) throw new Error('URL olinmadi');
  await appendPhotoUrl({
    inspectionId: params.inspectionId,
    directionId: params.directionId,
    checklistIndex: params.checklistIndex,
    url,
  });
  return url;
}

function formatQuestion(branchName, stepIdx, totalSteps, text) {
  return (
    `<b>${escapeHtml(branchName)}</b>\n` +
    `Savol ${stepIdx + 1}/${totalSteps}\n\n` +
    `${escapeHtml(text)}\n\n` +
    `Javob:`
  );
}

async function sendNextQuestion(chatId, sess) {
  const questions = await getDirectionQuestions(sess.directionId);
  const idx = dbChecklistIndex(sess);
  const q = questions[idx];
  if (!q) return;
  await bot.sendMessage(chatId, formatQuestion(sess.branchName, sess.stepIndex, sess.checklistIndices.length, q), {
    parse_mode: 'HTML',
    reply_markup: yesNoInline(),
  });
}

async function advanceAfterComment(userId, chatId, sess) {
  const nextStep = await getFirstUnansweredStep(sess.inspectionId, sess.directionId, sess.checklistIndices);
  if (nextStep === null) {
    await clearBotSession(userId);
    await bot.sendMessage(
      chatId,
      '✅ <b>Vazifa yakunlandi.</b> Rahmat!\n\n📋 Vazifalar — boshqa topshiriqlar',
      { parse_mode: 'HTML', reply_markup: MAIN_KB },
    );
    return;
  }
  const nextSess = { ...sess, stepIndex: nextStep, phase: 'yes_no' };
  await saveBotSession(userId, nextSess);
  await sendNextQuestion(chatId, nextSess);
}

async function showVazifalar(chatId, userId) {
  const insp = await getInspectorByTelegramUserId(userId);
  if (!insp) {
    await bot.sendMessage(
      chatId,
      'Siz ro‘yxatdan o‘tmagansiz. 📝 Ro‘yxatdan o‘tish yoki /start',
      { reply_markup: MAIN_KB },
    );
    return;
  }
  const pending = await listPendingInspections(insp);
  if (pending.length === 0) {
    await bot.sendMessage(
      chatId,
      'Hozircha bajarilmagan vazifa yo‘q. Admin topshirig‘i yuborgach, qayta «📋 Vazifalar» ni bosing.',
      { reply_markup: MAIN_KB },
    );
    return;
  }
  const rows = pending.slice(0, 8).map((p) => {
    const label = `${p.branch_name.slice(0, 18)}${p.branch_name.length > 18 ? '…' : ''} (${p.answeredCount}/${p.totalQuestions})`;
    return [{ text: truncateBtnLabel(label, 64), callback_data: `task:${p.id}` }];
  });
  await bot.sendMessage(chatId, '<b>Kutilayotgan tekshiruvlar</b>\n\nFilialni tanlang — ketma-ket Ha/Yo‘q, rasm, izoh.', {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: rows },
  });
}

async function handleStart(msg) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  await clearBotSession(userId);
  const insp = await getInspectorByTelegramUserId(userId);
  if (insp) {
    await bot.sendMessage(
      chatId,
      `Salom, <b>${escapeHtml(insp.full_name)}</b>!\n\n` +
        '📋 <b>Vazifalar</b> — topshiriqlar ro‘yxati.\n' +
        '📝 <b>Ro‘yxatdan o‘tish</b> — ma’lumotlarni yangilash (telefon qayta).',
      { parse_mode: 'HTML', reply_markup: MAIN_KB },
    );
    return;
  }

  const s = getRegSession(userId);
  s.step = 'await_contact';
  delete s.phone;
  delete s.fullName;

  await bot.sendMessage(
    chatId,
    'Xush kelibsiz Zahratun kompaniyasining nazorat botiga.\n\n' +
      'Davom etish uchun telefon raqamingizni yuboring (tugma orqali).',
    { reply_markup: CONTACT_KB },
  );
}

async function handleBekor(userId, chatId) {
  await clearBotSession(userId);
  await bot.sendMessage(chatId, 'Ketma-ketlik to‘xtatildi. 📋 Vazifalar', { reply_markup: MAIN_KB });
}

async function handleOtkazish(userId, chatId) {
  const sess = await loadBotSession(userId);
  if (!sess || sess.flow !== 'answering') {
    await bot.sendMessage(chatId, 'Faol savol jarayoni yo‘q.');
    return;
  }
  if (sess.phase === 'photo') {
    const next = { ...sess, phase: 'comment' };
    await saveBotSession(userId, next);
    await bot.sendMessage(chatId, 'Rasm o‘tkazildi. Izoh yozing yoki yana /otkazish.');
    return;
  }
  if (sess.phase === 'comment') {
    await setComment({
      inspectionId: sess.inspectionId,
      directionId: sess.directionId,
      checklistIndex: dbChecklistIndex(sess),
      comment: null,
    });
    await advanceAfterComment(userId, chatId, sess);
    return;
  }
  await bot.sendMessage(chatId, 'Bu bosqichda /otkazish qo‘llanmaydi. Avval Ha yoki Yo‘q tugmasini bosing.');
}

async function fetchDirections() {
  const { data, error } = await supabase
    .from('inspection_directions')
    .select('id, title, sort_order')
    .order('sort_order', { ascending: true });
  if (error) return { directions: [], error: error.message };
  return { directions: data ?? [], error: null };
}

function directionKeyboard(directions) {
  const rows = directions.map((d) => [
    { text: truncateBtnLabel(d.title), callback_data: `d:${d.id}` },
  ]);
  return { inline_keyboard: rows };
}

bot.on('callback_query', async (query) => {
  const userId = query.from?.id;
  const chatId = query.message?.chat?.id;
  const data = query.data;
  if (!userId || !chatId || !data) {
    try {
      await bot.answerCallbackQuery({ callback_query_id: query.id, text: 'Xato' });
    } catch (_) {}
    return;
  }

  if (data.startsWith('task:')) {
    const insId = data.slice(5);
    const insp = await getInspectorByTelegramUserId(userId);
    if (!insp) {
      await bot.answerCallbackQuery({ callback_query_id: query.id, text: 'Ruxsat yo‘q' });
      return;
    }
    const v = await verifyInspectionForInspector(insId, insp.id);
    if (!v.ok) {
      await bot.answerCallbackQuery({ callback_query_id: query.id, text: v.reason });
      return;
    }
    const questions = await getDirectionQuestions(insp.direction_id);
    if (!questions.length) {
      await bot.answerCallbackQuery({ callback_query_id: query.id, text: 'Checklist bo‘sh' });
      return;
    }
    const stored = await getAssignmentIndices(insId);
    const checklistIndices = effectiveChecklistIndices(stored, questions.length);
    if (!checklistIndices.length) {
      await bot.answerCallbackQuery({ callback_query_id: query.id, text: 'Vazifada savol yo‘q' });
      return;
    }
    const firstStep = await getFirstUnansweredStep(insId, insp.direction_id, checklistIndices);
    if (firstStep === null) {
      await bot.answerCallbackQuery({ callback_query_id: query.id, text: 'Yakunlangan' });
      await bot.sendMessage(chatId, 'Bu vazifa allaqachon to‘liq bajarilgan.');
      return;
    }
    const pending = await listPendingInspections(insp);
    const task = pending.find((p) => p.id === insId);
    const branchName = task?.branch_name ?? 'Filial';

    const newSess = {
      v: 2,
      flow: 'answering',
      inspectionId: insId,
      branchName,
      directionId: insp.direction_id,
      checklistIndices,
      stepIndex: firstStep,
      phase: 'yes_no',
    };
    await saveBotSession(userId, newSess);
    await bot.answerCallbackQuery({ callback_query_id: query.id });
    const qText = questions[checklistIndices[firstStep]];
    await bot.sendMessage(chatId, formatQuestion(branchName, firstStep, checklistIndices.length, qText), {
      parse_mode: 'HTML',
      reply_markup: yesNoInline(),
    });
    return;
  }

  if (data === 'a:yes' || data === 'a:no') {
    const sess = await loadBotSession(userId);
    if (!sess || sess.phase !== 'yes_no') {
      await bot.answerCallbackQuery({ callback_query_id: query.id, text: 'Eski tugma' });
      return;
    }
    const yes = data === 'a:yes';
    try {
      await upsertAnswerYesNo({
        inspectionId: sess.inspectionId,
        directionId: sess.directionId,
        checklistIndex: dbChecklistIndex(sess),
        answerYes: yes,
      });
    } catch (e) {
      await bot.answerCallbackQuery({ callback_query_id: query.id, text: 'Xatolik' });
      await bot.sendMessage(chatId, `Saqlashda xato: ${e.message}`);
      return;
    }
    const next = { ...sess, phase: 'photo' };
    await saveBotSession(userId, next);
    await bot.answerCallbackQuery({ callback_query_id: query.id, text: yes ? 'Ha' : 'Yo‘q' });
    await bot.sendMessage(chatId, 'Javob qayd etildi.\n\nIxtiyoriy: fotosurat yuboring yoki /otkazish.');
    return;
  }

  if (!data.startsWith('d:')) {
    try {
      await bot.answerCallbackQuery({ callback_query_id: query.id, text: 'Noto‘g‘ri' });
    } catch (_) {}
    return;
  }

  const directionId = data.slice(2);
  const s = getRegSession(userId);
  if (s.step !== 'await_direction' || !s.phone || !s.fullName) {
    await bot.answerCallbackQuery({
      callback_query_id: query.id,
      text: 'Avval ro‘yxatdan o‘ting',
      show_alert: true,
    });
    return;
  }
  const username = query.from.username ? query.from.username.replace(/^@/, '') : null;
  const row = {
    telegram_user_id: userId,
    telegram_phone: s.phone,
    telegram_username: username,
    full_name: s.fullName,
    direction_id: directionId,
    is_active: true,
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabase.from('inspectors').upsert(row, { onConflict: 'telegram_user_id' });
  if (error) {
    console.error('inspectors upsert:', error.message);
    await bot.answerCallbackQuery({
      callback_query_id: query.id,
      text: 'Saqlashda xato',
      show_alert: true,
    });
    return;
  }
  await bot.answerCallbackQuery({ callback_query_id: query.id, text: 'Saqlandi' });
  regSessions.delete(userId);
  await bot.sendMessage(
    chatId,
    '✅ Ro‘yxatdan muvaffaqiyatli o‘tdingiz.\n\n' +
      `Telefon: ${row.telegram_phone}\n` +
      `Ism: ${row.full_name}\n\n` +
      'Endi «📋 Vazifalar» orqali topshiriqlarni oching.',
    { reply_markup: MAIN_KB },
  );
});

bot.on('message', async (msg) => {
  const userId = msg.from?.id;
  const chatId = msg.chat?.id;
  if (!userId || !chatId) return;

  const textRaw = msg.text?.trim() ?? '';

  if (textRaw.startsWith('/')) {
    const cmd = textRaw.split(/\s+/)[0];
    if (cmd === '/start' || cmd.startsWith('/start@')) {
      await handleStart(msg);
      return;
    }
    if (cmd === '/about') {
      await bot.sendMessage(
        chatId,
        'Bu bot Zahratun filiallarini tekshirish va tekshiruvchilarni ro‘yxatdan o‘tkazish uchun.',
        { reply_markup: MAIN_KB },
      );
      return;
    }
    if (cmd === '/vazifalar' || cmd.startsWith('/vazifalar@')) {
      await showVazifalar(chatId, userId);
      return;
    }
    if (cmd === '/bekor') {
      await handleBekor(userId, chatId);
      return;
    }
    if (cmd === '/otkazish') {
      await handleOtkazish(userId, chatId);
      return;
    }
  }

  if (textRaw === '📋 Vazifalar') {
    await showVazifalar(chatId, userId);
    return;
  }
  if (textRaw === '📝 Ro‘yxatdan o‘tish') {
    const s = getRegSession(userId);
    s.step = 'await_contact';
    delete s.phone;
    delete s.fullName;
    await clearBotSession(userId);
    await bot.sendMessage(
      chatId,
      'Ro‘yxatdan o‘tish: telefon raqamingizni yuboring.',
      { reply_markup: CONTACT_KB },
    );
    return;
  }

  const botSess = await loadBotSession(userId);
  if (botSess?.flow === 'answering') {
    if (msg.photo && botSess.phase === 'photo') {
      const best = msg.photo[msg.photo.length - 1];
      if (!best) return;
      try {
        const file = await bot.getFileLink(best.file_id);
        const res = await fetch(file);
        if (!res.ok) throw new Error('Telegramdan yuklab bo‘lmadi');
        const buf = new Uint8Array(await res.arrayBuffer());
        const lower = String(file).toLowerCase();
        const ext = lower.includes('.png') ? 'png' : lower.includes('.webp') ? 'webp' : 'jpg';
        const ct = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
        await uploadInspectionPhoto({
          inspectionId: botSess.inspectionId,
          directionId: botSess.directionId,
          checklistIndex: dbChecklistIndex(botSess),
          bytes: buf,
          contentType: ct,
          extension: ext,
        });
      } catch (e) {
        await bot.sendMessage(chatId, `Rasmni saqlab bo‘lmadi: ${e.message}`);
        return;
      }
      const next = { ...botSess, phase: 'comment' };
      await saveBotSession(userId, next);
      await bot.sendMessage(chatId, 'Rasm saqlandi. Izoh yozing yoki /otkazish.');
      return;
    }
    if (textRaw && botSess.phase === 'photo') {
      await bot.sendMessage(chatId, 'Bu bosqichda rasm yuboring yoki /otkazish.');
      return;
    }
    if (textRaw && botSess.phase === 'comment') {
      try {
        await setComment({
          inspectionId: botSess.inspectionId,
          directionId: botSess.directionId,
          checklistIndex: dbChecklistIndex(botSess),
          comment: textRaw || null,
        });
      } catch (e) {
        await bot.sendMessage(chatId, `Izohni saqlab bo‘lmadi: ${e.message}`);
        return;
      }
      await advanceAfterComment(userId, chatId, botSess);
      return;
    }
    if (textRaw && botSess.phase === 'yes_no') {
      await bot.sendMessage(chatId, 'Ha yoki Yo‘q tugmasini bosing.');
      return;
    }
    return;
  }

  const s = getRegSession(userId);

  if (msg.contact) {
    const c = msg.contact;
    if (c.user_id != null && c.user_id !== userId) {
      await bot.sendMessage(chatId, 'Faqat o‘z telefon raqamingizni yuboring.', { reply_markup: CONTACT_KB });
      return;
    }
    const phone = normalizePhone(c.phone_number);
    if (!phone || phone.replace(/\D/g, '').length < 7) {
      await bot.sendMessage(chatId, 'Telefon noto‘g‘ri.', { reply_markup: CONTACT_KB });
      return;
    }
    s.phone = phone;
    s.step = 'await_full_name';
    await bot.sendMessage(
      chatId,
      'Rahmat. Endi to‘liq ism-sharifingizni yozing.\n\n' +
        'Namuna: <b>Abdullayev Abdulla Abdullayevich</b>',
      { parse_mode: 'HTML', reply_markup: REMOVE_KB },
    );
    return;
  }

  if (s.step === 'await_contact') {
    await bot.sendMessage(chatId, 'Telefonni pastdagi tugma orqali yuboring.', { reply_markup: CONTACT_KB });
    return;
  }

  if (s.step === 'await_full_name') {
    const parts = textRaw.split(/\s+/).filter(Boolean);
    if (parts.length < 3) {
      await bot.sendMessage(
        chatId,
        'Kamida uchta so‘z: ism, familiya, otasining ismi.',
      );
      return;
    }
    s.fullName = textRaw;
    s.step = 'await_direction';
    const { directions, error: dirErr } = await fetchDirections();
    if (dirErr) {
      s.step = 'await_full_name';
      await bot.sendMessage(chatId, 'Yo‘nalishlar yuklanmadi. Keyinroq urinib ko‘ring.');
      return;
    }
    if (!directions.length) {
      s.step = 'await_full_name';
      await bot.sendMessage(chatId, 'Yo‘nalishlar aniqlanmadi.');
      return;
    }
    await bot.sendMessage(chatId, 'Yo‘nalishni tanlang:', { reply_markup: directionKeyboard(directions) });
    return;
  }

  if (s.step === 'await_direction') {
    await bot.sendMessage(chatId, 'Yo‘nalishni tugmalar orqali tanlang.');
    return;
  }

  await bot.sendMessage(
    chatId,
    'Buyruqlar: /start — bosh menyu, /vazifalar — topshiriqlar',
    { reply_markup: MAIN_KB },
  );
});

console.log('Zahratun bot ishga tushdi (polling + vazifalar + tugmalar).');
