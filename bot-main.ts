import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import express from 'express';
import { Bot, InlineKeyboard, Keyboard } from 'grammy';
import path from 'path';

const app = express();
const port = process.env.PORT || 8000;

const root = path.join(__dirname, '..');
dotenv.config({ path: path.join(root, '.env') });
dotenv.config({ path: path.join(root, '.env.local'), override: true });
dotenv.config({ path: path.join(__dirname, '.env'), override: true });

const TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? '';
const SUPABASE_URL =
  process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? '';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const PHOTO_BUCKET = process.env.SUPABASE_PHOTO_BUCKET ?? 'inspection-photos';

if (!TOKEN) throw new Error('TELEGRAM_BOT_TOKEN topilmadi');
if (!SUPABASE_URL || !SUPABASE_KEY) throw new Error('Supabase env yetishmaydi');

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const bot = new Bot(TOKEN);

type Phase = 'yes_no' | 'photo' | 'comment';
type Session = {
  taskId: number;
  checklistId: number;
  branchName: string;
  itemIds: number[];
  stepIndex: number;
  phase: Phase;
};

type NamedRecord = { name?: string } | null;
type TitledRecord = { title?: string } | null;

function firstBranchName(value: unknown): string | null {
  if (Array.isArray(value)) {
    const first = value[0] as NamedRecord;
    return first?.name ?? null;
  }
  const single = value as NamedRecord;
  return single?.name ?? null;
}

function firstChecklistTitle(value: unknown): string | null {
  if (Array.isArray(value)) {
    const first = value[0] as TitledRecord;
    return first?.title ?? null;
  }
  const single = value as TitledRecord;
  return single?.title ?? null;
}

type BranchInfo = { name: string } | null;
type ChecklistInfo = { title: string } | null;
type PendingTask = {
  id: number;
  checklist_id: number;
  branches: BranchInfo | BranchInfo[];
  checklists: ChecklistInfo | ChecklistInfo[];
};

const sessions = new Map<number, Session>();
const seenUpdates = new Set<number>();
let bucketReady = false;

const MAIN_KB = new Keyboard()
  .text('📋 Vazifalar')
  .row()
  .text("📝 Ro'yxatdan o'tish")
  .resized();
const CONTACT_KB = new Keyboard()
  .requestContact('📱 Telefon raqamni yuborish')
  .resized()
  .oneTime();

function yesNoKb(taskId: number, itemId: number) {
  return new InlineKeyboard()
    .text('Ha', `ans:${taskId}:${itemId}:yes`)
    .text("Yo'q", `ans:${taskId}:${itemId}:no`);
}

function storedUzPhone(raw: string): string | null {
  const d = String(raw ?? '').replace(/\D/g, '');
  if (!d) return null;
  if (d.startsWith('998') && d.length === 12) return d;
  if (d.length === 9) return `998${d}`;
  return null;
}

async function ensureBucket() {
  if (bucketReady) return;
  const { data } = await supabase.storage.listBuckets();
  if (!(data ?? []).some((b) => b.name === PHOTO_BUCKET)) {
    const { error } = await supabase.storage.createBucket(PHOTO_BUCKET, {
      public: true,
    });
    if (error && !/already exists/i.test(error.message))
      throw new Error(error.message);
  }
  bucketReady = true;
}

async function employeeByTelegram(userId: number) {
  const { data } = await supabase
    .from('employees')
    .select('id, full_name')
    .eq('telegram_user_id', userId)
    .eq('is_active', true)
    .maybeSingle();
  return data ?? null;
}

async function registerPhone(phoneRaw: string, chatId: number, userId: number) {
  const phone = storedUzPhone(phoneRaw);
  if (!phone) return "Telefon noto'g'ri.";
  const { data: emp } = await supabase
    .from('employees')
    .select('id, full_name')
    .eq('phone', phone)
    .eq('is_active', true)
    .maybeSingle();
  if (!emp) return "Siz ro'yxatdan o'tmagansiz, adminga murojaat qiling";
  await supabase
    .from('employees')
    .update({
      telegram_chat_id: chatId,
      telegram_user_id: userId,
      telegram_registered_at: new Date().toISOString(),
    })
    .eq('id', emp.id);
  return `Zahratun control botiga xush kelibsiz hurmatli ${emp.full_name}`;
}

async function pendingTasks(employeeId: number) {
  const { data } = await supabase
    .from('checklist_execution_tasks')
    .select('id, checklist_id, branches(name), checklists(title)')
    .eq('employee_id', employeeId)
    .in('status', ['new', 'in_progress'])
    .order('created_at', { ascending: false });
  return data ?? [];
}

async function checklistItems(checklistId: number) {
  const { data } = await supabase
    .from('checklist_items')
    .select('id, question_text')
    .eq('checklist_id', checklistId)
    .eq('is_active', true)
    .order('sort_order', { ascending: true });
  return data ?? [];
}

async function firstUnanswered(taskId: number, itemIds: number[]) {
  const { data } = await supabase
    .from('checklist_execution_answers')
    .select('checklist_item_id, answer_yes')
    .eq('task_id', taskId);
  const answered = new Set<number>();
  for (const r of data ?? [])
    if (r.answer_yes !== null) answered.add(Number(r.checklist_item_id));
  for (const id of itemIds) if (!answered.has(id)) return id;
  return null;
}

function curItemId(s: Session) {
  return s.itemIds[s.stepIndex];
}

async function askQuestion(chatId: number, s: Session) {
  const { data: item } = await supabase
    .from('checklist_items')
    .select('question_text')
    .eq('id', curItemId(s))
    .maybeSingle();
  if (!item) return;
  await bot.api.sendMessage(
    chatId,
    `${s.branchName}\nSavol ${s.stepIndex + 1}/${s.itemIds.length}\n\n${item.question_text}\n\nJavob:`,
    { reply_markup: yesNoKb(s.taskId, curItemId(s)) },
  );
}

async function nextOrDone(userId: number, chatId: number) {
  const s = sessions.get(userId);
  if (!s) return;
  const next = s.stepIndex + 1;
  if (next >= s.itemIds.length) {
    await supabase
      .from('checklist_execution_tasks')
      .update({ status: 'done', completed_at: new Date().toISOString() })
      .eq('id', s.taskId);
    sessions.delete(userId);
    await bot.api.sendMessage(chatId, "✅ Siz vazifani bajarib bo'ldingiz.", {
      reply_markup: MAIN_KB,
    });
    return;
  }
  s.stepIndex = next;
  s.phase = 'yes_no';
  sessions.set(userId, s);
  await askQuestion(chatId, s);
}

bot.use(async (ctx, next) => {
  if (seenUpdates.has(ctx.update.update_id)) return;
  seenUpdates.add(ctx.update.update_id);
  await next();
});

bot.command('start', async (ctx) => {
  const u = ctx.from?.id;
  if (!u) return;
  sessions.delete(u);
  await ctx.reply(
    'Xush kelibsiz Zahratun kompaniyasining nazorat botiga.\n\nDavom etish uchun telefon raqamingizni yuboring (tugma orqali).',
    { reply_markup: CONTACT_KB },
  );
});

bot.command('vazifalar', async (ctx) => {
  const u = ctx.from?.id;
  if (!u) return;
  const emp = await employeeByTelegram(u);
  if (!emp)
    return void ctx.reply("Siz ro'yxatdan o'tmagansiz. /start ni bosing.");
  const tasks = await pendingTasks(emp.id);
  if (!tasks.length)
    return void ctx.reply("Hozircha bajarilmagan vazifa yo'q.");
  const kb = new InlineKeyboard();
  for (const t of tasks.slice(0, 10)) {
    const bn = firstBranchName((t as { branches?: unknown }).branches);
    const ct = firstChecklistTitle((t as { checklists?: unknown }).checklists);
    kb.text(`${ct ?? 'Checklist'} · ${bn ?? 'Filial'}`, `task:${t.id}`).row();
  }
  await ctx.reply('Kutilayotgan tekshiruvlar\n\nFilialni tanlang:', {
    reply_markup: kb,
  });
});

bot.hears('📋 Vazifalar', async (ctx) => {
  const u = ctx.from?.id;
  if (!u) return;
  const emp = await employeeByTelegram(u);
  if (!emp)
    return void ctx.reply("Siz ro'yxatdan o'tmagansiz. /start ni bosing.");
  const tasks = await pendingTasks(emp.id);
  if (!tasks.length)
    return void ctx.reply("Hozircha bajarilmagan vazifa yo'q.");
  const kb = new InlineKeyboard();
  for (const t of tasks.slice(0, 10)) {
    const bn = firstBranchName((t as { branches?: unknown }).branches);
    const ct = firstChecklistTitle((t as { checklists?: unknown }).checklists);
    kb.text(`${ct ?? 'Checklist'} · ${bn ?? 'Filial'}`, `task:${t.id}`).row();
  }
  await ctx.reply('Kutilayotgan tekshiruvlar\n\nFilialni tanlang:', {
    reply_markup: kb,
  });
});
bot.hears("📝 Ro'yxatdan o'tish", async (ctx) =>
  ctx.reply('Telefon raqamingizni yuboring.', { reply_markup: CONTACT_KB }),
);

bot.on('message:contact', async (ctx) => {
  const u = ctx.from?.id;
  if (!u) return;
  const c = ctx.message.contact;
  if (c.user_id != null && c.user_id !== u)
    return void ctx.reply("Faqat o'z raqamingizni yuboring.");
  const msg = await registerPhone(c.phone_number, ctx.chat.id, u);
  await ctx.reply(msg, { reply_markup: MAIN_KB });
});

bot.on('callback_query:data', async (ctx) => {
  const u = ctx.from?.id;
  const chatId = ctx.callbackQuery.message?.chat?.id;
  if (!u || !chatId) return;
  const data = ctx.callbackQuery.data;

  if (data.startsWith('task:')) {
    const taskId = Number(data.slice(5));
    const emp = await employeeByTelegram(u);
    if (!emp) return void ctx.answerCallbackQuery({ text: "Ruxsat yo'q" });
    const { data: task } = await supabase
      .from('checklist_execution_tasks')
      .select('id, checklist_id, employee_id, branches(name)')
      .eq('id', taskId)
      .maybeSingle();
    if (!task || Number(task.employee_id) !== emp.id)
      return void ctx.answerCallbackQuery({ text: 'Vazifa topilmadi' });
    const items = await checklistItems(Number(task.checklist_id));
    const itemIds = items.map((i) => Number(i.id));
    const first = await firstUnanswered(taskId, itemIds);
    if (first == null)
      return void ctx.answerCallbackQuery({ text: 'Yakunlangan' });
    const step = Math.max(
      itemIds.findIndex((x) => x === first),
      0,
    );
    const bn = firstBranchName((task as { branches?: unknown }).branches);
    sessions.set(u, {
      taskId,
      checklistId: Number(task.checklist_id),
      branchName: bn ?? 'Filial',
      itemIds,
      stepIndex: step,
      phase: 'yes_no',
    });
    await supabase
      .from('checklist_execution_tasks')
      .update({ status: 'in_progress' })
      .eq('id', taskId);
    await ctx.answerCallbackQuery();
    await askQuestion(chatId, sessions.get(u)!);
    return;
  }

  const m = /^ans:(\d+):(\d+):(yes|no)$/.exec(data);
  if (!m) return void ctx.answerCallbackQuery({ text: "Noto'g'ri" });
  const taskId = Number(m[1]);
  const itemId = Number(m[2]);
  const yes = m[3] === 'yes';
  const s = sessions.get(u);
  if (
    !s ||
    s.taskId !== taskId ||
    s.phase !== 'yes_no' ||
    curItemId(s) !== itemId
  ) {
    return void ctx.answerCallbackQuery({ text: 'Eski tugma' });
  }
  await supabase.from('checklist_execution_answers').upsert(
    {
      task_id: taskId,
      checklist_item_id: itemId,
      answer_yes: yes,
      photo_urls: [],
      comment: null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'task_id,checklist_item_id' },
  );
  s.phase = 'photo';
  sessions.set(u, s);
  await ctx.answerCallbackQuery({ text: yes ? 'Ha ✅' : "Yo'q ❌" });
  await ctx.reply('Javob qayd etildi.\n\nMajburiy: fotosurat yuboring.');
});

bot.on('message:photo', async (ctx) => {
  const u = ctx.from?.id;
  if (!u) return;
  const s = sessions.get(u);
  if (!s || s.phase !== 'photo')
    return void ctx.reply("Faol rasm bosqichi yo'q.");
  const p = ctx.message.photo[ctx.message.photo.length - 1];
  if (!p) return;
  await ensureBucket();
  const file = await bot.api.getFile(p.file_id);
  if (!file.file_path) return void ctx.reply("Rasmni olib bo'lmadi.");
  const url = `https://api.telegram.org/file/bot${TOKEN}/${file.file_path}`;
  const res = await fetch(url);
  if (!res.ok) return void ctx.reply("Rasmni yuklab bo'lmadi.");
  const bytes = new Uint8Array(await res.arrayBuffer());
  const sp = `${s.taskId}/${curItemId(s)}_${Date.now()}.jpg`;
  const { error: upErr } = await supabase.storage
    .from(PHOTO_BUCKET)
    .upload(sp, bytes, { contentType: 'image/jpeg', upsert: false });
  if (upErr) return void ctx.reply(`Rasmni saqlab bo'lmadi: ${upErr.message}`);
  const { data: pub } = supabase.storage.from(PHOTO_BUCKET).getPublicUrl(sp);
  const { data: ex } = await supabase
    .from('checklist_execution_answers')
    .select('answer_yes, comment, photo_urls')
    .eq('task_id', s.taskId)
    .eq('checklist_item_id', curItemId(s))
    .maybeSingle();
  const photos = Array.isArray(ex?.photo_urls) ? ex.photo_urls : [];
  const nextPhotos =
    pub?.publicUrl ? [...new Set([...photos, pub.publicUrl])] : photos;
  await supabase.from('checklist_execution_answers').upsert(
    {
      task_id: s.taskId,
      checklist_item_id: curItemId(s),
      answer_yes: ex?.answer_yes ?? false,
      comment: ex?.comment ?? null,
      photo_urls: nextPhotos,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'task_id,checklist_item_id' },
  );
  s.phase = 'comment';
  sessions.set(u, s);
  await ctx.reply('Rasm saqlandi. Endi izoh yozing.');
});

bot.on('message:text', async (ctx) => {
  const u = ctx.from?.id;
  if (!u) return;
  const t = ctx.message.text.trim();
  if (t === '/start' || t.startsWith('/start@')) {
    sessions.delete(u);
    await ctx.reply(
      'Xush kelibsiz Zahratun kompaniyasining nazorat botiga.\n\nDavom etish uchun telefon raqamingizni yuboring (tugma orqali).',
      { reply_markup: CONTACT_KB },
    );
    return;
  }
  if (t === '/vazifalar' || t.startsWith('/vazifalar@')) {
    const emp = await employeeByTelegram(u);
    if (!emp)
      return void ctx.reply("Siz ro'yxatdan o'tmagansiz. /start ni bosing.");
    const tasks = await pendingTasks(emp.id);
    if (!tasks.length)
      return void ctx.reply("Hozircha bajarilmagan vazifa yo'q.");
    const kb = new InlineKeyboard();
    for (const task of tasks.slice(0, 10)) {
      const bn = firstBranchName((task as { branches?: unknown }).branches);
      const ct = firstChecklistTitle(
        (task as { checklists?: unknown }).checklists,
      );
      kb.text(
        `${ct ?? 'Checklist'} · ${bn ?? 'Filial'}`,
        `task:${task.id}`,
      ).row();
    }
    await ctx.reply('Kutilayotgan tekshiruvlar\n\nFilialni tanlang:', {
      reply_markup: kb,
    });
    return;
  }
  if (t === '📋 Vazifalar' || t === "📝 Ro'yxatdan o'tish" || t.startsWith('/'))
    return;
  const s = sessions.get(u);
  if (!s)
    return void ctx.reply('Buyruqlar: /start | /vazifalar', {
      reply_markup: MAIN_KB,
    });
  if (s.phase === 'yes_no')
    return void ctx.reply("Ha yoki Yo'q tugmasini bosing.");
  if (s.phase === 'photo') return void ctx.reply('Bu bosqichda rasm yuboring.');
  await supabase.from('checklist_execution_answers').upsert(
    {
      task_id: s.taskId,
      checklist_item_id: curItemId(s),
      comment: t,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'task_id,checklist_item_id' },
  );
  await nextOrDone(u, ctx.chat.id);
});

bot.catch((err) => console.error('Bot xatosi:', err.error));
void bot.start({
  allowed_updates: ['message', 'callback_query'],
  drop_pending_updates: true,
  onStart: () => console.log('✅ Zahratun bot ishga tushdi (grammy polling).'),
});

app.get('/', (_, res) => {
  res.send('Zahratun bot is running');
});

app.listen(port, () => {
  console.log('🌐 Fake server running on port', port);
});
