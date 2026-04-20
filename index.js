require('dotenv').config();

const fs = require('fs');
const path = require('path');
const https = require('https');

function env(name, fallback) {
  const value = process.env[name];
  if ((value === undefined || value === '') && fallback === undefined) {
    throw new Error(`Відсутня змінна середовища: ${name}`);
  }
  return value ?? fallback;
}

const CONFIG = {
  easyms: {
    email: env('EASYMS_EMAIL'),
    password: env('EASYMS_PASSWORD'),
    baseUrl: env('EASYMS_BASE_URL', 'https://my.easyms.co'),
    organizationId: Number(env('EASYMS_ORGANIZATION_ID')),
    organizationName: env('HOTEL_NAME', 'Готель'),
  },
  keepin: {
    apiKey: env('KEEPIN_API_KEY'),
    baseUrl: env('KEEPIN_BASE_URL', 'https://api.keepincrm.com/v1'),
    funnelId: Number(env('KEEPIN_FUNNEL_ID')),
    purseId: env('KEEPIN_PURSE_ID', ''),
    stages: {
      booking: Number(env('KEEPIN_STAGE_BOOKING_ID')),
      guaranteed: Number(env('KEEPIN_STAGE_GUARANTEED_ID')),
      checkedIn: Number(env('KEEPIN_STAGE_CHECKEDIN_ID')),
      checkedOut: Number(env('KEEPIN_STAGE_CHECKEDOUT_ID')),
    },
  },
  polling: {
    intervalMinutes: Number(env('POLL_INTERVAL_MINUTES', '5')),
    lookbackDays: Number(env('LOOKBACK_DAYS', '7')),
    lookforwardDays: Number(env('LOOKFORWARD_DAYS', '365')),
  },
  storage: {
    filePath: path.resolve(process.cwd(), env('STATE_FILE_PATH', './data/state.json')),
  },
  rules: {
    skipCancelled: env('SKIP_CANCELLED', 'true') === 'true',
  },
};

function validateConfig() {
  const requiredNumbers = [
    ['EASYMS_ORGANIZATION_ID', CONFIG.easyms.organizationId],
    ['KEEPIN_FUNNEL_ID', CONFIG.keepin.funnelId],
    ['KEEPIN_STAGE_BOOKING_ID', CONFIG.keepin.stages.booking],
    ['KEEPIN_STAGE_GUARANTEED_ID', CONFIG.keepin.stages.guaranteed],
    ['KEEPIN_STAGE_CHECKEDIN_ID', CONFIG.keepin.stages.checkedIn],
    ['KEEPIN_STAGE_CHECKEDOUT_ID', CONFIG.keepin.stages.checkedOut],
  ];

  for (const [name, value] of requiredNumbers) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`Невірне числове значення для ${name}`);
    }
  }
}

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const reqOptions = {
      protocol: urlObj.protocol,
      hostname: urlObj.hostname,
      port: urlObj.port || undefined,
      path: urlObj.pathname + urlObj.search,
      method: options.method || 'GET',
      headers: { ...(options.headers || {}) },
      timeout: options.timeoutMs || 30000,
    };

    let bodyStr = '';
    if (options.body !== undefined) {
      bodyStr = JSON.stringify(options.body);
      reqOptions.headers['Content-Type'] = 'application/json';
      reqOptions.headers['Content-Length'] = Buffer.byteLength(bodyStr);
    }

    const req = https.request(reqOptions, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let parsed = data;
        try {
          parsed = data ? JSON.parse(data) : null;
        } catch {
          parsed = data;
        }
        resolve({ status: res.statusCode || 0, headers: res.headers, data: parsed });
      });
    });

    req.on('timeout', () => req.destroy(new Error(`Request timeout: ${url}`)));
    req.on('error', reject);

    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
}

function formatDate(date) {
  return date.toISOString().split('T')[0];
}

function diffNights(arrival, departure) {
  if (!arrival || !departure) return 1;
  const ms = new Date(departure) - new Date(arrival);
  return Math.max(1, Math.round(ms / (1000 * 60 * 60 * 24)));
}

function buildBookingUrl(orderId) {
  return `${CONFIG.easyms.baseUrl.replace(/\/$/, '')}/orders/${orderId}`;
}

function normalizeCustomerName(order) {
  return order?.customer?.name || 'Гість';
}

const state = loadState();
let easymsToken = null;
let syncInProgress = false;
let cachedPurseId = null;

function loadState() {
  const filePath = CONFIG.storage.filePath;
  ensureDir(path.dirname(filePath));

  if (!fs.existsSync(filePath)) {
    const initial = { orders: {}, meta: { createdAt: new Date().toISOString() } };
    fs.writeFileSync(filePath, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      orders: parsed.orders || {},
      meta: parsed.meta || {},
    };
  } catch (error) {
    throw new Error(`Не вдалося прочитати state файл: ${error.message}`);
  }
}

function saveState() {
  state.meta.updatedAt = new Date().toISOString();
  fs.writeFileSync(CONFIG.storage.filePath, JSON.stringify(state, null, 2), 'utf8');
}

function getStateRecord(orderId) {
  return state.orders[String(orderId)] || null;
}

function setStateRecord(orderId, record) {
  state.orders[String(orderId)] = {
    ...record,
    updatedAt: new Date().toISOString(),
  };
  saveState();
}

function log(scope, message) {
  console.log(`[${new Date().toISOString()}] [${scope}] ${message}`);
}

async function easymsAuth() {
  log('EasyMS', 'Авторизація...');
  const res = await request(`${CONFIG.easyms.baseUrl}/api/integration/auth`, {
    method: 'POST',
    body: {
      username: CONFIG.easyms.email,
      password: CONFIG.easyms.password,
    },
  });

  if (res.status === 200 && res.data?.data?.access_token) {
    easymsToken = res.data.data.access_token;
    log('EasyMS', 'Авторизація успішна');
    return true;
  }

  throw new Error(`Помилка авторизації EasyMS: ${JSON.stringify(res.data)}`);
}

async function easymsGet(pathname) {
  if (!easymsToken) await easymsAuth();

  const res = await request(`${CONFIG.easyms.baseUrl}${pathname}`, {
    headers: { Authorization: `Bearer ${easymsToken}` },
  });

  if (res.status === 401) {
    log('EasyMS', 'Токен прострочений, повторна авторизація...');
    await easymsAuth();
    return easymsGet(pathname);
  }

  if (res.status >= 400) {
    throw new Error(`Помилка EasyMS ${res.status}: ${JSON.stringify(res.data)}`);
  }

  return res.data;
}

async function getOrders(dateFrom, dateTo) {
  const data = await easymsGet(
    `/api/integration/orders?organizationId=${CONFIG.easyms.organizationId}&arrivalStartDate=${dateFrom}&arrivalEndDate=${dateTo}`
  );
  return data?.data || [];
}

async function getRates() {
  const data = await easymsGet(`/api/integration/rates?organizationId=${CONFIG.easyms.organizationId}`);
  return Object.fromEntries((data?.data || []).map((item) => [item.id, item.name]));
}

async function getDealers() {
  const data = await easymsGet(`/api/integration/dealers?organizationId=${CONFIG.easyms.organizationId}`);
  return Object.fromEntries((data?.data || []).map((item) => [item.id, item.name]));
}

async function getCategories() {
  const data = await easymsGet(`/api/integration/categories?organizationId=${CONFIG.easyms.organizationId}`);
  return Object.fromEntries((data?.data || []).map((item) => [item.id, item.name]));
}

function keepinHeaders() {
  return { 'X-Auth-Token': CONFIG.keepin.apiKey };
}

async function keepinRequest(method, pathname, body) {
  const res = await request(`${CONFIG.keepin.baseUrl}${pathname}`, {
    method,
    headers: keepinHeaders(),
    body,
  });

  if (res.status >= 400) {
    throw new Error(`Помилка Keepin ${res.status}: ${JSON.stringify(res.data)}`);
  }

  return res;
}

const keepinGet = (pathname) => keepinRequest('GET', pathname);
const keepinPost = (pathname, body) => keepinRequest('POST', pathname, body);
const keepinPatch = (pathname, body) => keepinRequest('PATCH', pathname, body);

async function resolvePurseId() {
  if (cachedPurseId) return cachedPurseId;
  if (CONFIG.keepin.purseId) {
    cachedPurseId = Number(CONFIG.keepin.purseId);
    return cachedPurseId;
  }

  const res = await keepinGet('/payments/purses');
  const purses = res.data?.items || [];
  const purse = purses.find((item) => {
    const name = String(item.name || '').toLowerCase();
    return ['безготівк', 'безнал', 'cashless', 'банк', 'термінал'].some((part) => name.includes(part));
  }) || purses[0];

  if (!purse) throw new Error('У Keepin не знайдено жодного гаманця');
  cachedPurseId = Number(purse.id);
  log('Keepin', `Використовується гаманець: ${purse.name} (id: ${purse.id})`);
  return cachedPurseId;
}

function extractPrimaryRoom(order) {
  if (!Array.isArray(order.rooms) || !order.rooms.length) return null;
  return order.rooms[0];
}

function mapOrderToAgreement(order, dictionaries) {
  const room = extractPrimaryRoom(order);
  if (!room) return null;

  const rateName = dictionaries.rates[room.rateId] || `Тариф ${room.rateId || '—'}`;
  const sourceName = dictionaries.dealers[order.source] || order.source || 'Не вказано';
  const categoryName = dictionaries.categories[room.categoryId] || `Категорія ${room.categoryId || '—'}`;

  const total = Number(room.invoice || 0);
  const paid = Number(room.paid || 0);
  const nights = diffNights(room.arrival, room.departure);
  const pricePerNight = nights > 0 ? Number((total / nights).toFixed(2)) : total;
  const customerName = normalizeCustomerName(order);

  const commentLines = [
    `Готель: ${CONFIG.easyms.organizationName}`,
    `Категорія номеру: ${categoryName}`,
    `Джерело бронювання: ${sourceName}`,
    `Тариф: ${rateName}`,
    `Дата заїзду: ${room.arrival || '—'}`,
    `Дата виїзду: ${room.departure || '—'}`,
    `Вартість бронювання: ${total} ${room.currencyCode || 'UAH'}`,
    `Вартість за ніч: ${pricePerNight} ${room.currencyCode || 'UAH'}`,
    `Передоплата: ${paid} ${room.currencyCode || 'UAH'}`,
    `Посилання на бронювання: ${buildBookingUrl(order.id)}`,
    `Дата створення бронювання: ${order.bookedAt || '—'}`,
    `ID бронювання EasyMS: ${order.id}`,
  ];

  if (room.remarks) commentLines.push(`Коментар: ${room.remarks}`);

  const payload = {
    title: `Бронювання ${order.id} — ${customerName}`,
    total,
    products_total_as_total: false,
    stage_id: CONFIG.keepin.stages.booking,
    funnel_id: CONFIG.keepin.funnelId,
    comment: commentLines.join('\n'),
    client_attributes: {
      company: customerName,
      person: customerName,
      phones: order.customer?.telephone ? [order.customer.telephone] : [],
      lead: false,
    },
  };

  if (order.customer?.email) payload.client_attributes.email = order.customer.email;

  return {
    payload,
    total,
    paid,
    roomStatus: room.status || '',
    currencyCode: room.currencyCode || 'UAH',
  };
}

async function createAgreement(order, dictionaries) {
  const mapped = mapOrderToAgreement(order, dictionaries);
  if (!mapped) return null;

  const res = await keepinPost('/agreements', mapped.payload);
  const agreementId = res.data?.id;
  if (!agreementId) throw new Error(`Keepin не повернув agreement id: ${JSON.stringify(res.data)}`);

  log('Keepin', `Створено угоду ${agreementId} для бронювання ${order.id}`);
  return {
    agreementId: Number(agreementId),
    total: mapped.total,
    paid: mapped.paid,
    roomStatus: mapped.roomStatus,
    currencyCode: mapped.currencyCode,
  };
}

async function updateAgreementStage(agreementId, stageId, stageName) {
  await keepinPatch(`/agreements/${agreementId}`, { stage_id: stageId });
  log('Keepin', `Угода ${agreementId} → ${stageName}`);
}

async function recordPayment(agreementId, amount, currencyCode, purseId) {
  if (!amount || amount <= 0) return;
  await keepinPost('/payments', {
    amount,
    kind: 'debit',
    purse_id: purseId,
    parent_id: agreementId,
    comment: `Передоплата (${currencyCode || 'UAH'})`,
  });
  log('Keepin', `Платіж ${amount} ${currencyCode || 'UAH'} додано до угоди ${agreementId}`);
}

async function processNewOrder(order, dictionaries, purseId) {
  const created = await createAgreement(order, dictionaries);
  if (!created) return;

  const record = {
    agreementId: created.agreementId,
    paid: 0,
    roomStatus: created.roomStatus,
    total: created.total,
    currencyCode: created.currencyCode,
    createdAt: new Date().toISOString(),
  };
  setStateRecord(order.id, record);

  if (created.paid > 0) {
    await recordPayment(created.agreementId, created.paid, created.currencyCode, purseId);
    await updateAgreementStage(created.agreementId, CONFIG.keepin.stages.guaranteed, 'Гарантоване бронювання');
    record.paid = created.paid;
    setStateRecord(order.id, record);
  }

  if (created.roomStatus === 'checkedIn') {
    await updateAgreementStage(created.agreementId, CONFIG.keepin.stages.checkedIn, 'Заїзд');
  } else if (created.roomStatus === 'checkedOut') {
    await updateAgreementStage(created.agreementId, CONFIG.keepin.stages.checkedOut, 'Виїзд');
  }
}

async function processExistingOrder(order, purseId) {
  const room = extractPrimaryRoom(order);
  if (!room) return;

  const record = getStateRecord(order.id);
  if (!record) return;

  const currentPaid = Number(room.paid || 0);
  const currentStatus = room.status || '';
  const currencyCode = room.currencyCode || record.currencyCode || 'UAH';

  if (currentPaid > Number(record.paid || 0)) {
    const diff = Number((currentPaid - Number(record.paid || 0)).toFixed(2));
    await recordPayment(record.agreementId, diff, currencyCode, purseId);
    await updateAgreementStage(record.agreementId, CONFIG.keepin.stages.guaranteed, 'Гарантоване бронювання');
    record.paid = currentPaid;
    record.currencyCode = currencyCode;
    setStateRecord(order.id, record);
  }

  if (currentStatus !== record.roomStatus) {
    if (currentStatus === 'checkedIn') {
      await updateAgreementStage(record.agreementId, CONFIG.keepin.stages.checkedIn, 'Заїзд');
    } else if (currentStatus === 'checkedOut') {
      await updateAgreementStage(record.agreementId, CONFIG.keepin.stages.checkedOut, 'Виїзд');
    }
    record.roomStatus = currentStatus;
    setStateRecord(order.id, record);
  }
}

async function syncOnce() {
  if (syncInProgress) {
    log('Sync', 'Попередній цикл ще виконується, пропускаю дубльований запуск');
    return;
  }

  syncInProgress = true;
  try {
    log('Sync', 'Починаю синхронізацію');
    const [rates, dealers, categories, purseId] = await Promise.all([
      getRates(),
      getDealers(),
      getCategories(),
      resolvePurseId(),
    ]);

    const today = new Date();
    const from = new Date(today);
    from.setDate(from.getDate() - CONFIG.polling.lookbackDays);
    const to = new Date(today);
    to.setDate(to.getDate() + CONFIG.polling.lookforwardDays);

    const orders = await getOrders(formatDate(from), formatDate(to));
    log('EasyMS', `Знайдено бронювань: ${orders.length}`);

    const dictionaries = { rates, dealers, categories };

    for (const order of orders) {
      if (CONFIG.rules.skipCancelled && order.status === 'cancelled') continue;
      if (!order.rooms?.length) continue;

      const record = getStateRecord(order.id);
      if (!record) {
        await processNewOrder(order, dictionaries, purseId);
      } else {
        await processExistingOrder(order, purseId);
      }
    }

    log('Sync', `Синхронізацію завершено. Наступний запуск через ${CONFIG.polling.intervalMinutes} хв.`);
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [ERROR]`, error.message);
  } finally {
    syncInProgress = false;
  }
}

async function main() {
  validateConfig();
  log('App', `Запуск синхронізації для готелю: ${CONFIG.easyms.organizationName}`);
  log('App', `organizationId: ${CONFIG.easyms.organizationId}`);
  log('App', `State file: ${CONFIG.storage.filePath}`);

  await easymsAuth();
  await syncOnce();
  setInterval(syncOnce, CONFIG.polling.intervalMinutes * 60 * 1000);
}

main().catch((error) => {
  console.error(`[${new Date().toISOString()}] [FATAL]`, error.message);
  process.exit(1);
});
