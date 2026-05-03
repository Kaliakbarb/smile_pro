require('dotenv').config();
const express = require('express');
const axios = require('axios');
const TelegramBot = require('node-telegram-bot-api');
const fs = require('fs');

const app = express();
app.use(express.json());
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  res.header('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

const T = process.env;
const TK = T.TELEGRAM_TOKEN;
const MID = T.MANAGER_CHAT_ID;
const AMO = `https://${T.AMO_DOMAIN}.amocrm.ru`;
const AOK = T.AMO_TOKEN;
const OOR = T.OPENROUTER_API_KEY;
const SP = fs.readFileSync('./system-prompt.md', 'utf8');

const bot = new TelegramBot(TK, { polling: false });
const leads = new Map();
const events = new Map();
const histories = new Map();
let eid = 0;
let rid = 0;
const recovery_events = new Map();
let tgOffset = 0;

async function tgGet(method, params = {}) {
  const q = new URLSearchParams(params).toString();
  const url = `https://api.telegram.org/bot${TK}/${method}${q ? '?' + q : ''}`;
  const r = await axios.get(url);
  return r.data;
}

async function tgPost(method, body = {}) {
  const r = await axios.post(`https://api.telegram.org/bot${TK}/${method}`, body);
  return r.data;
}

async function pollTelegram() {
  try {
    const data = await tgGet('getUpdates', { offset: tgOffset, limit: 10 });
    if (!data.ok) return;
    for (const upd of data.result) {
      tgOffset = upd.update_id + 1;
      const msg = upd.message || upd.callback_query?.message;
      const cbq = upd.callback_query;
      if (cbq) {
        await handleCallback(cbq);
      } else if (msg && msg.text) {
        await handleMessage(msg);
      }
    }
  } catch (e) {
    console.error('[TG_POLL_ERR]', e.message);
  }
}

async function handleMessage(msg) {
  const cid = msg.chat.id;
  const txt = msg.text || '';
  console.log(`[MESSAGE] cid=${cid} username=${msg.from?.username || ''} text=${txt}`);

  if (txt === '/start') {
    await tgPost('sendMessage', { chat_id: cid, text: 'Бот Smile Pro работает! Отправьте заявку через сайт или напишите, если хотите записаться.' });
    return;
  }
  if (String(cid) === MID && /^\/leads/.test(txt)) {
    const arr = Array.from(leads.values()).slice(-10).reverse();
    const out = arr.length ? arr.map(l => `${l.id} | ${l.name} | ${l.service} | ${l.status} | ${l.created_at.slice(0, 10)}`).join('\n') : 'Нет лидов.';
    await tgPost('sendMessage', { chat_id: cid, text: `Последние 10 лидов:\n\n${out}` });
    return;
  }
  if (String(cid) === MID && /^\/lead (.+)/.test(txt)) {
    const lid = txt.replace(/^\/lead\s+/, '').trim();
    const l = leads.get(lid);
    if (!l) { await tgPost('sendMessage', { chat_id: cid, text: 'Лид не найден.' }); return; }
    const evts = Array.from(events.values()).filter(e => e.lead_id === lid).map(e => `- ${e.event_type}: ${e.event_text} (${e.created_at})`).join('\n') || 'Нет событий';
    const out = `Карточка ${lid}\nИмя: ${l.name}\nТелефон: ${l.phone}\nEmail: ${l.email || 'не указано'}\nУслуга: ${l.service}\nВремя: ${l.preferred_time}\nКомментарий: ${l.comment || 'не указано'}\nСтатус: ${l.status}\nТемпература: ${l.temperature || '—'}\nПричина потери: ${l.loss_reason || '—'}\nСоздан: ${l.created_at}\nОбновлён: ${l.updated_at}\n\nИстория:\n${evts}`;
    await tgPost('sendMessage', { chat_id: cid, text: out });
    return;
  }
  if (String(cid) === MID && /^\/help/.test(txt)) {
    await tgPost('sendMessage', { chat_id: cid, text: `/leads — последние 10 лидов\n/lead ID — полная карточка\n/help — список команд\n\nКнопки под заявкой:\nВзяли в работу, Записан на приём, Не отвечает, Потерян, Открыть карточку` });
    return;
  }
  if (String(cid) === MID && /^\/recovery$/.test(txt)) {
    const active = Array.from(recovery_events.values()).filter(r => r.status === 'active');
    const out = active.length ? active.map(r => `${r.id} | ${r.lead_id} | ${r.scenario_type} | ${r.created_at}`).join('\n') : 'Нет активных recovery-событий.';
    await tgPost('sendMessage', { chat_id: cid, text: `Активные recovery-события:\n\n${out}` });
    return;
  }
  if (String(cid) === MID && /^\/recovery_done (.+)/.test(txt)) {
    const rid2 = parseInt(txt.replace(/^\/recovery_done\s+/, '').trim());
    const r = recovery_events.get(rid2);
    if (!r) { await tgPost('sendMessage', { chat_id: cid, text: 'Событие не найдено.' }); return; }
    r.status = 'done';
    addEvt(r.lead_id, 'recovery_done', `Recovery ${rid2} закрыт`);
    await tgPost('sendMessage', { chat_id: cid, text: `Recovery ${rid2} закрыт.` });
    return;
  }
  if (String(cid) === MID && /^\/recovery_stats/.test(txt)) {
    const all = Array.from(recovery_events.values());
    const total = all.length;
    const done = all.filter(r => r.status === 'done').length;
    const active = all.filter(r => r.status === 'active').length;
    const top = {};
    all.forEach(r => { top[r.scenario_type] = (top[r.scenario_type] || 0) + 1; });
    const top3 = Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k}: ${v}`).join('\n') || '—';
    await tgPost('sendMessage', { chat_id: cid, text: `Recovery статистика:\nВсего: ${total}\nЗакрыто: ${done}\nАктивных: ${active}\n\nТоп-3 причины:\n${top3}` });
    return;
  }

  if (String(cid) === MID) return;
  if (!txt || txt.startsWith('/')) return;
  if (!histories.has(cid)) histories.set(cid, []);
  const h = histories.get(cid);
  const up = `Имя клиента: ${msg.from?.first_name || 'Неизвестно'}\nСообщение клиента: ${txt}`;
  try {
    const r = await axios.post('https://openrouter.ai/api/v1/chat/completions', { model: 'openrouter/elephant-alpha', messages: [{ role: 'system', content: SP }, ...h, { role: 'user', content: up }], temperature: 0.7, max_tokens: 800 }, { headers: { Authorization: `Bearer ${OOR}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://smilepro.kz', 'X-Title': 'Smile Pro AI Assistant' } });
    const raw = r.data.choices[0].message.content;
    const { m, j } = pr(raw);
    await tgPost('sendMessage', { chat_id: cid, text: m, parse_mode: 'Markdown' });
    h.push({ role: 'user', content: up });
    h.push({ role: 'assistant', content: raw });
    if (h.length > 20) histories.set(cid, h.slice(-20));
  } catch (e) {
    await tgPost('sendMessage', { chat_id: cid, text: 'Извините, произошла техническая ошибка. Администратор свяжется с вами в ближайшее время.' });
  }
}

async function handleCallback(cbq) {
  const cid = cbq.message.chat.id;
  const mid2 = cbq.message.message_id;
  const data = cbq.data;
  try {
    if (data.startsWith('st:')) {
      const [, st, lid] = data.split(':');
      const l = leads.get(lid);
      if (!l) { await tgPost('answerCallbackQuery', { callback_query_id: cbq.id, text: 'Лид не найден' }); return; }
      if (st === 'in_work') {
        l.status = 'Взяли в работу'; l.updated_at = new Date().toISOString(); addEvt(lid, 'status', 'Взяли в работу');
        await tgPost('editMessageText', { chat_id: cid, message_id: mid2, text: `${cbq.message.text}\n\n✅ Статус обновлён: Взяли в работу`, reply_markup: { inline_keyboard: [] } });
      } else if (st === 'appointment_set') {
        l.status = 'Записан на приём'; l.updated_at = new Date().toISOString(); addEvt(lid, 'status', 'Записан на приём');
        await tgPost('editMessageText', { chat_id: cid, message_id: mid2, text: `${cbq.message.text}\n\n✅ Статус обновлён: Записан на приём\n\nКлиенту можно отправить: «Вы записаны. Ждём вас в Smile Pro.»`, reply_markup: { inline_keyboard: [] } });
      } else if (st === 'no_answer') {
        l.status = 'Не удалось связаться'; l.updated_at = new Date().toISOString(); addEvt(lid, 'status', 'Не удалось связаться');
        await tgPost('editMessageText', { chat_id: cid, message_id: mid2, text: `${cbq.message.text}\n\n✅ Клиент отмечен как не отвечающий. Создана задача на повторный контакт. Recovery через 2 часа.`, reply_markup: { inline_keyboard: [] } });
        setTimeout(() => { tgPost('sendMessage', { chat_id: cid, text: `⏰ Напоминание: повторно связаться с лидом ${lid} (${l.name}, ${l.phone})` }).catch(() => {}); }, 7200000);
      } else if (st === 'lost') {
        const kb = { inline_keyboard: [[{ text: 'Цена', callback_data: `rs:price:${lid}` }, { text: 'Неактуально', callback_data: `rs:na:${lid}` }], [{ text: 'Другая клиника', callback_data: `rs:other_clinic:${lid}` }, { text: 'Не выходит на связь', callback_data: `rs:no_contact:${lid}` }], [{ text: 'Другое', callback_data: `rs:other:${lid}` }]] };
        await tgPost('sendMessage', { chat_id: cid, text: `Выберите причину потери для лида ${lid}:`, reply_markup: kb });
      }
      await tgPost('answerCallbackQuery', { callback_query_id: cbq.id });
    } else if (data.startsWith('rs:')) {
      const [, rs, lid] = data.split(':');
      const l = leads.get(lid);
      if (l) { l.status = 'Потерян'; l.loss_reason = rs; l.updated_at = new Date().toISOString(); addEvt(lid, 'lost', `Причина: ${rs}`); }
      await tgPost('editMessageText', { chat_id: cid, message_id: mid2, text: 'Причина потери сохранена.', reply_markup: { inline_keyboard: [] } });
      await tgPost('answerCallbackQuery', { callback_query_id: cbq.id });
    } else if (data.startsWith('card:')) {
      const lid = data.split(':')[1];
      const l = leads.get(lid);
      if (!l) { await tgPost('answerCallbackQuery', { callback_query_id: cbq.id, text: 'Лид не найден' }); return; }
      const evts = Array.from(events.values()).filter(e => e.lead_id === lid).map(e => `- ${e.event_type}: ${e.event_text} (${e.created_at})`).join('\n') || 'Нет событий';
      const txt = `Карточка ${lid}\nИмя: ${l.name}\nТелефон: ${l.phone}\nEmail: ${l.email || 'не указано'}\nУслуга: ${l.service}\nВремя: ${l.preferred_time}\nКомментарий: ${l.comment || 'не указано'}\nСтатус: ${l.status}\nТемпература: ${l.temperature || '—'}\nПричина потери: ${l.loss_reason || '—'}\nСоздан: ${l.created_at}\nОбновлён: ${l.updated_at}\n\nИстория:\n${evts}`;
      await tgPost('sendMessage', { chat_id: cid, text: txt });
      await tgPost('answerCallbackQuery', { callback_query_id: cbq.id });
    }
  } catch (e) {
    console.error('[CBQ_ERR]', e.message);
  }
}

setInterval(pollTelegram, 2000);

function addEvt(lid, tp, txt) {
  const id = ++eid;
  events.set(id, { id, lead_id: lid, event_type: tp, event_text: txt, created_at: new Date().toISOString() });
}

function addRecEvt(lid, scenario, msg) {
  const id = ++rid;
  recovery_events.set(id, { id, lead_id: lid, scenario_type: scenario, status: 'active', message: msg, created_at: new Date().toISOString() });
  addEvt(lid, 'recovery', msg);
  return id;
}

function np(p) {
  return p.replace(/[^\d+]/g, '');
}

async function aml(d) {
  const cr = (await axios.post(`${AMO}/api/v4/contacts`, [{ name: d.name, custom_fields_values: [{ field_code: 'PHONE', values: [{ value: d.phone }] }, { field_code: 'EMAIL', values: [{ value: d.email || '' }] }] }], { headers: { Authorization: `Bearer ${AOK}` } })).data._embedded.contacts[0].id;
  const ld = (await axios.post(`${AMO}/api/v4/leads/complex`, [{ name: `З:${d.name}`, pipeline_id: +T.PIPE_ID, status_id: +T.ST_ID, _embedded: { contacts: [{ id: cr }] }, custom_fields_values: [{ field_id: +T.F_SVC, values: [{ value: d.service }] }, { field_id: +T.F_TM, values: [{ value: d.preferred_time }] }, { field_id: +T.F_CM, values: [{ value: d.comment || '' }] }, { field_id: +T.F_SR, values: [{ value: d.source }] }] }], { headers: { Authorization: `Bearer ${AOK}` } })).data[0].id;
  return ld;
}

async function aai(msgs) {
  try {
    const r = await axios.post('https://openrouter.ai/api/v1/chat/completions', { model: 'openrouter/elephant-alpha', messages: msgs, temperature: 0.7, max_tokens: 800 }, { headers: { Authorization: `Bearer ${OOR}`, 'Content-Type': 'application/json' } });
    return r.data.choices[0].message.content;
  } catch (e) {
    return '<CLIENT_MESSAGE>\nСпасибо за обращение. Мы получили заявку и скоро свяжемся.\n</CLIENT_MESSAGE>\n\n<CRM_JSON>\n{}\n</CRM_JSON>';
  }
}

function pr(t) {
  const m = t.match(/<CLIENT_MESSAGE>([\s\S]*?)<\/CLIENT_MESSAGE>/i);
  const c = t.match(/<CRM_JSON>([\s\S]*?)<\/CRM_JSON>/i);
  return { m: m ? m[1].trim() : t, j: (() => { try { return JSON.parse(c ? c[1].trim() : '{}'); } catch (e) { return {}; } })() };
}

async function sendMgr(l) {
  const kb = {
    reply_markup: {
      inline_keyboard: [
        [{ text: 'Взяли в работу', callback_data: `st:in_work:${l.id}` }, { text: 'Записан на приём', callback_data: `st:appointment_set:${l.id}` }],
        [{ text: 'Не отвечает', callback_data: `st:no_answer:${l.id}` }, { text: 'Потерян', callback_data: `st:lost:${l.id}` }],
        [{ text: 'Открыть карточку', callback_data: `card:${l.id}` }]
      ]
    }
  };
  const txt = `🦷 Новая заявка Smile Pro\n\nИмя: ${l.name}\nТелефон: ${l.phone}\nEmail: ${l.email || 'не указано'}\nУслуга: ${l.service}\nУдобное время: ${l.preferred_time}\nКомментарий: ${l.comment || 'не указано'}\nИсточник: ${l.source}\nСтатус: ${l.status}\nТемпература: ${l.temperature || 'не определена'}`;
  await bot.sendMessage(MID, txt, kb);
}

app.post('/webhook/lead', async (req, res) => {
  try {
    const { name, phone, email, service, preferredTime, comment, source, createdAt } = req.body;
    if (!name || !phone || !service || !preferredTime) return res.status(400).json({ ok: false, err: 'missing fields' });
    const lid = `L${Date.now()}`;
    const now = new Date().toISOString();
    const d = { id: lid, name, phone: np(phone), email: email || '', service, preferred_time: preferredTime, comment: comment || '', source: source || 'unknown', status: 'Новая заявка', temperature: 'тёплый', loss_reason: '', created_at: now, updated_at: now };
    leads.set(lid, d);
    addEvt(lid, 'webhook', 'Заявка получена');
    let aid = null;
    try { aid = await aml(d); d.amo_id = aid; } catch (e) { console.error('CRM', e.message); }
    const raw = await aai([{ role: 'system', content: SP }, { role: 'user', content: `Новый лид: ${JSON.stringify(d)}` }]);
    const { m, j } = pr(raw);
    d.temperature = j.lead_temperature || d.temperature;
    try { await sendMgr(d); } catch (e) { console.error('TG sendMgr', e.message); }
    addEvt(lid, 'ai', 'AI обработал заявку');
    res.json({ ok: true, lead_id: lid, amo_id: aid, ai_message: m });
  } catch (e) { console.error('WH', e.message); res.status(500).json({ ok: false, err: 'internal' }); }
});


async function rec() {
  const now = new Date();
  for (const [id, l] of leads) {
    const mins = (now - new Date(l.created_at)) / 60000;
    const hours = (now - new Date(l.updated_at)) / 36e5;
    const days = hours / 24;

    if (l.status === 'Новая заявка' && mins > 10) {
      const hasRec = Array.from(recovery_events.values()).some(r => r.lead_id === id && r.scenario_type === 'not_processed');
      if (!hasRec) {
        const msg = `⚠️ Лид не обработан 10 минут\n${l.name} ${l.phone} | ${l.service}`;
        addRecEvt(id, 'not_processed', msg);
        bot.sendMessage(MID, msg).catch(() => {});
      }
    }

    if (l.status === 'Не удалось связаться' && hours > 2) {
      const hasRec = Array.from(recovery_events.values()).some(r => r.lead_id === id && r.scenario_type === 'no_answer');
      if (!hasRec) {
        const msg = `🔁 Повторный контакт: клиент не отвечал 2 часа\n${l.name} ${l.phone}\nРекомендуемое сообщение: «Здравствуйте! Вы оставляли заявку в Smile Pro. Могу помочь подобрать удобное время — сегодня или завтра?»`;
        addRecEvt(id, 'no_answer', msg);
        bot.sendMessage(MID, msg).catch(() => {});
      }
    }

    if (l.status === 'Квалификация' && hours > 24) {
      const hasRec = Array.from(recovery_events.values()).some(r => r.lead_id === id && r.scenario_type === 'stuck_qualification');
      if (!hasRec) {
        const msg = `💬 Клиент завис на квалификации\n${l.name} ${l.phone} | ${l.service}\nРекомендуемое сообщение: «Подскажите, вас интересует консультация, чистка, лечение, имплантация, отбеливание или брекеты?»`;
        addRecEvt(id, 'stuck_qualification', msg);
        bot.sendMessage(MID, msg).catch(() => {});
      }
    }

    if (l.status === 'Записан на приём') {
      const appt = new Date(l.preferred_time);
      if (isNaN(appt)) {
        const hasRec = Array.from(recovery_events.values()).some(r => r.lead_id === id && r.scenario_type === 'clarify_date');
        if (!hasRec) {
          const msg = `📅 Невозможно распарсить дату визита\n${l.name} ${l.phone}\npreferred_time: ${l.preferred_time}\nСоздана задача: Уточнить дату визита`;
          addRecEvt(id, 'clarify_date', msg);
          bot.sendMessage(MID, msg).catch(() => {});
        }
      } else {
        const hoursToAppt = (appt - now) / 36e5;
        if (hoursToAppt > 0 && hoursToAppt < 24) {
          const hasRec = Array.from(recovery_events.values()).some(r => r.lead_id === id && r.scenario_type === 'confirm_visit');
          if (!hasRec) {
            const msg = `📅 Нужно подтвердить визит\n${l.name} ${l.phone} | ${l.preferred_time}\nРекомендуемое сообщение: «Здравствуйте! Напоминаем, что вы записаны в Smile Pro. Подтвердите, получится ли прийти?»`;
            addRecEvt(id, 'confirm_visit', msg);
            bot.sendMessage(MID, msg).catch(() => {});
          }
        }
      }
    }

    if (l.status === 'План лечения предложен' && hours > 48) {
      const hasRec = Array.from(recovery_events.values()).some(r => r.lead_id === id && r.scenario_type === 'treatment_not_started');
      if (!hasRec) {
        const msg = `🔥 Пациент был на консультации, но не начал лечение\n${l.name} ${l.phone}\nРекомендуемое сообщение: «Здравствуйте! Врач подготовил план лечения. Можем согласовать удобное время для первого этапа.»`;
        addRecEvt(id, 'treatment_not_started', msg);
        bot.sendMessage(MID, msg).catch(() => {});
      }
    }

    if (l.status === 'Завершён' && days > 90) {
      const hasRec = Array.from(recovery_events.values()).some(r => r.lead_id === id && r.scenario_type === 'preventive');
      if (!hasRec) {
        const msg = `🦷 Время профилактического касания\n${l.name} ${l.phone}\nРекомендуемое сообщение: «Здравствуйте! Рекомендуем записаться на профилактический осмотр или чистку.»`;
        addRecEvt(id, 'preventive', msg);
        bot.sendMessage(MID, msg).catch(() => {});
      }
    }
  }
}
setInterval(rec, 18e5);

bot.onText(/\/recovery/, async (msg) => {
  if (String(msg.chat.id) !== MID) return;
  const active = Array.from(recovery_events.values()).filter(r => r.status === 'active');
  if (!active.length) return bot.sendMessage(MID, 'Нет активных recovery-событий.');
  const txt = active.map(r => `${r.id} | ${r.lead_id} | ${r.scenario_type} | ${r.created_at}`).join('\n');
  await bot.sendMessage(MID, `Активные recovery-события:\n\n${txt}`);
});

bot.onText(/\/recovery_done (.+)/, async (msg, match) => {
  if (String(msg.chat.id) !== MID) return;
  const rid2 = parseInt(match[1].trim());
  const r = recovery_events.get(rid2);
  if (!r) return bot.sendMessage(MID, 'Событие не найдено.');
  r.status = 'done';
  recovery_events.set(rid2, r);
  addEvt(r.lead_id, 'recovery_done', `Recovery ${rid2} закрыт`);
  await bot.sendMessage(MID, `Recovery ${rid2} закрыт.`);
});

bot.onText(/\/recovery_stats/, async (msg) => {
  if (String(msg.chat.id) !== MID) return;
  const all = Array.from(recovery_events.values());
  const total = all.length;
  const done = all.filter(r => r.status === 'done').length;
  const active = all.filter(r => r.status === 'active').length;
  const top = {};
  all.forEach(r => { top[r.scenario_type] = (top[r.scenario_type] || 0) + 1; });
  const top3 = Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k}: ${v}`).join('\n') || '—';
  const txt = `Recovery статистика:\nВсего: ${total}\nЗакрыто: ${done}\nАктивных: ${active}\n\nТоп-3 причины:\n${top3}`;
  await bot.sendMessage(MID, txt);
});

app.get('/', (req, res) => res.sendFile(__dirname + '/index.html'));
app.listen(T.PORT || 3000, () => console.log('ok'));
