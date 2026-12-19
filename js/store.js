const DATABASE_NAME = 'na-kontroli';
const DATABASE_VERSION = 1;
const STORE_NAME = 'profiles';
export const SPACE_NAME = 'TeSt-Shuvi-TeSt';

const FORMAT = 'na-kontroli-backup';
const STORAGE_VERSION = 8;
const SUPPORTED_VERSIONS = [1, 2, 3, 4, 5, 6, 7, STORAGE_VERSION];
const ITERATIONS = 310000;
const MAX_WORKSPACE_BYTES = 16 * 1024 * 1024;
const MAX_TASKS = 20000;
const MAX_STEPS = 100;
const MAX_COMPLETION_HISTORY = 10000;
const MAX_ROUTINES = 500;
const MAX_EXCLUDED_DATES = 10000;
const MAX_NOTES = 5000;
const MAX_FOLDERS = 100;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const sessions = new WeakMap();
let databasePromise;
let failedPinAttempts = 0;
let pinBlockedUntil = 0;

export class StorageError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'StorageError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new StorageError(code, message);
}

function mapStorageError(error) {
  if (error instanceof StorageError) return error;
  if (error?.name === 'QuotaExceededError') {
    return new StorageError('STORAGE_FULL', 'Недостатньо місця на пристрої. Звільніть пам’ять і повторіть спробу.', { cause: error });
  }
  return new StorageError('STORAGE_UNAVAILABLE', 'Браузер не дозволяє зберегти дані. Перевірте доступ до сховища у звичайному режимі.', { cause: error });
}

function getCrypto() {
  if (!globalThis.crypto?.subtle || !globalThis.crypto?.getRandomValues) {
    fail('CRYPTO_UNAVAILABLE', 'Для захищеного сховища відкрийте застосунок через HTTPS або localhost.');
  }
  return globalThis.crypto;
}

export function localToday(now = new Date()) {
  return `${String(now.getFullYear()).padStart(4, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function localTime(now = new Date()) {
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

export function parseDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1 || year > 9999) return null;
  const date = new Date(0);
  date.setHours(12, 0, 0, 0);
  date.setFullYear(year, month - 1, day);
  return localToday(date) === value ? date : null;
}

export function addDays(value, count = 1) {
  const date = parseDate(value);
  if (!date || !Number.isInteger(count)) throw new Error('Вибери коректну дату.');
  date.setDate(date.getDate() + count);
  if (!Number.isFinite(date.getTime()) || date.getFullYear() < 1 || date.getFullYear() > 9999) {
    throw new Error('Це остання доступна дата.');
  }
  return localToday(date);
}

export function addMinutes(date, time, minutes = 30) {
  if (!time || typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new Error('Вибери коректний час.');
  }
  if (!parseDate(date)) throw new Error('Вибери коректну дату.');
  if (!Number.isSafeInteger(minutes)) throw new Error('Вкажи коректну кількість хвилин.');
  const [hours, minute] = time.split(':').map(Number);
  const total = hours * 60 + minute + minutes;
  const days = Math.floor(total / 1440);
  const clockMinutes = ((total % 1440) + 1440) % 1440;
  return {
    date: addDays(date, days),
    time: `${String(Math.floor(clockMinutes / 60)).padStart(2, '0')}:${String(clockMinutes % 60).padStart(2, '0')}`,
  };
}

export function nextHalfHour(date, time) {
  addMinutes(date, time, 0);
  return addMinutes(date, time, 30 - (Number(time.slice(3)) % 30));
}

export function formatDate(value, options = {}) {
  const date = parseDate(value);
  if (!date) return 'Без дати';
  return new Intl.DateTimeFormat('uk-UA', { day: 'numeric', month: 'long', ...options }).format(date);
}

export function relativeDate(value, today = localToday()) {
  if (value === today) return 'Сьогодні';
  if (value === addDays(today, 1)) return 'Завтра';
  if (value === addDays(today, -1)) return 'Вчора';
  return formatDate(value, { year: 'numeric' });
}

export function normalizeFolderName(name) {
  if (typeof name !== 'string') fail('INVALID_FOLDERS', 'Введіть назву папки.');
  const normalized = name.normalize('NFC').trim().replace(/\s+/gu, ' ');
  if (!normalized || normalized.length > 40 || /[\u0000-\u001f\u007f]/u.test(normalized)) {
    fail('INVALID_FOLDERS', 'Назва папки має містити від 1 до 40 символів.');
  }
  return normalized;
}

export function validatePin(pin, { allowLegacy = false } = {}) {
  if (typeof pin !== 'string' || !(allowLegacy ? /^(?:\d{4}|\d{6,12})$/u : /^\d{4}$/u).test(pin)) {
    fail('INVALID_PIN', 'PIN-код має складатися з 4 цифр.');
  }
  return pin;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function isCalendarDate(value) {
  return Boolean(parseDate(value));
}

function isTimeOrNull(value) {
  return value === null || (typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value));
}

function isId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}

function validateCompletion(entity, version) {
  const completedAt = version < 3 && !Object.prototype.hasOwnProperty.call(entity, 'completedAt') ? null : entity.completedAt;
  const history = version < 3 && !Object.prototype.hasOwnProperty.call(entity, 'completionHistory') ? [] : entity.completionHistory;
  if ((completedAt !== null && !isTimestamp(completedAt)) ||
      !Array.isArray(history) || history.length > MAX_COMPLETION_HISTORY) {
    fail('INVALID_TASKS', 'Некоректна дата або історія виконання.');
  }
  const completionHistory = history.map((event) => {
    if (!isObject(event) || !isTimestamp(event.at) || typeof event.done !== 'boolean') {
      fail('INVALID_TASKS', 'Історія виконання містить некоректний запис.');
    }
    return { at: event.at, done: event.done };
  });
  const latest = completionHistory[completionHistory.length - 1];
  if ((latest && latest.done !== entity.done) ||
      completedAt !== (entity.done && latest ? latest.at : null)) {
    fail('INVALID_TASKS', 'Статус виконання не відповідає історії виконання.');
  }
  return { completedAt, completionHistory };
}

function checkCompletedSteps(task) {
  if (task.done && Array.isArray(task.steps) && task.steps.some((step) => !step.done)) {
    fail('INCOMPLETE_STEPS', 'Спочатку виконай усі кроки задачі.');
  }
}

export function transitionCompletion(entity, done, at = new Date().toISOString()) {
  if (!isObject(entity) || typeof entity.done !== 'boolean' || typeof done !== 'boolean') {
    fail('INVALID_TASKS', 'Некоректний статус виконання.');
  }
  const completion = validateCompletion(entity, 3);
  if (entity.done === done) return { ...entity, ...completion };
  if (!isTimestamp(at)) fail('INVALID_TASKS', 'Некоректна дата виконання.');
  if (completion.completionHistory.length >= MAX_COMPLETION_HISTORY) {
    fail('INVALID_TASKS', 'Історія виконання вже містить 10 000 записів.');
  }
  const updated = {
    ...entity,
    done,
    completedAt: done ? at : null,
    completionHistory: [...completion.completionHistory, { at, done }],
  };
  checkCompletedSteps(updated);
  return updated;
}

function validateSteps(steps, version) {
  if (!Array.isArray(steps) || steps.length > MAX_STEPS) {
    fail('INVALID_TASKS', `Задача може містити до ${MAX_STEPS} кроків.`);
  }
  const ids = new Set();
  return steps.map((step) => {
    if (!isObject(step) || !isId(step.id) || ids.has(step.id) ||
        typeof step.title !== 'string' || !step.title.trim() || step.title.trim().length > 500 ||
        typeof step.done !== 'boolean') {
      fail('INVALID_TASKS', 'Крок задачі має містити текст до 500 символів.');
    }
    ids.add(step.id);
    return { id: step.id, title: step.title.trim(), done: step.done, ...validateCompletion(step, version) };
  });
}

export function validateTasks(tasks, { version = STORAGE_VERSION, enforceCompletion = false } = {}) {
  if (!SUPPORTED_VERSIONS.includes(version)) fail('INVALID_TASKS', 'Формат задач не підтримано.');
  if (!Array.isArray(tasks) || tasks.length > MAX_TASKS) {
    fail('INVALID_TASKS', `Простір може містити до ${MAX_TASKS.toLocaleString('uk-UA')} задач.`);
  }
  const ids = new Set();
  const occurrenceKeys = new Set();
  return tasks.map((task) => {
    if (!isObject(task) || !isId(task.id) || ids.has(task.id) ||
        typeof task.title !== 'string' || !task.title.trim() || task.title.length > 500 ||
        !isCalendarDate(task.date) || typeof task.done !== 'boolean' ||
        !isTimestamp(task.createdAt) || !isTimestamp(task.updatedAt)) {
      fail('INVALID_TASKS', 'Перевір назву та дату задачі.');
    }
    const time = version === 1 && !Object.prototype.hasOwnProperty.call(task, 'time') ? null : (task.time ?? null);
    if (!isTimeOrNull(time)) {
      fail('INVALID_TASKS', 'Час задачі має бути у форматі ГГ:ХХ або порожнім («Протягом дня»).');
    }
    const steps = validateSteps(version === 1 && !Object.prototype.hasOwnProperty.call(task, 'steps') ? [] : task.steps, version);
    const routineId = version < 4 && !Object.prototype.hasOwnProperty.call(task, 'routineId') ? null : task.routineId;
    const occurrenceDate = version < 4 && !Object.prototype.hasOwnProperty.call(task, 'occurrenceDate') ? null : task.occurrenceDate;
    const kind = version < 4 && !Object.prototype.hasOwnProperty.call(task, 'kind') ? 'task' : task.kind;
    if ((kind !== 'task' && kind !== 'reminder') ||
        (routineId !== null && (!isId(routineId) || routineId.length > 114)) ||
        (occurrenceDate !== null && !isCalendarDate(occurrenceDate)) ||
        ((routineId === null) !== (occurrenceDate === null))) {
      fail('INVALID_TASKS', 'Некоректний тип задачі або зв’язок із повторенням.');
    }
    if (routineId !== null) {
      const key = `${routineId}\0${occurrenceDate}`;
      if (occurrenceKeys.has(key)) fail('INVALID_TASKS', 'Простір містить дубль повторюваної задачі за одну дату.');
      occurrenceKeys.add(key);
    }
    if (enforceCompletion) checkCompletedSteps({ done: task.done, steps });
    ids.add(task.id);
    return {
      id: task.id,
      title: task.title.trim(),
      date: task.date,
      time,
      steps,
      routineId,
      occurrenceDate,
      kind,
      done: task.done,
      ...validateCompletion(task, version),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    };
  });
}

export function validateRoutines(routines, { version = STORAGE_VERSION } = {}) {
  if (!SUPPORTED_VERSIONS.includes(version)) fail('INVALID_ROUTINES', 'Формат повторюваних правил не підтримано.');
  if (!Array.isArray(routines) || routines.length > MAX_ROUTINES) {
    fail('INVALID_ROUTINES', `Простір може містити до ${MAX_ROUTINES} повторюваних задач.`);
  }
  const ids = new Set();
  return routines.map((rule) => {
    const time = rule?.time ?? null;
    if (!isObject(rule) || !isId(rule.id) || rule.id.length > 114 || ids.has(rule.id) ||
        typeof rule.title !== 'string' || !rule.title.trim() || rule.title.trim().length > 500 ||
        !['task', 'reminder'].includes(rule.kind) ||
        !(version < 5 ? ['daily', 'monthly'] : ['daily', 'weekly', 'monthly']).includes(rule.frequency) ||
        !isCalendarDate(rule.startDate) || !isTimeOrNull(time) ||
        typeof rule.enabled !== 'boolean' || !isTimestamp(rule.createdAt) || !isTimestamp(rule.updatedAt) ||
        (rule.pausedOn !== null && !isCalendarDate(rule.pausedOn)) ||
        !(version < 5 ? ['last-day', 'skip'] : ['last-day']).includes(rule.monthOverflow) ||
        !Array.isArray(rule.steps) || rule.steps.length > MAX_STEPS ||
        !Array.isArray(rule.excludedDates) || rule.excludedDates.length > MAX_EXCLUDED_DATES) {
      fail('INVALID_ROUTINES', 'Некоректне правило повторення.');
    }
    const weekdays = version < 5 && !Object.prototype.hasOwnProperty.call(rule, 'weekdays') ? [] : rule.weekdays;
    if (!Array.isArray(weekdays) || weekdays.length > 7 ||
        weekdays.some((day) => !Number.isInteger(day) || day < 1 || day > 7) ||
        new Set(weekdays).size !== weekdays.length ||
        (rule.frequency === 'weekly' ? weekdays.length === 0 : weekdays.length !== 0)) {
      fail('INVALID_ROUTINES', 'Вибери дні тижня для щотижневого повторення.');
    }
    ids.add(rule.id);
    const stepIds = new Set();
    const steps = rule.steps.map((step) => {
      if (!isObject(step) || !isId(step.id) || stepIds.has(step.id) ||
          typeof step.title !== 'string' || !step.title.trim() || step.title.trim().length > 500) {
        fail('INVALID_ROUTINES', 'Некоректний крок повторюваної задачі.');
      }
      stepIds.add(step.id);
      return { id: step.id, title: step.title.trim() };
    });
    const excluded = new Set();
    for (const date of rule.excludedDates) {
      if (!isCalendarDate(date) || excluded.has(date)) fail('INVALID_ROUTINES', 'Некоректний список пропущених дат.');
      excluded.add(date);
    }
    return {
      id: rule.id,
      title: rule.title.trim(),
      kind: rule.kind,
      frequency: rule.frequency,
      startDate: rule.startDate,
      time,
      enabled: rule.enabled,
      createdAt: rule.createdAt,
      updatedAt: rule.updatedAt,
      steps,
      excludedDates: [...excluded].sort(),
      monthOverflow: 'last-day',
      weekdays: [...weekdays].sort((a, b) => a - b),
      pausedOn: rule.pausedOn,
    };
  });
}

export function validateFolders(folders = []) {
  if (!Array.isArray(folders) || folders.length > MAX_FOLDERS) {
    fail('INVALID_FOLDERS', `Простір може містити до ${MAX_FOLDERS} папок.`);
  }
  const ids = new Set();
  return folders.map((folder) => {
    if (!isObject(folder) || !isId(folder.id) || ids.has(folder.id) ||
        !isTimestamp(folder.createdAt) || !isTimestamp(folder.updatedAt)) {
      fail('INVALID_FOLDERS', 'Некоректні дані папки нотаток.');
    }
    const name = normalizeFolderName(folder.name);
    ids.add(folder.id);
    return { id: folder.id, name, createdAt: folder.createdAt, updatedAt: folder.updatedAt };
  });
}

export function validateNotes(notes = [], { folderIds = null } = {}) {
  if (!Array.isArray(notes) || notes.length > MAX_NOTES) {
    fail('INVALID_NOTES', 'Простір може містити до 5 000 нотаток.');
  }
  const ids = new Set();
  return notes.map((note) => {
    if (!isObject(note) || !isId(note.id) || ids.has(note.id) ||
        typeof note.title !== 'string' || note.title.length > 160 ||
        typeof note.body !== 'string' || note.body.length > 100000 ||
        typeof note.pinned !== 'boolean' ||
        (note.folderId !== undefined && note.folderId !== null && !isId(note.folderId)) ||
        !isTimestamp(note.createdAt) || !isTimestamp(note.updatedAt)) {
      fail('INVALID_NOTES', 'Перевір нотатку. Ліміт заголовка — 160 символів, тексту — 100 000.');
    }
    ids.add(note.id);
    const rawFolderId = note.folderId ?? null;
    const folderId = rawFolderId && (!folderIds || folderIds.has(rawFolderId)) ? rawFolderId : null;
    return {
      id: note.id,
      title: note.title,
      body: note.body,
      folderId,
      pinned: note.pinned,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    };
  });
}

function daysInMonth(year, month) {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function datesForRule(rule, from, to) {
  if (!rule.enabled || from > to || rule.startDate > to) return [];
  const first = from > rule.startDate ? from : rule.startDate;
  const excluded = new Set(rule.excludedDates);
  const dates = [];
  const include = (date) => {
    if (date < first || date > to || excluded.has(date)) return;
    if (dates.length >= MAX_TASKS) fail('TOO_MANY_TASKS', 'Повторення створює понад 20 000 задач.');
    dates.push(date);
  };
  if (rule.frequency === 'daily' || rule.frequency === 'weekly') {
    let date = first;
    let weekday = new Date(`${first}T12:00:00.000Z`).getUTCDay() || 7;
    let remaining = Math.round((Date.parse(`${to}T12:00:00.000Z`) - Date.parse(`${first}T12:00:00.000Z`)) / 86400000);
    if (rule.frequency === 'weekly') {
      const firstOffset = Math.min(...rule.weekdays.map((day) => (day - weekday + 7) % 7));
      if (firstOffset > remaining) return dates;
      date = addDays(date, firstOffset);
      weekday = ((weekday - 1 + firstOffset) % 7) + 1;
      remaining -= firstOffset;
    }
    while (date <= to) {
      include(date);
      const increment = rule.frequency === 'daily' ? 1 : Math.min(...rule.weekdays.map((day) => (day - weekday + 7) % 7 || 7));
      if (increment > remaining) break;
      date = addDays(date, increment);
      weekday = ((weekday - 1 + increment) % 7) + 1;
      remaining -= increment;
    }
  } else {
    const anchorDay = Number(rule.startDate.slice(8));
    let [year, month] = first.slice(0, 7).split('-').map(Number);
    const endMonth = to.slice(0, 7);
    while (`${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}` <= endMonth) {
      const lastDay = daysInMonth(year, month);
      include(`${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(Math.min(anchorDay, lastDay)).padStart(2, '0')}`);
      if (year === 9999 && month === 12) break;
      if (month === 12) { month = 1; year += 1; } else month += 1;
    }
  }
  return dates;
}

export function occurrenceDates(rule, from, to) {
  if (!isCalendarDate(from) || !isCalendarDate(to)) fail('INVALID_RECURRENCE', 'Вибери коректну дату повторення.');
  return datesForRule(validateRoutines([rule])[0], from, to);
}

export function materializeRoutines(tasks, routines, throughDate, { now = new Date().toISOString() } = {}) {
  if (!isCalendarDate(throughDate)) fail('INVALID_RECURRENCE', 'Вибери коректну дату повторення.');
  if (!isTimestamp(now)) fail('INVALID_RECURRENCE', 'Некоректний час створення повторення.');
  const result = validateTasks(tasks);
  const rules = validateRoutines(routines);
  const ids = new Map(result.map((task) => [task.id, task]));
  const occurrences = new Set(
    result.filter((task) => task.routineId !== null).map((task) => `${task.routineId}\0${task.occurrenceDate}`),
  );
  for (const rule of rules) {
    for (const date of datesForRule(rule, rule.startDate, throughDate)) {
      const occurrenceKey = `${rule.id}\0${date}`;
      if (occurrences.has(occurrenceKey)) continue;
      const id = `r_${rule.id}_${date}`;
      if (ids.has(id)) fail('OCCURRENCE_CONFLICT', 'Ідентифікатор повторення вже зайнятий іншою задачею.');
      if (result.length >= MAX_TASKS) fail('TOO_MANY_TASKS', 'Повторення створює понад 20 000 задач.');
      const task = {
        id,
        title: rule.title,
        kind: rule.kind,
        date,
        time: rule.time,
        routineId: rule.id,
        occurrenceDate: date,
        steps: rule.steps.map((step) => ({ ...step, done: false, completedAt: null, completionHistory: [] })),
        done: false,
        completedAt: null,
        completionHistory: [],
        createdAt: now,
        updatedAt: now,
      };
      result.push(task);
      ids.set(id, task);
      occurrences.add(occurrenceKey);
    }
  }
  return result;
}

function isPristine(task, rule) {
  return (
    !task.done &&
    task.completedAt === null &&
    task.completionHistory.length === 0 &&
    task.createdAt === task.updatedAt &&
    task.title === rule.title &&
    task.kind === rule.kind &&
    task.time === rule.time &&
    task.date === task.occurrenceDate &&
    task.steps.length === rule.steps.length &&
    task.steps.every(
      (step, index) =>
        !step.done &&
        step.completedAt === null &&
        step.completionHistory.length === 0 &&
        step.id === rule.steps[index].id &&
        step.title === rule.steps[index].title,
    )
  );
}

export function reconcileRoutine(tasks, oldRule, newRule, today) {
  if (!isCalendarDate(today)) fail('INVALID_RECURRENCE', 'Некоректна поточна дата.');
  const normalized = validateTasks(tasks);
  const previous = oldRule == null ? null : validateRoutines([oldRule])[0];
  const replacement = newRule == null ? null : validateRoutines([newRule])[0];
  if (previous && replacement && previous.id !== replacement.id) {
    fail('INVALID_RECURRENCE', 'Не можна змінювати ідентифікатор правила повторення.');
  }
  if (!previous) return normalized;
  return normalized.filter(
    (task) => task.routineId !== previous.id || task.occurrenceDate < today || !isPristine(task, previous),
  );
}

function encodeBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

function decodeBase64(value, exactLength) {
  if (typeof value !== 'string' || value.length > MAX_WORKSPACE_BYTES ||
      value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value)) {
    fail('INVALID_RECORD', 'Пошкоджені зашифровані дані простору.');
  }
  let bytes;
  try {
    bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  } catch {
    fail('INVALID_RECORD', 'Пошкоджені зашифровані дані простору.');
  }
  if ((exactLength !== undefined && bytes.length !== exactLength) || encodeBase64(bytes) !== value) {
    fail('INVALID_RECORD', 'Пошкоджені зашифровані дані простору.');
  }
  return bytes;
}

function isPinLength(length) {
  return length === 4 || (Number.isInteger(length) && length >= 6 && length <= 12);
}

function checkRateLimit() {
  const now = Date.now();
  if (now < pinBlockedUntil) {
    const secs = Math.ceil((pinBlockedUntil - now) / 1000);
    fail('PIN_COOLDOWN', `Забагато спроб. Зачекай ${secs} с.`);
  }
}

function registerPinResult(ok) {
  if (ok) {
    failedPinAttempts = 0;
    pinBlockedUntil = 0;
    return;
  }
  failedPinAttempts += 1;
  if (failedPinAttempts >= 8) pinBlockedUntil = Date.now() + 10000;
  else if (failedPinAttempts >= 5) pinBlockedUntil = Date.now() + 3000;
}

function checkPinLength(record, pin) {
  if (record.version >= 6 && record.profile.pinLength !== pin.length) {
    registerPinResult(false);
    fail('WRONG_PIN', 'Невірний PIN-код.');
  }
}

function associatedData(profile, version = STORAGE_VERSION) {
  return encoder.encode(JSON.stringify({
    format: FORMAT,
    version,
    name: profile.name,
    createdAt: profile.createdAt,
    ...(version >= 6 ? { pinLength: profile.pinLength } : {}),
  }));
}

async function deriveKey(pin, salt, { allowLegacy = false } = {}) {
  validatePin(pin, { allowLegacy });
  const crypto = getCrypto();
  const pinBytes = encoder.encode(pin);
  try {
    const material = await crypto.subtle.importKey('raw', pinBytes, 'PBKDF2', false, ['deriveKey']);
    return await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  } finally {
    pinBytes.fill(0);
  }
}

async function encryptWorkspace(profile, workspace, key, salt) {
  const crypto = getCrypto();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify({
    version: STORAGE_VERSION,
    tasks: workspace.tasks,
    routines: workspace.routines,
    notes: workspace.notes,
    folders: workspace.folders,
  }));
  try {
    if (plaintext.byteLength > MAX_WORKSPACE_BYTES) {
      fail('WORKSPACE_TOO_LARGE', 'Простір перевищує 16 МБ. Скоротіть кількість або довжину записів.');
    }
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: associatedData(profile), tagLength: 128 },
      key,
      plaintext,
    );
    return {
      algorithm: 'AES-GCM',
      kdf: 'PBKDF2',
      hash: 'SHA-256',
      iterations: ITERATIONS,
      salt: encodeBase64(salt),
      iv: encodeBase64(iv),
      ciphertext: encodeBase64(new Uint8Array(ciphertext)),
    };
  } finally {
    plaintext.fill(0);
  }
}

async function decryptWorkspace(record, key, { countFailure = true } = {}) {
  let plaintext;
  try {
    plaintext = await getCrypto().subtle.decrypt(
      { name: 'AES-GCM', iv: decodeBase64(record.encrypted.iv, 12), additionalData: associatedData(record.profile, record.version), tagLength: 128 },
      key,
      decodeBase64(record.encrypted.ciphertext),
    );
  } catch (error) {
    if (error instanceof StorageError) throw error;
    if (countFailure) registerPinResult(false);
    throw new StorageError('WRONG_PIN', 'Невірний PIN-код.', { cause: error });
  }
  if (countFailure) registerPinResult(true);
  let data;
  try {
    data = JSON.parse(decoder.decode(plaintext));
  } catch {
    fail('INVALID_RECORD', 'Зашифровані дані пошкоджено.');
  } finally {
    new Uint8Array(plaintext).fill(0);
  }
  if (!isObject(data) || data.version !== record.version) fail('INVALID_RECORD', 'Формат даних простору не підтримано.');
  const tasks = validateTasks(data.tasks, { version: record.version });
  const routines = record.version < 4 && !Object.prototype.hasOwnProperty.call(data, 'routines')
    ? []
    : validateRoutines(data.routines, { version: record.version });
  const folders = record.version < 7 && !Object.prototype.hasOwnProperty.call(data, 'folders')
    ? []
    : validateFolders(data.folders ?? []);
  const folderIds = new Set(folders.map((folder) => folder.id));
  const notes = record.version < 7 && !Object.prototype.hasOwnProperty.call(data, 'notes')
    ? []
    : validateNotes(data.notes ?? [], { folderIds });
  return { tasks, routines, notes, folders };
}

function validateRecord(record) {
  if (!isObject(record) || !isId(record.id) || !Number.isSafeInteger(record.revision) || record.revision < 1 ||
      record.format !== FORMAT || !SUPPORTED_VERSIONS.includes(record.version) ||
      !isObject(record.profile) || !isObject(record.encrypted) ||
      typeof record.profile.name !== 'string' || !record.profile.name.trim() ||
      !isTimestamp(record.profile.createdAt) ||
      (record.version >= 6 && !isPinLength(record.profile.pinLength)) ||
      record.encrypted.algorithm !== 'AES-GCM' || record.encrypted.kdf !== 'PBKDF2' ||
      record.encrypted.hash !== 'SHA-256' || record.encrypted.iterations !== ITERATIONS) {
    fail('INVALID_RECORD', 'Локальні дані простору пошкоджено.');
  }
  decodeBase64(record.encrypted.salt, 16);
  decodeBase64(record.encrypted.iv, 12);
  const ciphertext = decodeBase64(record.encrypted.ciphertext);
  if (ciphertext.length < 16) fail('INVALID_RECORD', 'Зашифровані дані простору неповні.');
  return record;
}

function openDatabase() {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise((resolve, reject) => {
    let request;
    try {
      if (!globalThis.indexedDB) throw new Error('IndexedDB unavailable');
      request = globalThis.indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    } catch (error) { reject(mapStorageError(error)); return; }
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    let rejected = false;
    request.onblocked = () => {
      rejected = true;
      reject(new StorageError('STORAGE_BLOCKED', 'Закрийте інші вкладки «НА КОНТРОЛІ» й повторіть спробу.'));
    };
    request.onerror = () => reject(mapStorageError(request.error));
    request.onsuccess = () => {
      const database = request.result;
      if (rejected) { database.close(); return; }
      database.onversionchange = () => { database.close(); databasePromise = undefined; };
      database.onclose = () => { databasePromise = undefined; };
      resolve(database);
    };
  }).catch((error) => { databasePromise = undefined; throw error; });
  return databasePromise;
}

async function transaction(mode, run, session) {
  const database = await openDatabase();
  const sessionState = session ? getSession(session) : null;
  return new Promise((resolve, reject) => {
    let tx;
    let result;
    let failure;
    try {
      tx = database.transaction(STORE_NAME, mode);
      sessionState?.transactions.add(tx);
      tx.oncomplete = () => {
        sessionState?.transactions.delete(tx);
        resolve(result);
      };
      tx.onabort = () => {
        sessionState?.transactions.delete(tx);
        const revoked = session && !sessions.has(session);
        reject(failure ?? (revoked ? new StorageError('INVALID_SESSION', 'Введіть PIN ще раз.') : mapStorageError(tx.error)));
      };
      tx.onerror = (event) => { failure ??= mapStorageError(event.target?.error ?? tx.error); };
      run(tx.objectStore(STORE_NAME), (value) => { result = value; }, (error) => {
        failure = mapStorageError(error);
        tx.abort();
      });
    } catch (error) {
      failure = mapStorageError(error);
      if (tx) { try { tx.abort(); } catch { reject(failure); } }
      else reject(failure);
    }
  });
}

async function readRecord(id) {
  if (!isId(id)) fail('PROFILE_NOT_FOUND', 'Простір не знайдено.');
  const record = await transaction('readonly', (store, setResult) => {
    const request = store.get(id);
    request.onsuccess = () => setResult(request.result);
  });
  if (!record) fail('PROFILE_NOT_FOUND', 'Простір ще не створено або видалено.');
  return validateRecord(record);
}

function newId() {
  const crypto = getCrypto();
  if (crypto.randomUUID) return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function createSession(record, workspace, key, pinLength) {
  const folders = validateFolders(workspace.folders);
  const folderIds = new Set(folders.map((folder) => folder.id));
  const tasks = validateTasks(workspace.tasks);
  const routines = validateRoutines(workspace.routines);
  const notes = validateNotes(workspace.notes, { folderIds });
  const session = {
    id: record.id,
    name: SPACE_NAME,
    storedName: record.profile.name,
    createdAt: record.profile.createdAt,
    tasks,
    routines,
    notes,
    folders,
    revision: record.revision,
    pinLength,
  };
  sessions.set(session, {
    id: record.id,
    storedName: record.profile.name,
    createdAt: record.profile.createdAt,
    key,
    salt: decodeBase64(record.encrypted.salt, 16),
    revision: record.revision,
    pinLength,
    transactions: new Set(),
    pending: Promise.resolve(),
    tasks: validateTasks(tasks),
    routines: validateRoutines(routines),
    folders: validateFolders(folders),
    notes: validateNotes(notes, { folderIds }),
  });
  return session;
}

function getSession(session) {
  const state = isObject(session) && sessions.get(session);
  if (!state) fail('INVALID_SESSION', 'Введіть PIN ще раз.');
  return state;
}

function enqueue(session, operation) {
  const state = getSession(session);
  const result = state.pending.then(() => operation(getSession(session)));
  state.pending = result.catch(() => {});
  return result;
}

export function revokeSession(session) {
  if (!isObject(session)) return;
  const state = sessions.get(session);
  sessions.delete(session);
  if (state) {
    for (const tx of state.transactions) {
      try { tx.abort(); } catch {}
    }
    state.transactions.clear();
    state.key = null;
    state.routines = [];
    state.tasks = [];
    state.notes = [];
    state.folders = [];
    state.salt.fill(0);
  }
  session.tasks = [];
  session.routines = [];
  session.notes = [];
  session.folders = [];
}

export async function getSpaceInfo() {
  const records = await transaction('readonly', (store, setResult) => {
    const request = store.getAll(undefined, 1);
    request.onsuccess = () => setResult(request.result);
  });
  if (!records || records.length === 0) return null;
  const record = records[0];
  try {
    const validated = validateRecord(record);
    return {
      id: validated.id,
      name: SPACE_NAME,
      createdAt: validated.profile.createdAt,
      pinLength: validated.profile.pinLength ?? 4,
      damaged: false,
    };
  } catch {
    return { id: record?.id || 'damaged', name: SPACE_NAME, createdAt: null, pinLength: 4, damaged: true };
  }
}

export async function createSpace(pin) {
  validatePin(pin);
  const profile = { name: SPACE_NAME, createdAt: new Date().toISOString(), pinLength: pin.length };
  const salt = getCrypto().getRandomValues(new Uint8Array(16));
  const key = await deriveKey(pin, salt);
  const empty = { tasks: [], routines: [], notes: [], folders: [] };
  const record = {
    id: newId(),
    revision: 1,
    format: FORMAT,
    version: STORAGE_VERSION,
    profile,
    encrypted: await encryptWorkspace(profile, empty, key, salt),
  };
  await transaction('readwrite', (store, setResult, abort) => {
    const countReq = store.count();
    countReq.onsuccess = () => {
      if (countReq.result > 0) {
        abort(new StorageError('SPACE_EXISTS', 'Простір уже створено. Введи PIN для входу.'));
        return;
      }
      store.add(record);
    };
  });
  return createSession(record, empty, key, pin.length);
}

export async function unlockSpace(id, pin) {
  checkRateLimit();
  validatePin(pin, { allowLegacy: true });
  const record = await readRecord(id);
  checkPinLength(record, pin);
  const key = await deriveKey(pin, decodeBase64(record.encrypted.salt, 16), { allowLegacy: true });
  return createSession(record, await decryptWorkspace(record, key), key, pin.length);
}

export async function verifySpacePin(id, pin) {
  const tempSession = await unlockSpace(id, pin);
  revokeSession(tempSession);
  return true;
}

export async function reloadSession(session) {
  getSession(session);
  return enqueue(session, async (state) => {
    const record = await readRecord(state.id);
    getSession(session);
    if (record.revision === state.revision) return session;
    let workspace;
    try {
      workspace = await decryptWorkspace(record, state.key, { countFailure: false });
    } catch {
      revokeSession(session);
      fail('INVALID_SESSION', 'Простір оновлено в іншому вікні. Введіть PIN ще раз.');
    }
    getSession(session);
    const folderIds = new Set(workspace.folders.map((folder) => folder.id));
    state.revision = record.revision;
    state.salt = decodeBase64(record.encrypted.salt, 16);
    state.tasks = validateTasks(workspace.tasks);
    state.routines = validateRoutines(workspace.routines);
    state.folders = validateFolders(workspace.folders);
    state.notes = validateNotes(workspace.notes, { folderIds });
    session.revision = record.revision;
    session.tasks = workspace.tasks;
    session.routines = workspace.routines;
    session.folders = workspace.folders;
    session.notes = workspace.notes;
    return session;
  });
}

export async function saveTasks(session, tasks) {
  return saveWorkspace(session, { tasks });
}

export async function saveWorkspace(session, workspace) {
  getSession(session);
  if (!isObject(workspace)) fail('INVALID_TASKS', 'Некоректні дані простору.');
  const changes = {};
  if (workspace.tasks !== undefined) changes.tasks = validateTasks(workspace.tasks, { enforceCompletion: true });
  if (workspace.routines !== undefined) changes.routines = validateRoutines(workspace.routines);
  if (workspace.folders !== undefined) changes.folders = validateFolders(workspace.folders);
  if (workspace.notes !== undefined) changes.notes = validateNotes(workspace.notes);
  if (!Object.keys(changes).length) fail('INVALID_TASKS', 'Немає даних для збереження.');

  return enqueue(session, async (state) => {
    const revision = state.revision;
    const folders = changes.folders ?? state.folders;
    const folderIds = new Set(folders.map((folder) => folder.id));
    const tasks = changes.tasks ?? state.tasks;
    const routines = changes.routines ?? state.routines;
    const notes = validateNotes(changes.notes ?? state.notes, { folderIds });
    const profile = { name: state.storedName, createdAt: state.createdAt, pinLength: state.pinLength };
    const encrypted = await encryptWorkspace(profile, { tasks, routines, notes, folders }, state.key, state.salt);
    getSession(session);
    let nextRevision = revision + 1;
    await transaction('readwrite', (store, setResult, abort) => {
      const request = store.get(state.id);
      request.onsuccess = () => {
        try {
          getSession(session);
          if (!request.result) fail('PROFILE_NOT_FOUND', 'Простір уже скинуто.');
          nextRevision = (request.result.revision || revision) + 1;
          store.put({ id: state.id, revision: nextRevision, format: FORMAT, version: STORAGE_VERSION, profile, encrypted });
        } catch (error) { abort(error); }
      };
    }, session);
    getSession(session);
    state.revision = nextRevision;
    state.tasks = validateTasks(tasks);
    state.routines = validateRoutines(routines);
    state.folders = validateFolders(folders);
    state.notes = validateNotes(notes, { folderIds });
    session.revision = nextRevision;
    session.tasks = tasks;
    session.routines = routines;
    session.folders = folders;
    session.notes = notes;
    return session;
  });
}

export async function changePin(session, currentPin, newPin) {
  checkRateLimit();
  validatePin(currentPin, { allowLegacy: true });
  validatePin(newPin);
  return enqueue(session, async (state) => {
    const revision = state.revision;
    const record = await readRecord(state.id);
    getSession(session);
    checkPinLength(record, currentPin);
    const currentKey = await deriveKey(currentPin, decodeBase64(record.encrypted.salt, 16), { allowLegacy: true });
    getSession(session);
    const workspace = await decryptWorkspace(record, currentKey);
    getSession(session);
    const salt = getCrypto().getRandomValues(new Uint8Array(16));
    const key = await deriveKey(newPin, salt);
    getSession(session);
    const profile = { name: SPACE_NAME, createdAt: record.profile.createdAt, pinLength: newPin.length };
    const encrypted = await encryptWorkspace(profile, workspace, key, salt);
    getSession(session);
    let nextRevision = revision + 1;
    await transaction('readwrite', (store, setResult, abort) => {
      const request = store.get(state.id);
      request.onsuccess = () => {
        try {
          getSession(session);
          if (!request.result) fail('PROFILE_NOT_FOUND', 'Простір уже скинуто.');
          nextRevision = (request.result.revision || revision) + 1;
          store.put({ id: state.id, revision: nextRevision, format: FORMAT, version: STORAGE_VERSION, profile, encrypted });
        } catch (error) { abort(error); }
      };
    }, session);
    getSession(session);
    const folderIds = new Set(workspace.folders.map((folder) => folder.id));
    state.key = key;
    state.salt = salt;
    state.storedName = SPACE_NAME;
    state.pinLength = newPin.length;
    state.revision = nextRevision;
    state.routines = validateRoutines(workspace.routines);
    state.tasks = validateTasks(workspace.tasks);
    state.folders = validateFolders(workspace.folders);
    state.notes = validateNotes(workspace.notes, { folderIds });
    session.storedName = SPACE_NAME;
    session.pinLength = newPin.length;
    session.revision = nextRevision;
    session.tasks = workspace.tasks;
    session.routines = workspace.routines;
    session.folders = workspace.folders;
    session.notes = workspace.notes;
    return session;
  });
}

export async function deleteSpace(session) {
  return enqueue(session, async () => {
    await transaction('readwrite', (store) => {
      store.clear();
    }, session);
    revokeSession(session);
  });
}

export async function requestPersistence() {
  try {
    if (!globalThis.navigator?.storage?.persist) return false;
    if (await globalThis.navigator.storage.persisted?.()) return true;
    return Boolean(await globalThis.navigator.storage.persist());
  } catch { return false; }
}
