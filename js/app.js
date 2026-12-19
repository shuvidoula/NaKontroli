import {
  SPACE_NAME,
  localToday,
  localTime,
  parseDate,
  addDays,
  nextHalfHour,
  formatDate,
  relativeDate,
  normalizeFolderName,
  transitionCompletion,
  occurrenceDates,
  materializeRoutines,
  reconcileRoutine,
  getSpaceInfo,
  createSpace,
  unlockSpace,
  verifySpacePin,
  reloadSession,
  saveTasks,
  saveWorkspace,
  changePin,
  deleteSpace,
  revokeSession,
  requestPersistence,
} from './store.js';

export const ALERT_MILESTONES = [60, 30, 10];
const WEEKDAY_NAMES = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Нд'];
const IDLE_LOCK_MS = 10 * 60 * 1000;
const HIDDEN_LOCK_MS = 5 * 60 * 1000;

export function noteLine(line) {
  const [, indent, mark = '', text] = line.match(/^([ \t]*)(?:(\d{1,6}[.)]|[•☐☑-])(?:[ \t]+|$))?(.*)$/su);
  const kind = !mark ? '' : mark === '☐' || mark === '☑' ? 'check' : /\d/u.test(mark) ? 'number' : 'bullet';
  return { indent, mark, text, kind };
}

function notePrefix(kind, number) {
  if (kind === 'number') return `${number}. `;
  return kind === 'check' ? '☐ ' : '• ';
}

export function noteFormat({ value, start, end }, kind) {
  const from = value.slice(0, start).lastIndexOf('\n') + 1;
  const last = end > start && value[end - 1] === '\n' ? end - 1 : end;
  const next = value.indexOf('\n', last);
  const to = next === -1 ? value.length : next;
  const lines = value.slice(from, to).split('\n').map(noteLine);
  const remove = lines.every((line) => line.kind === kind);
  const previous = from ? noteLine(value.slice(0, from - 1).split('\n').pop()) : null;
  const first = previous?.kind === 'number' ? parseInt(previous.mark, 10) + 1 : 1;
  const replacement = lines.map((line, index) => {
    const prefix = remove ? '' : kind === 'check' && line.mark === '☑' ? '☑ ' : notePrefix(kind, first + index);
    return line.indent + prefix + line.text;
  }).join('\n');
  const caret = Math.max(from, start + replacement.length - (to - from));
  return {
    value: value.slice(0, from) + replacement + value.slice(to),
    start: start === end ? caret : from,
    end: start === end ? caret : from + replacement.length,
  };
}

export function noteContinue({ value, start, end }) {
  const left = value.slice(0, start);
  const from = left.lastIndexOf('\n') + 1;
  const line = noteLine(left.slice(from));
  if (!line.kind) return null;
  const right = value.slice(end);
  if (!line.text.trim() && !right.split('\n', 1)[0].trim()) {
    return { value: value.slice(0, from) + right, start: from, end: from };
  }
  const number = parseInt(line.mark, 10) + 1;
  const insertion = `\n${line.indent}${notePrefix(line.kind, number)}`;
  let tail = right;
  if (line.kind === 'number' && right.includes('\n')) {
    const rows = right.split('\n');
    for (let i = 1; i < rows.length; i += 1) {
      const row = noteLine(rows[i]);
      if (row.kind !== 'number' || row.indent !== line.indent) break;
      rows[i] = row.indent + notePrefix('number', number + i) + row.text;
    }
    tail = rows.join('\n');
  }
  const caret = start + insertion.length;
  return { value: left + insertion + tail, start: caret, end: caret };
}

export function extractTaskFromNote(title, body) {
  const lines = body.split('\n').map(noteLine);
  const rows = lines.filter((row) => row.text.trim());
  const hasChecks = lines.some((row) => row.kind === 'check');
  const heading = title.trim() || (!rows[0]?.kind && rows.shift()?.text.trim()) || 'Етапи з нотатки';
  const useList = rows.some((row) => row.kind);
  const steps = rows.filter((row) => (hasChecks ? row.mark === '☐' : !useList || row.kind)).map((row) => row.text.trim());
  if (heading.length > 500 || steps.length > 100 || steps.some((step) => step.length > 500)) {
    throw new Error('Для задачі потрібно до 100 етапів і до 500 символів у кожному рядку. Скороти текст або виділи потрібні пункти.');
  }
  if (hasChecks && !steps.length) {
    throw new Error('Немає невиконаних етапів. Додай пункт або виділи текст для задачі.');
  }
  return { title: heading, steps };
}

export function upcomingAlerts(tasks, now = Date.now()) {
  if (!Number.isFinite(now)) throw new Error('Некоректний поточний час.');
  return tasks.flatMap((task) => {
    if (task.done || !task.time || !parseDate(task.date) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(task.time)) return [];
    const dueAt = new Date(`${task.date}T${task.time}:00`).getTime();
    const remaining = (dueAt - now) / 60000;
    if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 60) return [];
    const milestone = remaining <= 10 ? 10 : remaining <= 30 ? 30 : 60;
    return [{ task, dueAt, milestone, minutes: Math.ceil(remaining), schedule: `${task.id}|${task.date}|${task.time}` }];
  }).sort((a, b) => a.dueAt - b.dueAt || a.task.id.localeCompare(b.task.id));
}

export function formatRuleSummary(rule) {
  if (!rule) return 'Повтор';
  if (rule.frequency === 'daily') return 'Повтор · Щодня';
  if (rule.frequency === 'monthly') return `Повтор · ${Number(rule.startDate.slice(8))}-го щомісяця`;
  const days = rule.weekdays;
  if (days.length === 5 && days.join('') === '12345') return 'Повтор · Будні';
  return `Повтор · ${days.map((d) => WEEKDAY_NAMES[d - 1]).join(', ')}`;
}

class PinCirclesPad {
  constructor({ mount, onComplete, length = 4 }) {
    this.mount = mount;
    this.onComplete = onComplete;
    this.length = length;
    this.value = '';
    this.locked = false;
    this.build();
  }

  build() {
    this.mount.replaceChildren();
    this.mount.className = 'pin-widget';

    this.dotsWrap = document.createElement('div');
    this.dotsWrap.className = 'pin-circles';
    this.dotsWrap.setAttribute('aria-hidden', 'true');
    this.dots = [];
    for (let i = 0; i < this.length; i += 1) {
      const dot = document.createElement('span');
      dot.className = 'pin-circle';
      this.dots.push(dot);
      this.dotsWrap.append(dot);
    }

    this.errorEl = document.createElement('p');
    this.errorEl.className = 'pin-error-msg';
    this.errorEl.setAttribute('role', 'alert');

    this.grid = document.createElement('div');
    this.grid.className = 'pin-pad';
    this.grid.setAttribute('role', 'group');
    this.grid.setAttribute('aria-label', 'Цифрова клавіатура PIN');

    for (const key of ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'clear', '0', 'delete']) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pin-key';
      if (/^\d$/.test(key)) {
        btn.dataset.pinDigit = key;
        btn.textContent = key;
        btn.addEventListener('click', () => this.append(key));
      } else {
        btn.classList.add('pin-key-action');
        btn.dataset.pinAction = key;
        btn.textContent = key === 'clear' ? 'Скинути' : '⌫';
        btn.setAttribute('aria-label', key === 'clear' ? 'Очистити всі цифри' : 'Видалити останню цифру');
        btn.addEventListener('click', () => this.erase(key === 'clear'));
      }
      this.grid.append(btn);
    }

    this.mount.append(this.dotsWrap, this.errorEl, this.grid);
    this.render();
  }

  setLength(length = 4) {
    const target = Number.isInteger(length) && length >= 4 && length <= 12 ? length : 4;
    if (target === this.length) {
      this.reset();
      return;
    }
    this.length = target;
    this.value = '';
    this.build();
  }

  handleKeydown(event) {
    if (this.locked || event.ctrlKey || event.metaKey || event.altKey) return false;
    if (/^\d$/.test(event.key)) {
      event.preventDefault();
      this.append(event.key);
      return true;
    }
    if (event.key === 'Backspace' || event.key === 'Delete') {
      event.preventDefault();
      this.erase(event.key === 'Delete');
      return true;
    }
    return false;
  }

  append(digit) {
    if (this.locked || this.value.length >= this.length) return;
    this.errorEl.textContent = '';
    this.dotsWrap.classList.remove('is-error');
    this.value += digit;
    this.render();
    if (this.value.length === this.length) {
      const submitted = this.value;
      this.locked = true;
      setTimeout(async () => {
        try {
          await this.onComplete?.(submitted);
        } finally {
          this.locked = false;
        }
      }, 110);
    }
  }

  erase(all = false) {
    if (this.locked || !this.value.length) return;
    this.errorEl.textContent = '';
    this.dotsWrap.classList.remove('is-error');
    this.value = all ? '' : this.value.slice(0, -1);
    this.render();
  }

  fail(message) {
    this.value = '';
    this.render();
    this.errorEl.textContent = message;
    this.dotsWrap.classList.remove('is-error');
    void this.dotsWrap.offsetWidth;
    this.dotsWrap.classList.add('is-error');
  }

  reset(clearError = true) {
    this.value = '';
    this.locked = false;
    if (clearError) {
      this.errorEl.textContent = '';
      this.dotsWrap.classList.remove('is-error');
    }
    this.render();
  }

  render() {
    this.dots.forEach((dot, index) => {
      dot.classList.toggle('filled', index < this.value.length);
    });
  }
}

class StepEditor {
  constructor({ list, input, addButton, count, status, scrollContainer, error, icon, helpId = 'step-drag-help', onChange = null }) {
    Object.assign(this, { list, input, addButton, count, status, scrollContainer, error, icon, helpId, onChange });
    this.steps = [];
    this.pendingId = null;
    this.drag = null;
    this.frame = null;
    addButton.addEventListener('click', () => this.add());
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        this.add();
      }
    });
    input.addEventListener('input', () => {
      if (!input.value.trim()) this.pendingId = null;
      this.updateLabels();
      this.onChange?.();
    });
    list.addEventListener('pointerdown', (event) => this.startDrag(event));
    list.addEventListener('pointermove', (event) => this.moveDrag(event));
    list.addEventListener('pointerup', (event) => {
      if (this.drag?.pointerId === event.pointerId) this.finishDrag();
    });
    list.addEventListener('pointercancel', () => this.finishDrag(true));
    list.addEventListener('lostpointercapture', () => this.finishDrag(true));
    scrollContainer.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && this.drag) {
        event.preventDefault();
        event.stopPropagation();
        this.finishDrag(true);
      }
    });
  }

  reset(steps = []) {
    this.finishDrag(true);
    this.steps = steps.map((step) => ({
      ...step,
      done: Boolean(step.done),
      completedAt: step.completedAt ?? null,
      completionHistory: (step.completionHistory || []).map((event) => ({ ...event })),
    }));
    this.pendingId = null;
    this.input.value = '';
    this.status.textContent = '';
    this.render();
  }

  add() {
    if (this.drag) return;
    const title = this.input.value.trim();
    if (!title) {
      this.input.focus();
      return;
    }
    if (this.steps.length >= 100) {
      if (this.error) this.error.textContent = 'У задачі може бути не більше 100 етапів.';
      return;
    }
    const id = this.pendingId || crypto.randomUUID();
    this.pendingId = null;
    this.steps.push({ id, title, done: false, completedAt: null, completionHistory: [] });
    this.input.value = '';
    if (this.error) this.error.textContent = '';
    this.render();
    this.input.focus();
    this.onChange?.();
  }

  collect({ allowPartial = false } = {}) {
    if (!allowPartial) this.finishDrag();
    const pending = this.input.value.trim();
    let steps = this.steps.map((step) => ({
      ...step,
      title: step.title.trim(),
      completionHistory: (step.completionHistory || []).map((event) => ({ ...event })),
    }));
    if (allowPartial) {
      steps = steps.filter((step) => step.title.length > 0);
    }
    if (pending) {
      if (!this.pendingId) this.pendingId = crypto.randomUUID();
      if (!allowPartial || steps.length < 100) {
        steps.push({ id: this.pendingId, title: pending, done: false, completedAt: null, completionHistory: [] });
      }
    }
    if (steps.length > 100) throw new Error('У задачі може бути не більше 100 етапів.');
    if (!allowPartial && steps.some((step) => !step.title)) {
      throw new Error('Заповни текст кожного етапу або видали порожній етап.');
    }
    return steps;
  }

  render() {
    this.list.replaceChildren();
    for (const step of this.steps) {
      const row = document.createElement('li');
      row.dataset.stepId = step.id;
      row.className = 'step-edit-row';
      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = 'step-drag-handle';
      handle.setAttribute('aria-describedby', this.helpId);
      handle.append(this.icon('grip'));
      handle.addEventListener('keydown', (event) => {
        if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        if (this.drag) return;
        const index = this.steps.findIndex((item) => item.id === step.id);
        const next = index + (event.key === 'ArrowUp' ? -1 : 1);
        if (next < 0 || next >= this.steps.length) return;
        const sibling = this.list.children[next];
        this.list.insertBefore(row, next < index ? sibling : sibling.nextSibling);
        this.syncOrder();
        handle.focus({ preventScroll: true });
        row.scrollIntoView({ block: 'nearest' });
        this.announce(step.id);
        this.onChange?.();
      });
      const number = document.createElement('span');
      number.className = 'step-number';
      number.setAttribute('aria-hidden', 'true');
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'form-control step-title-input';
      input.maxLength = 500;
      input.autocomplete = 'off';
      input.value = step.title;
      input.addEventListener('input', () => {
        step.title = input.value;
        this.onChange?.();
      });
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.isComposing) {
          event.preventDefault();
          this.input.focus();
        }
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'step-remove-button';
      remove.dataset.stepAction = 'delete';
      remove.append(this.icon('trash'));
      remove.addEventListener('click', () => {
        if (this.drag) return;
        this.steps = this.steps.filter((item) => item.id !== step.id);
        this.render();
        this.input.focus({ preventScroll: true });
        this.onChange?.();
      });
      row.append(handle, number, input, remove);
      this.list.append(row);
    }
    this.updateLabels();
  }

  updateLabels() {
    const pendingCount = this.input.value.trim() ? 1 : 0;
    this.count.textContent = `${this.steps.length + pendingCount} / 100`;
    [...this.list.children].forEach((row, index) => {
      row.querySelector('.step-number').textContent = String(index + 1).padStart(2, '0');
      row.querySelector('.step-title-input').setAttribute('aria-label', `Текст етапу ${index + 1}`);
      row.querySelector('.step-drag-handle').setAttribute('aria-label', `Перемістити етап ${index + 1}`);
      row.querySelector('.step-remove-button').setAttribute('aria-label', `Видалити етап ${index + 1}`);
    });
  }

  syncOrder() {
    const byId = new Map(this.steps.map((step) => [step.id, step]));
    this.steps = [...this.list.children].map((row) => byId.get(row.dataset.stepId));
    this.updateLabels();
  }

  announce(id) {
    const position = this.steps.findIndex((step) => step.id === id) + 1;
    this.status.textContent = `Етап переміщено на позицію ${position} з ${this.steps.length}.`;
  }

  startDrag(event) {
    const handle = event.target.closest('.step-drag-handle');
    if (!handle || this.drag || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    handle.focus({ preventScroll: true });
    const row = handle.closest('[data-step-id]');
    this.drag = { pointerId: event.pointerId, row, startY: event.clientY, y: event.clientY, moved: false, original: [...this.steps] };
    this.list.setPointerCapture(event.pointerId);
  }

  moveDrag(event) {
    if (!this.drag || this.drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    this.drag.y = event.clientY;
    if (!this.drag.moved && Math.abs(event.clientY - this.drag.startY) < 6) return;
    this.drag.moved = true;
    this.drag.row.classList.add('is-dragging');
    this.reorderAtPointer();
    if (!this.frame) this.frame = requestAnimationFrame(() => this.autoScroll());
  }

  reorderAtPointer() {
    if (!this.drag) return;
    const candidates = [...this.list.children].filter((row) => row !== this.drag.row);
    const before = candidates.find((row) => {
      const rect = row.getBoundingClientRect();
      return this.drag.y < rect.top + rect.height / 2;
    });
    if (this.drag.row.nextElementSibling !== (before || null)) {
      this.list.insertBefore(this.drag.row, before || null);
      this.syncOrder();
    }
  }

  autoScroll() {
    this.frame = null;
    if (!this.drag?.moved) return;
    const rect = this.scrollContainer.getBoundingClientRect();
    const distance = this.drag.y < rect.top + 64 ? -9 : this.drag.y > rect.bottom - 64 ? 9 : 0;
    if (distance) {
      this.scrollContainer.scrollTop += distance;
      this.reorderAtPointer();
    }
    this.frame = requestAnimationFrame(() => this.autoScroll());
  }

  finishDrag(cancel = false) {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = null;
    const drag = this.drag;
    this.drag = null;
    if (!drag) return;
    drag.row.classList.remove('is-dragging');
    if (cancel) {
      this.steps = drag.original;
      const rows = new Map([...this.list.children].map((row) => [row.dataset.stepId, row]));
      this.steps.forEach((step) => this.list.append(rows.get(step.id)));
      this.updateLabels();
    } else if (drag.moved) {
      this.announce(drag.row.dataset.stepId);
      this.onChange?.();
    }
    if (this.list.hasPointerCapture(drag.pointerId)) this.list.releasePointerCapture(drag.pointerId);
    drag.row.querySelector('.step-drag-handle')?.focus({ preventScroll: true });
  }
}

function initApp() {
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];

  const filters = { today: 'Сьогодні', upcoming: 'Заплановані', done: 'Виконані' };
  const timeFormatter = new Intl.DateTimeFormat('uk-UA', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const meetingDateFormatter = new Intl.DateTimeFormat('uk-UA', { day: '2-digit', month: '2-digit' });
  const noteDateFormatter = new Intl.DateTimeFormat('uk-UA', { day: 'numeric', month: 'short', year: 'numeric' });
  const completionFormatter = new Intl.DateTimeFormat('uk-UA', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });

  let session = null;
  let spaceInfo = null;
  let currentView = 'tasks';
  let currentFilter = 'today';
  let activeFolderId = 'all';
  let noteLimit = 60;
  let timelineDays = 7;
  let revealDate = null;
  let generatedThrough = null;
  let detailTaskId = null;
  let historyLimit = 100;
  let editingFolderId = null;
  let onFolderCreatedCallback = null;
  let confirmAction = null;
  let confirmSecondaryAction = null;
  let confirmRequiresPin = false;
  let busy = false;
  let toastTimer;
  let hiddenAt = null;
  let hiddenTimer;
  let idleTimer;
  let lastUpdateCheck = 0;
  let deferredInstall = null;
  let offlineReady = false;
  let updateWaiting = false;
  let reloadingForUpdate = false;
  let registration = null;
  let channel;
  let lastToday = localToday();
  let sessionEpoch = 0;
  let pendingLock = false;
  let repairWarning = '';

  let setupFirstPin = null;
  let changePinStep = 'current';
  let verifiedCurrentPin = null;
  let newPinCandidate = null;

  let taskSlot = null;
  let noteSlot = null;
  let taskDebounceTimer = null;
  let taskDeadlineTimer = null;
  let noteDebounceTimer = null;
  let noteDeadlineTimer = null;
  let saveChain = Promise.resolve();
  let closingTask = false;
  let closingNote = false;
  let noteReading = false;
  let noteBeforeSnap = null;

  const seenAlertKeys = new Set();
  let alertStorage = null;
  try {
    alertStorage = window.localStorage;
    for (const key of Object.keys(alertStorage)) {
      if (key.startsWith('na-kontroli-alert-receipts')) alertStorage.removeItem(key);
    }
  } catch {}
  const alertScope = new URL('.', location.href).pathname;
  const alertPreferenceKey = `na-kontroli-alert-settings:${alertScope}`;
  let alertPreferences = { enabled: true };
  try {
    const saved = JSON.parse(alertStorage?.getItem(alertPreferenceKey) || 'null');
    if (saved && typeof saved.enabled === 'boolean') alertPreferences = { enabled: saved.enabled };
  } catch {}
  let alertNotices = [];
  let alertCheckRunning = false;

  try { channel = new BroadcastChannel('na-kontroli-changes'); } catch {}

  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('drop', (event) => {
    if (!event.target?.closest?.('input, textarea')) event.preventDefault();
  });

  function icon(name, className = 'icon') {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', className);
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.append(use);
    return svg;
  }

  function isoWeekday(dateStr) {
    const parsed = parseDate(dateStr);
    const day = parsed ? parsed.getDay() : new Date().getDay();
    return day || 7;
  }

  function completionTime(at) {
    const time = document.createElement('time');
    time.dateTime = at;
    time.textContent = completionFormatter.format(new Date(at));
    return time;
  }

  function renderCompletion(container, entity) {
    container.replaceChildren();
    if (entity.completedAt) container.append(document.createTextNode('Виконано '), completionTime(entity.completedAt));
    else container.textContent = 'Час виконання не зафіксовано';
  }

  function hasIncompleteSteps(task) {
    return task.steps.some((step) => !step.done);
  }

  function repairIncompleteTasks(tasks, at) {
    return tasks.map((task) => (
      task.done && hasIncompleteSteps(task)
        ? { ...transitionCompletion(task, false, at), updatedAt: at }
        : task
    ));
  }

  function notifyChange(id) {
    channel?.postMessage({ id });
  }

  async function saveTaskChanges(tasks, routines = null) {
    const active = session;
    if (!active) return;
    const repaired = repairIncompleteTasks(tasks, new Date().toISOString());
    if (routines !== null) await saveWorkspace(active, { tasks: repaired, routines });
    else await saveTasks(active, repaired);
    if (active === session) {
      notifyChange(active.id);
      repairWarning = '';
      $('#storage-repair-note').textContent = '';
      $('#storage-repair-note').hidden = true;
    }
  }

  function toast(message, error = false) {
    clearTimeout(toastTimer);
    $('#toast').textContent = message;
    $('#toast').classList.toggle('error', error);
    $('#toast').hidden = false;
    toastTimer = setTimeout(() => { $('#toast').hidden = true; }, error ? 6500 : 3000);
  }

  function showDialog(id, focusId) {
    const dialog = $(id);
    if (dialog.open) return;
    const error = dialog.querySelector('.form-error');
    if (error) error.textContent = '';
    dialog.showModal();
    if (focusId) $(focusId).focus();
  }

  function closeDialog(dialog) {
    if (busy || !dialog) return;
    if (dialog.id === 'task-dialog') {
      closeTaskDialog();
      return;
    }
    if (dialog.id === 'note-dialog') {
      closeNoteDialog();
      return;
    }
    dialog.close();
  }

  function hasUnsavedChanges() {
    const taskDirty = Boolean(taskSlot && taskSlot.revision !== taskSlot.committed);
    const noteDirty = Boolean(noteSlot && noteSlot.revision !== noteSlot.committed);
    return taskDirty || noteDirty;
  }

  function resetIdleTimer() {
    clearTimeout(idleTimer);
    if (!session) return;
    idleTimer = setTimeout(() => {
      if (!session || document.hidden) return;
      pendingLock = true;
      if (!busy) {
        pendingLock = false;
        lockSpace().catch(() => {});
      }
    }, IDLE_LOCK_MS);
  }

  for (const evt of ['pointerdown', 'keydown', 'touchstart', 'scroll']) {
    window.addEventListener(evt, () => {
      if (session) resetIdleTimer();
    }, { passive: true });
  }

  const unlockPad = new PinCirclesPad({
    mount: $('#unlock-pin-mount'),
    onComplete: async (pin) => {
      if (!spaceInfo || spaceInfo.damaged || busy) return;
      const epoch = sessionEpoch;
      try {
        const unlocked = await unlockSpace(spaceInfo.id, pin);
        unlockPad.reset();
        await enterSpace(unlocked, epoch);
      } catch (error) {
        unlockPad.fail(error.message || 'Невірний PIN-код');
      }
    },
  });

  function resetSetupPinFlow() {
    setupFirstPin = null;
    $('#setup-pin-title').textContent = 'Придумай PIN-код';
    $('#setup-pin-subtitle').textContent = `Введи 4 цифри для захисту ${SPACE_NAME}`;
    $('#setup-pin-back').hidden = true;
    setupPad.reset();
  }

  const setupPad = new PinCirclesPad({
    mount: $('#setup-pin-mount'),
    onComplete: async (pin) => {
      if (busy) return;
      if (!setupFirstPin) {
        setupFirstPin = pin;
        $('#setup-pin-title').textContent = 'Повтори PIN-код';
        $('#setup-pin-subtitle').textContent = 'Введи ці самі 4 цифри ще раз';
        $('#setup-pin-back').hidden = false;
        setupPad.reset();
        return;
      }
      if (pin !== setupFirstPin) {
        setupFirstPin = null;
        $('#setup-pin-title').textContent = 'Придумай PIN-код';
        $('#setup-pin-subtitle').textContent = `Введи 4 цифри для захисту ${SPACE_NAME}`;
        $('#setup-pin-back').hidden = true;
        setupPad.fail('PIN-коди не збігаються — спробуй ще раз');
        return;
      }
      const epoch = sessionEpoch;
      try {
        const created = await createSpace(pin);
        $('#setup-pin-dialog').close();
        resetSetupPinFlow();
        spaceInfo = { id: created.id, name: SPACE_NAME, createdAt: created.createdAt, pinLength: 4, damaged: false };
        await enterSpace(created, epoch);
        notifyChange(created.id);
        toast('Простір готовий до роботи');
      } catch (error) {
        if (error.code === 'SPACE_EXISTS') {
          $('#setup-pin-dialog').close();
          await refreshSpaceState();
        } else {
          setupPad.fail(error.message || 'Не вдалося створити простір');
        }
      }
    },
  });

  $('#setup-pin-back').addEventListener('click', resetSetupPinFlow);

  function resetChangePinFlow() {
    changePinStep = 'current';
    verifiedCurrentPin = null;
    newPinCandidate = null;
    $('#change-pin-title').textContent = 'Поточний PIN-код';
    $('#change-pin-subtitle').textContent = 'Спочатку введи чинні 4 цифри';
    changePinPad.setLength(session?.pinLength || 4);
    changePinPad.reset();
  }

  const changePinPad = new PinCirclesPad({
    mount: $('#change-pin-mount'),
    onComplete: async (pin) => {
      if (!session || busy) return;
      if (changePinStep === 'current') {
        try {
          await verifySpacePin(session.id, pin);
          verifiedCurrentPin = pin;
          changePinStep = 'new';
          $('#change-pin-title').textContent = 'Новий PIN-код';
          $('#change-pin-subtitle').textContent = 'Придумай нові 4 цифри';
          changePinPad.setLength(4);
          changePinPad.reset();
        } catch (error) {
          changePinPad.fail(error.message || 'Невірний поточний PIN');
        }
        return;
      }
      if (changePinStep === 'new') {
        newPinCandidate = pin;
        changePinStep = 'confirm';
        $('#change-pin-title').textContent = 'Повтори новий PIN';
        $('#change-pin-subtitle').textContent = 'Підтвердь нові 4 цифри';
        changePinPad.reset();
        return;
      }
      if (pin !== newPinCandidate) {
        newPinCandidate = null;
        changePinStep = 'new';
        $('#change-pin-title').textContent = 'Новий PIN-код';
        $('#change-pin-subtitle').textContent = 'Придумай нові 4 цифри';
        changePinPad.fail('Нові PIN-коди не збігаються');
        return;
      }
      const expectedSession = session;
      const epoch = sessionEpoch;
      try {
        await changePin(expectedSession, verifiedCurrentPin, pin);
        if (session !== expectedSession || sessionEpoch !== epoch) return;
        notifyChange(expectedSession.id);
        $('#change-pin-dialog').close();
        resetChangePinFlow();
        toast('PIN-код змінено');
      } catch (error) {
        resetChangePinFlow();
        changePinPad.fail(error.message || 'Не вдалося змінити PIN');
      }
    },
  });

  const deletePinPad = new PinCirclesPad({
    mount: $('#delete-pin-mount'),
    onComplete: async (pin) => {
      if (!confirmRequiresPin || !confirmAction || busy) return;
      await work(null, async () => {
        try {
          await confirmAction(pin);
          $('#confirm-dialog').close();
          confirmAction = null;
        } catch (error) {
          deletePinPad.fail(error.message || 'Невірний PIN-код');
        }
      });
    },
  });

  document.addEventListener('keydown', (event) => {
    if (event.target.closest('input, textarea, select')) return;
    if ($('#setup-pin-dialog').open) {
      setupPad.handleKeydown(event);
    } else if ($('#change-pin-dialog').open) {
      changePinPad.handleKeydown(event);
    } else if ($('#confirm-dialog').open && confirmRequiresPin) {
      deletePinPad.handleKeydown(event);
    } else if (!session && !$('#lock-view').hidden && !document.querySelector('dialog[open]')) {
      unlockPad.handleKeydown(event);
    }
  });

  const taskDialog = $('#task-dialog');
  const taskScrollBody = $('#task-scroll-body');
  const taskStatusEl = $('#task-save-status');

  const taskSteps = new StepEditor({
    list: $('#steps-edit-list'),
    input: $('#step-title'),
    addButton: $('#add-step-button'),
    count: $('#step-count'),
    status: $('#step-reorder-status'),
    scrollContainer: taskScrollBody,
    error: $('#task-panel-error'),
    icon,
    onChange: () => scheduleTaskSave(),
  });

  function setTaskStatus(text, variant = '') {
    taskStatusEl.textContent = text;
    taskStatusEl.className = `creator-save-status${variant ? ` ${variant}` : ''}`;
  }

  function updateTaskRelativeDate() {
    const val = $('#task-date').value;
    $('#date-relative').textContent = parseDate(val) ? relativeDate(val) : '';
  }

  function renderTaskTimeUI() {
    const enabled = Boolean(taskSlot?.timeEnabled);
    $('#add-time-btn').hidden = enabled;
    $('#time-picker-row').hidden = !enabled;
    const status = $('#time-status');
    status.textContent = enabled ? ($('#task-time').value || 'Точний час') : 'Протягом дня';
    status.className = `field-status-hint${enabled ? ' active-hint' : ''}`;
  }

  function renderTaskRepeatUI() {
    const enabled = Boolean(taskSlot?.repeatEnabled);
    $('#add-repeat-btn').hidden = enabled;
    $('#repeat-picker-box').hidden = !enabled;
    const status = $('#repeat-status');

    if (!enabled) {
      status.textContent = 'Без повтору';
      status.className = 'field-status-hint';
      return;
    }

    const monthly = Boolean(taskSlot.repeatMonthly);
    const sorted = [...taskSlot.weekdays].sort((a, b) => a - b);
    const presetKey = monthly ? 'monthly' : sorted.join('');

    $$('#repeat-picker-box [data-preset]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.preset === presetKey));
    });
    $$('#task-weekdays [data-weekday]').forEach((btn) => {
      const active = !monthly && taskSlot.weekdays.has(Number(btn.dataset.weekday));
      btn.setAttribute('aria-pressed', String(active));
    });

    if (monthly) {
      const d = parseDate($('#task-date').value);
      status.textContent = d ? `Щомісяця · ${d.getDate()}-го` : 'Щомісяця';
      status.className = 'field-status-hint active-hint';
    } else if (sorted.length === 7) {
      status.textContent = 'Щодня';
      status.className = 'field-status-hint active-hint';
    } else if (sorted.length === 0) {
      status.textContent = 'Обери дні тижня';
      status.className = 'field-status-hint warn-hint';
    } else if (presetKey === '12345') {
      status.textContent = 'Будні · Пн–Пт';
      status.className = 'field-status-hint active-hint';
    } else {
      status.textContent = sorted.map((d) => WEEKDAY_NAMES[d - 1]).join(', ');
      status.className = 'field-status-hint active-hint';
    }
  }

  function syncTaskDeleteButton() {
    $('#delete-task-button').hidden = !(taskSlot?.taskSaved || taskSlot?.routineSaved);
  }

  function openCreateTask(prefill = null) {
    if (!session || taskDialog.open || noteDialog.open) return;
    closingTask = false;
    const now = new Date();
    const today = localToday(now);
    taskSlot = {
      fresh: true,
      taskId: crypto.randomUUID(),
      taskSaved: false,
      routineId: crypto.randomUUID(),
      routineSaved: false,
      originKind: 'task',
      initialDate: today,
      createdAt: now.toISOString(),
      revision: 0,
      committed: 0,
      timeEnabled: false,
      repeatEnabled: false,
      repeatMonthly: false,
      weekdays: new Set(),
    };
    $('#task-dialog-heading').textContent = 'Задача';
    $('#task-title').value = prefill?.title || '';
    $('#task-date').value = today;
    $('#task-time').value = '';
    $('#task-panel-error').textContent = '';
    taskSteps.reset((prefill?.steps || []).map((title) => ({
      id: crypto.randomUUID(),
      title,
      done: false,
      completedAt: null,
      completionHistory: [],
    })));
    updateTaskRelativeDate();
    renderTaskTimeUI();
    renderTaskRepeatUI();
    syncTaskDeleteButton();
    setTaskStatus('Автозбереження');
    taskDialog.showModal();
    taskScrollBody.scrollTop = 0;
    $('#task-title').focus();
    if (prefill?.title) scheduleTaskSave(true);
  }

  function openEditTask(task) {
    if (!session || !task || taskDialog.open || noteDialog.open) return;
    closingTask = false;
    const rule = task.routineId ? session.routines.find((item) => item.id === task.routineId) : null;
    const repeatEnabled = Boolean(rule);
    const repeatMonthly = rule?.frequency === 'monthly';
    const weekdays = !rule
      ? new Set()
      : rule.frequency === 'daily'
        ? new Set([1, 2, 3, 4, 5, 6, 7])
        : rule.frequency === 'weekly'
          ? new Set(rule.weekdays)
          : new Set();

    taskSlot = {
      fresh: false,
      taskId: task.id,
      taskSaved: true,
      routineId: rule ? rule.id : crypto.randomUUID(),
      routineSaved: Boolean(rule),
      originKind: task.kind || 'task',
      initialDate: task.date,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      revision: 0,
      committed: 0,
      timeEnabled: Boolean(task.time),
      repeatEnabled,
      repeatMonthly,
      weekdays,
    };

    $('#task-dialog-heading').textContent = 'Редагувати задачу';
    $('#task-title').value = task.title;
    $('#task-date').value = task.date;
    $('#task-time').value = task.time || '';
    $('#task-panel-error').textContent = '';
    taskSteps.reset(task.steps);
    updateTaskRelativeDate();
    renderTaskTimeUI();
    renderTaskRepeatUI();
    syncTaskDeleteButton();
    setTaskStatus(`Збережено · ${timeFormatter.format(new Date(task.updatedAt))}`, 'saved');
    taskDialog.showModal();
    taskScrollBody.scrollTop = 0;
    $('#task-title').focus();
  }

  function scheduleTaskSave(immediate = false) {
    if (!taskSlot || !session) return;
    taskSlot.revision += 1;
    $('#task-panel-error').textContent = '';
    setTaskStatus('Збереження…');
    clearTimeout(taskDebounceTimer);
    if (immediate) {
      flushTaskSave().catch(() => {});
      return;
    }
    taskDebounceTimer = setTimeout(() => {
      flushTaskSave().catch(() => {});
    }, 280);
    if (!taskDeadlineTimer) {
      taskDeadlineTimer = setTimeout(() => {
        taskDeadlineTimer = null;
        flushTaskSave().catch(() => {});
      }, 1400);
    }
  }

  function nextRoutineHorizon(rule, minDate) {
    let horizon = timelineEnd();
    if (minDate > horizon) horizon = minDate;
    if (occurrenceDates(rule, minDate, horizon).length > 0) return horizon;
    try {
      const lookahead = addDays(horizon, 35);
      const upcoming = occurrenceDates(rule, minDate, lookahead);
      if (upcoming.length > 0) return upcoming[0];
    } catch {}
    return horizon;
  }

  async function commitTaskSlot(slot, rev) {
    const active = session;
    if (!active) return;
    const title = $('#task-title').value.trim();
    const date = $('#task-date').value;
    const time = slot.timeEnabled ? ($('#task-time').value || null) : null;

    if (!title) {
      if (slot.fresh) {
        if (slot.taskSaved || slot.routineSaved) {
          const oldRule = active.routines.find((r) => r.id === slot.routineId) || null;
          const nextRoutines = active.routines.filter((r) => r.id !== slot.routineId);
          let nextTasks = active.tasks.filter((t) => t.id !== slot.taskId);
          if (oldRule) nextTasks = reconcileRoutine(nextTasks, oldRule, null, localToday());
          await saveTaskChanges(nextTasks, slot.routineSaved ? nextRoutines : null);
          slot.taskSaved = false;
          slot.routineSaved = false;
          syncTaskDeleteButton();
          renderTasks();
          checkTaskAlerts();
        }
        slot.committed = rev;
        setTaskStatus('Автозбереження');
        return;
      }
      slot.committed = rev;
      setTaskStatus('Введи назву задачі', 'error');
      return;
    }

    if (!parseDate(date)) {
      slot.committed = rev;
      setTaskStatus('Перевір дату', 'error');
      return;
    }
    if (slot.timeEnabled && (!time || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))) {
      slot.committed = rev;
      setTaskStatus('Перевір час', 'error');
      return;
    }
    if (slot.repeatEnabled && !slot.repeatMonthly && slot.weekdays.size === 0) {
      slot.committed = rev;
      setTaskStatus('Обери дні повтору', 'error');
      return;
    }

    const now = new Date().toISOString();
    const today = localToday();
    const steps = taskSteps.collect({ allowPartial: true });

    if (!slot.repeatEnabled) {
      const oldRule = slot.routineSaved ? (active.routines.find((r) => r.id === slot.routineId) || null) : null;
      const nextRoutines = oldRule ? active.routines.filter((r) => r.id !== slot.routineId) : null;
      const existingTask = active.tasks.find((t) => t.id === slot.taskId) || null;

      let baseTasks = active.tasks.filter((t) => t.id !== slot.taskId);
      if (oldRule) {
        baseTasks = reconcileRoutine(baseTasks, oldRule, null, today);
        baseTasks = baseTasks.filter((t) => t.routineId !== oldRule.id || t.done || t.occurrenceDate < today);
      }

      let standaloneTask = existingTask
        ? {
          ...existingTask,
          title,
          date,
          time,
          steps,
          routineId: null,
          occurrenceDate: null,
          updatedAt: now,
        }
        : {
          id: slot.taskId,
          title,
          date,
          time,
          steps,
          done: false,
          completedAt: null,
          completionHistory: [],
          createdAt: slot.createdAt,
          updatedAt: now,
          kind: slot.originKind || 'task',
          routineId: null,
          occurrenceDate: null,
        };

      if (standaloneTask.done && hasIncompleteSteps(standaloneTask)) {
        standaloneTask = transitionCompletion(standaloneTask, false, now);
      }

      await saveTaskChanges([...baseTasks, standaloneTask], nextRoutines);
      slot.routineSaved = false;
      slot.taskSaved = true;
      slot.updatedAt = now;
      slot.committed = rev;
      syncTaskDeleteButton();
      setTaskStatus(`Збережено · ${timeFormatter.format(new Date(now))}`, 'saved');
      onAfterTaskSave({ date, fresh: slot.fresh });
      return;
    }

    const sortedDays = [...slot.weekdays].sort((a, b) => a - b);
    const frequency = slot.repeatMonthly ? 'monthly' : sortedDays.length === 7 ? 'daily' : 'weekly';
    const ruleWeekdays = frequency === 'weekly' ? sortedDays : [];
    const oldRule = active.routines.find((r) => r.id === slot.routineId) || null;
    const startDate = (!oldRule || slot.fresh || frequency === 'monthly' || date !== slot.initialDate)
      ? date
      : (date < oldRule.startDate ? date : oldRule.startDate);

    const ruleSteps = steps.map(({ id, title: stepTitle }) => ({ id, title: stepTitle }));
    const rule = {
      id: slot.routineId,
      title,
      kind: oldRule?.kind || slot.originKind || 'task',
      frequency,
      startDate,
      time,
      monthOverflow: 'last-day',
      weekdays: ruleWeekdays,
      enabled: true,
      pausedOn: null,
      createdAt: oldRule?.createdAt || slot.createdAt,
      updatedAt: now,
      steps: ruleSteps,
      excludedDates: (oldRule?.excludedDates || []).filter((d) => d !== date),
    };

    if (rule.startDate < today && date >= today) {
      const existingOccDates = new Set(
        active.tasks.filter((t) => t.routineId === rule.id).map((t) => t.occurrenceDate),
      );
      const pastCandidates = occurrenceDates(rule, rule.startDate, addDays(today, -1))
        .filter((d) => !existingOccDates.has(d));
      if (pastCandidates.length) {
        rule.excludedDates = [...new Set([...rule.excludedDates, ...pastCandidates])].sort();
      }
    }

    let workingTasks = active.tasks.filter((t) => !(t.id === slot.taskId && t.routineId === null));
    const effectiveFrom = date < today ? date : today;
    if (oldRule) {
      workingTasks = reconcileRoutine(workingTasks, oldRule, rule, effectiveFrom);
    }

    workingTasks = workingTasks.flatMap((t) => {
      if (t.routineId !== rule.id || t.done || t.occurrenceDate < effectiveFrom) return [t];
      const stillScheduled = occurrenceDates(rule, t.occurrenceDate, t.occurrenceDate).length > 0;
      if (!stillScheduled) return [];
      const prevSteps = new Map(t.steps.map((s) => [s.id, s]));
      const mergedSteps = rule.steps.map((rs) => {
        const prev = prevSteps.get(rs.id);
        return prev
          ? { ...prev, title: rs.title }
          : { id: rs.id, title: rs.title, done: false, completedAt: null, completionHistory: [] };
      });
      return [{
        ...t,
        title: rule.title,
        time: rule.time,
        kind: rule.kind,
        steps: mergedSteps,
        updatedAt: now,
      }];
    });

    const horizon = nextRoutineHorizon(rule, effectiveFrom);
    const materialized = materializeRoutines(workingTasks, [rule], horizon, { now });
    const nextRoutines = [...active.routines.filter((r) => r.id !== rule.id), rule];

    await saveTaskChanges(materialized, nextRoutines);
    generatedThrough = null;
    slot.taskSaved = false;
    slot.routineSaved = true;
    slot.updatedAt = now;

    const matchingOcc = session?.tasks.find((t) => t.routineId === rule.id && t.occurrenceDate >= effectiveFrom);
    if (matchingOcc) slot.taskId = matchingOcc.id;

    slot.committed = rev;
    syncTaskDeleteButton();
    setTaskStatus(`Збережено · ${timeFormatter.format(new Date(now))}`, 'saved');
    onAfterTaskSave({ date: matchingOcc?.date || date, fresh: slot.fresh });
  }

  async function flushTaskSave() {
    clearTimeout(taskDebounceTimer);
    clearTimeout(taskDeadlineTimer);
    taskDebounceTimer = null;
    taskDeadlineTimer = null;

    const run = async () => {
      const slot = taskSlot;
      const activeSession = session;
      if (!slot || !activeSession || slot.revision === slot.committed) return;
      while (slot.revision !== slot.committed && session === activeSession && taskSlot === slot) {
        await commitTaskSlot(slot, slot.revision);
      }
    };
    const next = saveChain.catch(() => {}).then(run);
    saveChain = next.catch(() => {});
    try {
      await next;
    } catch (error) {
      if (taskDialog.open) {
        setTaskStatus('Помилка збереження', 'error');
        $('#task-panel-error').textContent = error.message || 'Не вдалося зберегти задачу.';
      }
      throw error;
    }
  }

  function resetTaskDialog() {
    clearTimeout(taskDebounceTimer);
    clearTimeout(taskDeadlineTimer);
    taskDebounceTimer = null;
    taskDeadlineTimer = null;
    taskSlot = null;
    taskSteps.reset([]);
    $('#task-title').value = '';
    $('#task-panel-error').textContent = '';
    if (taskDialog.open) taskDialog.close();
  }

  async function closeTaskDialog() {
    if (!taskDialog.open || closingTask) return;
    if (taskSlot?.repeatEnabled && !taskSlot.repeatMonthly && taskSlot.weekdays.size === 0 && $('#task-title').value.trim()) {
      $('#task-panel-error').textContent = 'Обери хоча б один день повторення або натисни ✕ праворуч, щоб зберегти без повтору.';
      return;
    }
    closingTask = true;
    try {
      if (taskSlot && taskSlot.revision !== taskSlot.committed) {
        await Promise.race([
          flushTaskSave(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Час очікування сховища вичерпано.')), 2500)),
        ]);
      }
      resetTaskDialog();
    } catch {} finally {
      closingTask = false;
    }
  }

  function onAfterTaskSave(meta) {
    if (!session) return;
    if (meta?.date) {
      if (meta.date > timelineEnd()) revealDate = meta.date;
      if (meta.fresh && currentView === 'tasks') {
        currentFilter = meta.date <= localToday() ? 'today' : 'upcoming';
      }
    }
    renderTasks();
    checkTaskAlerts();
  }

  $('#task-done-button').addEventListener('click', () => closeTaskDialog());
  taskDialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeTaskDialog();
  });
  let taskBackdropStart = false;
  taskDialog.addEventListener('pointerdown', (event) => { taskBackdropStart = event.target === taskDialog; });
  taskDialog.addEventListener('pointercancel', () => { taskBackdropStart = false; });
  taskDialog.addEventListener('click', (event) => {
    if (taskBackdropStart && event.target === taskDialog) closeTaskDialog();
    taskBackdropStart = false;
  });
  taskDialog.addEventListener('keydown', (event) => {
    const mod = (event.metaKey || event.ctrlKey) && !event.altKey;
    if (!event.isComposing && !closingTask && mod && (event.code === 'KeyS' || event.key === 'Enter')) {
      event.preventDefault();
      closeTaskDialog();
    }
  });

  $('#task-title').addEventListener('input', () => scheduleTaskSave());
  $('#task-date').addEventListener('input', () => {
    updateTaskRelativeDate();
    if (taskSlot?.repeatEnabled && taskSlot.repeatMonthly) renderTaskRepeatUI();
    scheduleTaskSave();
  });
  $('#task-time').addEventListener('input', () => {
    renderTaskTimeUI();
    scheduleTaskSave();
  });
  [$('#task-date'), $('#task-time')].forEach((input) => {
    input.addEventListener('click', () => {
      try { input.showPicker?.(); } catch {}
    });
  });

  $('#next-day-button').addEventListener('click', () => {
    try {
      $('#task-date').value = addDays($('#task-date').value || localToday());
      updateTaskRelativeDate();
      if (taskSlot?.repeatEnabled && taskSlot.repeatMonthly) renderTaskRepeatUI();
      $('#task-panel-error').textContent = '';
      scheduleTaskSave();
    } catch (error) {
      $('#task-panel-error').textContent = error.message;
    }
  });

  $('#add-time-btn').addEventListener('click', () => {
    if (!taskSlot) return;
    taskSlot.timeEnabled = true;
    if (!$('#task-time').value) $('#task-time').value = localTime();
    renderTaskTimeUI();
    $('#task-time').focus();
    scheduleTaskSave();
  });

  $('#clear-time-btn').addEventListener('click', () => {
    if (!taskSlot) return;
    taskSlot.timeEnabled = false;
    $('#task-time').value = '';
    renderTaskTimeUI();
    scheduleTaskSave();
  });

  $('#next-time-button').addEventListener('click', () => {
    if (!taskSlot) return;
    try {
      taskSlot.timeEnabled = true;
      const next = nextHalfHour($('#task-date').value || localToday(), $('#task-time').value || localTime());
      $('#task-date').value = next.date;
      $('#task-time').value = next.time;
      updateTaskRelativeDate();
      renderTaskTimeUI();
      $('#task-panel-error').textContent = '';
      scheduleTaskSave();
    } catch (error) {
      $('#task-panel-error').textContent = error.message;
    }
  });

  $('#add-repeat-btn').addEventListener('click', () => {
    if (!taskSlot) return;
    taskSlot.repeatEnabled = true;
    taskSlot.repeatMonthly = false;
    if (taskSlot.weekdays.size === 0) {
      taskSlot.weekdays = new Set([isoWeekday($('#task-date').value || localToday())]);
    }
    renderTaskRepeatUI();
    scheduleTaskSave();
  });

  $('#clear-repeat-btn').addEventListener('click', () => {
    if (!taskSlot) return;
    taskSlot.repeatEnabled = false;
    taskSlot.repeatMonthly = false;
    taskSlot.weekdays.clear();
    $('#task-panel-error').textContent = '';
    renderTaskRepeatUI();
    scheduleTaskSave();
  });

  $$('#repeat-picker-box [data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!taskSlot) return;
      const preset = btn.dataset.preset;
      if (preset === 'monthly') {
        taskSlot.repeatMonthly = true;
        taskSlot.weekdays = new Set();
      } else {
        taskSlot.repeatMonthly = false;
        taskSlot.weekdays = new Set([...preset].map(Number));
      }
      $('#task-panel-error').textContent = '';
      renderTaskRepeatUI();
      scheduleTaskSave();
    });
  });

  $$('#task-weekdays [data-weekday]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!taskSlot) return;
      const day = Number(btn.dataset.weekday);
      taskSlot.repeatMonthly = false;
      if (taskSlot.weekdays.has(day)) taskSlot.weekdays.delete(day);
      else taskSlot.weekdays.add(day);
      $('#task-panel-error').textContent = '';
      renderTaskRepeatUI();
      scheduleTaskSave();
    });
  });

  $('#delete-task-button').addEventListener('click', () => {
    if (!taskSlot || !session) return;
    const slot = taskSlot;
    if (slot.routineSaved) {
      const occTask = session.tasks.find((t) => t.id === slot.taskId && t.routineId === slot.routineId);
      askConfirm({
        title: 'Видалити повторювану задачу?',
        text: occTask && !slot.fresh
          ? 'Можеш прибрати задачу лише на цей день або повністю видалити весь повтор (виконана історія збережеться).'
          : 'Майбутні повторення зникнуть, а вже виконані задачі залишаться в історії.',
        submitLabel: 'Видалити весь повтор',
        secondaryLabel: occTask && !slot.fresh ? 'Лише на цей день' : null,
        secondaryAction: occTask && !slot.fresh ? async () => {
          await flushAllDialogs().catch(() => {});
          const routines = session.routines.map((r) => (
            r.id === slot.routineId
              ? { ...r, excludedDates: [...new Set([...r.excludedDates, occTask.occurrenceDate])].sort(), updatedAt: new Date().toISOString() }
              : r
          ));
          await saveTaskChanges(session.tasks.filter((t) => t.id !== occTask.id), routines);
          resetTaskDialog();
          renderView();
          toast('Прибрано лише на цей день');
        } : null,
        action: async () => {
          await flushAllDialogs().catch(() => {});
          const today = localToday();
          const oldRule = session.routines.find((r) => r.id === slot.routineId) || null;
          const nextRoutines = session.routines.filter((r) => r.id !== slot.routineId);
          let nextTasks = oldRule ? reconcileRoutine(session.tasks, oldRule, null, today) : session.tasks;
          nextTasks = nextTasks.filter((t) => (
            t.routineId !== slot.routineId || (t.done && t.id !== slot.taskId) || (t.occurrenceDate < today && t.done)
          ));
          await saveTaskChanges(nextTasks, nextRoutines);
          generatedThrough = null;
          resetTaskDialog();
          renderView();
          toast('Повтор видалено');
        },
      });
      return;
    }

    askConfirm({
      title: 'Видалити задачу?',
      text: 'Цю дію неможливо скасувати.',
      action: async () => {
        await flushAllDialogs().catch(() => {});
        const task = session.tasks.find((item) => item.id === slot.taskId);
        const routines = task?.routineId
          ? session.routines.map((rule) => (
            rule.id === task.routineId
              ? { ...rule, excludedDates: [...new Set([...rule.excludedDates, task.occurrenceDate])].sort(), updatedAt: new Date().toISOString() }
              : rule
          ))
          : null;
        await saveTaskChanges(session.tasks.filter((item) => item.id !== slot.taskId), routines);
        resetTaskDialog();
        renderView();
        toast('Задачу видалено');
      },
    });
  });

  const noteDialog = $('#note-dialog');
  const noteScrollBody = $('#note-scroll-body');
  const noteStatusEl = $('#note-save-status');

  function setNoteStatus(text, variant = '') {
    noteStatusEl.textContent = text;
    noteStatusEl.className = `creator-save-status${variant ? ` ${variant}` : ''}`;
  }

  function populateFolderSelect(selectedId = null) {
    const select = $('#note-folder-select');
    const folders = session?.folders || [];
    const current = selectedId !== undefined ? selectedId : select.value;
    select.replaceChildren();
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = 'Без папки (в «Усіх»)';
    select.append(noneOpt);
    for (const folder of folders) {
      const opt = document.createElement('option');
      opt.value = folder.id;
      opt.textContent = folder.name;
      select.append(opt);
    }
    select.value = current && folders.some((f) => f.id === current) ? current : '';
  }

  function syncNoteDeleteButton() {
    $('#delete-note-button').hidden = !noteSlot?.saved;
  }

  function noteSnapshot() {
    const body = $('#note-body');
    return { value: body.value, start: body.selectionStart, end: body.selectionEnd };
  }

  function rememberNote(previous, typing = false) {
    if (!noteSlot || !previous) return;
    const now = performance.now();
    if (!typing || !noteSlot.typedAt || now - noteSlot.typedAt > 900 || previous.start !== noteSlot.after?.end) {
      noteSlot.past.push(previous);
      if (noteSlot.past.length > 40) noteSlot.past.shift();
    }
    noteSlot.typedAt = typing ? now : 0;
    noteSlot.future = [];
  }

  function updateNoteControls() {
    if (!noteSlot) return;
    const pinBtn = $('#note-pin-button');
    pinBtn.setAttribute('aria-pressed', String(noteSlot.pinned));
    pinBtn.title = noteSlot.pinned ? 'Відкріпити нотатку' : 'Закріпити нотатку';
    pinBtn.setAttribute('aria-label', pinBtn.title);

    const undoBtn = $('[data-note-tool="undo"]');
    const redoBtn = $('[data-note-tool="redo"]');
    if (undoBtn) undoBtn.disabled = !noteSlot.past.length;
    if (redoBtn) redoBtn.disabled = !noteSlot.future.length;

    const bodyText = $('#note-body').value;
    const titleText = $('#note-title').value;
    $('#note-to-task-btn').disabled = !bodyText.trim() && !titleText.trim();

    const total = bodyText.match(/^[ \t]*[☐☑]/gm)?.length || 0;
    const progress = $('#note-check-progress');
    progress.hidden = !total;
    if (total) {
      const done = bodyText.match(/^[ \t]*☑/gm)?.length || 0;
      progress.textContent = `Етапи ${done}/${total}`;
    }
  }

  function applyNoteChange(change, record = true) {
    const body = $('#note-body');
    if (change.value.length > body.maxLength) {
      $('#note-panel-error').textContent = 'Досягнуто ліміту у 100 000 символів.';
      return;
    }
    if (record) rememberNote(noteSnapshot());
    const scroll = body.scrollTop;
    body.value = change.value;
    body.focus();
    body.setSelectionRange(change.start, change.end);
    body.scrollTop = change.end === change.value.length ? body.scrollHeight : scroll;
    if (noteSlot) noteSlot.after = noteSnapshot();
    updateNoteControls();
    scheduleNoteSave();
  }

  function noteHistory(undo) {
    if (!noteSlot) return;
    const change = (undo ? noteSlot.past : noteSlot.future).pop();
    if (!change) return;
    (undo ? noteSlot.future : noteSlot.past).push(noteSnapshot());
    noteSlot.typedAt = 0;
    applyNoteChange(change, false);
  }

  function continueNoteList() {
    const change = noteContinue(noteSnapshot());
    if (change) applyNoteChange(change);
    return Boolean(change);
  }

  function setNoteReading(reading) {
    noteReading = reading;
    const body = $('#note-body');
    const title = $('#note-title');
    const review = $('#note-review');
    const toolbar = $('#note-toolbar');
    const toggle = $('#note-read-toggle');
    body.hidden = reading;
    title.readOnly = reading;
    review.hidden = !reading;
    toolbar.classList.toggle('is-reading', reading);
    toggle.replaceChildren(icon(reading ? 'edit' : 'read'));
    const labelSpan = document.createElement('span');
    labelSpan.textContent = reading ? 'Писати' : 'Читати';
    toggle.append(labelSpan);
    toggle.title = reading ? 'Повернутися до редагування' : 'Читати й відмічати пункти';
    toggle.setAttribute('aria-label', toggle.title);

    review.replaceChildren();
    if (!reading) return;
    const plain = [];
    const flushPlain = () => {
      if (!plain.length) return;
      const p = document.createElement('p');
      p.textContent = plain.splice(0).join('\n');
      review.append(p);
    };
    let offset = 0;
    for (const line of body.value.split('\n')) {
      const parsed = noteLine(line);
      if (parsed.kind === 'check') {
        flushPlain();
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'note-step-btn';
        btn.dataset.checkOffset = String(offset + parsed.indent.length);
        btn.setAttribute('role', 'checkbox');
        btn.setAttribute('aria-checked', String(parsed.mark === '☑'));
        const box = document.createElement('span');
        box.className = 'note-step-box';
        box.append(icon('check'));
        const text = document.createElement('span');
        text.className = 'note-step-text';
        text.textContent = parsed.text || 'Етап';
        btn.append(box, text);
        review.append(btn);
      } else {
        plain.push(line);
      }
      offset += line.length + 1;
    }
    flushPlain();
  }

  function toggleNoteCheck(pos, button = null) {
    const body = $('#note-body');
    const done = body.value[pos] === '☑';
    rememberNote(noteSnapshot());
    body.setRangeText(done ? '☐' : '☑', pos, pos + 1, 'preserve');
    button?.setAttribute('aria-checked', String(!done));
    if (noteSlot) noteSlot.after = noteSnapshot();
    updateNoteControls();
    scheduleNoteSave();
  }

  function handleNoteTool(tool) {
    if (tool === 'read') {
      setNoteReading(!noteReading);
      if (!noteReading) $('#note-body').focus();
      return;
    }
    if (noteReading) return;
    if (tool === 'undo' || tool === 'redo') {
      noteHistory(tool === 'undo');
      return;
    }
    const snap = noteSnapshot();
    if (tool === 'time') {
      const stamp = `${timeFormatter.format(new Date())} — `;
      const pos = snap.start + stamp.length;
      applyNoteChange({ value: snap.value.slice(0, snap.start) + stamp + snap.value.slice(snap.end), start: pos, end: pos });
    } else if (tool === 'meeting') {
      const now = new Date();
      if (!$('#note-title').value.trim()) {
        $('#note-title').value = `Нарада · ${meetingDateFormatter.format(now)} · ${timeFormatter.format(now)}`;
      }
      const template = `${snap.value.trim() ? '\n\n' : ''}Питання\n1. \n\nРішення\n• \n\nЕтапи\n☐ `;
      const insertAt = snap.value.length;
      const nextVal = snap.value + template;
      const cursor = insertAt + template.indexOf('1. ') + 3;
      applyNoteChange({ value: nextVal, start: cursor, end: cursor });
    } else if (['number', 'bullet', 'check'].includes(tool)) {
      applyNoteChange(noteFormat(snap, tool));
    }
  }

  function openCreateNote() {
    if (!session || taskDialog.open || noteDialog.open) return;
    closingNote = false;
    const nowIso = new Date().toISOString();
    const folderId = activeFolderId === 'all' ? null : activeFolderId;
    noteSlot = {
      id: crypto.randomUUID(),
      fresh: true,
      saved: false,
      pinned: false,
      createdAt: nowIso,
      revision: 0,
      committed: 0,
      past: [],
      future: [],
      typedAt: 0,
      after: { value: '', start: 0, end: 0 },
    };
    $('#note-dialog-heading').textContent = 'Нотатка';
    $('#note-title').value = '';
    $('#note-body').value = '';
    $('#note-panel-error').textContent = '';
    populateFolderSelect(folderId);
    setNoteReading(false);
    updateNoteControls();
    syncNoteDeleteButton();
    setNoteStatus('Автозбереження');
    noteDialog.showModal();
    noteScrollBody.scrollTop = 0;
    $('#note-body').focus();
  }

  function openEditNote(note) {
    if (!session || !note || taskDialog.open || noteDialog.open) return;
    closingNote = false;
    noteSlot = {
      id: note.id,
      fresh: false,
      saved: true,
      pinned: note.pinned,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
      revision: 0,
      committed: 0,
      past: [],
      future: [],
      typedAt: 0,
      after: { value: note.body, start: note.body.length, end: note.body.length },
    };
    $('#note-dialog-heading').textContent = 'Нотатка';
    $('#note-title').value = note.title;
    $('#note-body').value = note.body;
    $('#note-panel-error').textContent = '';
    populateFolderSelect(note.folderId);
    updateNoteControls();
    syncNoteDeleteButton();
    const hasChecks = /^[ \t]*[☐☑]/m.test(note.body);
    setNoteReading(hasChecks);
    setNoteStatus(`Збережено · ${timeFormatter.format(new Date(note.updatedAt))}`, 'saved');
    noteDialog.showModal();
    noteScrollBody.scrollTop = 0;
    if (hasChecks) $('#note-read-toggle').focus();
    else {
      $('#note-body').focus();
      $('#note-body').setSelectionRange(note.body.length, note.body.length);
    }
  }

  function scheduleNoteSave(immediate = false) {
    if (!noteSlot || !session) return;
    noteSlot.revision += 1;
    $('#note-panel-error').textContent = '';
    setNoteStatus('Збереження…');
    clearTimeout(noteDebounceTimer);
    if (immediate) {
      flushNoteSave().catch(() => {});
      return;
    }
    noteDebounceTimer = setTimeout(() => {
      flushNoteSave().catch(() => {});
    }, 280);
    if (!noteDeadlineTimer) {
      noteDeadlineTimer = setTimeout(() => {
        noteDeadlineTimer = null;
        flushNoteSave().catch(() => {});
      }, 1400);
    }
  }

  async function commitNoteSlot(slot, rev) {
    const active = session;
    if (!active) return;
    const title = $('#note-title').value;
    const body = $('#note-body').value;
    const folderId = $('#note-folder-select').value || null;
    const others = active.notes.filter((item) => item.id !== slot.id);

    if (!title.trim() && !body.trim() && slot.fresh) {
      if (slot.saved) {
        await saveWorkspace(active, { notes: others });
        if (active === session) notifyChange(active.id);
        slot.saved = false;
        syncNoteDeleteButton();
        renderNotes();
      }
      slot.committed = rev;
      setNoteStatus('Автозбереження');
      return;
    }

    const now = new Date().toISOString();
    const note = {
      id: slot.id,
      title,
      body,
      folderId,
      pinned: slot.pinned,
      createdAt: slot.createdAt,
      updatedAt: now,
    };
    await saveWorkspace(active, { notes: [note, ...others] });
    if (active === session) notifyChange(active.id);
    slot.saved = true;
    slot.updatedAt = now;
    slot.committed = rev;
    syncNoteDeleteButton();
    setNoteStatus(`Збережено · ${timeFormatter.format(new Date(now))}`, 'saved');
    renderNotes();
  }

  async function flushNoteSave() {
    clearTimeout(noteDebounceTimer);
    clearTimeout(noteDeadlineTimer);
    noteDebounceTimer = null;
    noteDeadlineTimer = null;

    const run = async () => {
      const slot = noteSlot;
      const activeSession = session;
      if (!slot || !activeSession || slot.revision === slot.committed) return;
      while (slot.revision !== slot.committed && session === activeSession && noteSlot === slot) {
        await commitNoteSlot(slot, slot.revision);
      }
    };
    const next = saveChain.catch(() => {}).then(run);
    saveChain = next.catch(() => {});
    try {
      await next;
    } catch (error) {
      if (noteDialog.open) {
        setNoteStatus('Помилка збереження', 'error');
        $('#note-panel-error').textContent = error.message || 'Не вдалося зберегти нотатку.';
      }
      throw error;
    }
  }

  function resetNoteDialog() {
    clearTimeout(noteDebounceTimer);
    clearTimeout(noteDeadlineTimer);
    noteDebounceTimer = null;
    noteDeadlineTimer = null;
    noteSlot = null;
    $('#note-title').value = '';
    $('#note-body').value = '';
    $('#note-review').replaceChildren();
    $('#note-panel-error').textContent = '';
    if (noteDialog.open) noteDialog.close();
  }

  async function closeNoteDialog() {
    if (!noteDialog.open || closingNote) return;
    closingNote = true;
    try {
      if (noteSlot && noteSlot.revision !== noteSlot.committed) {
        await Promise.race([
          flushNoteSave(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Час очікування сховища вичерпано.')), 2500)),
        ]);
      }
      resetNoteDialog();
    } catch {} finally {
      closingNote = false;
    }
  }

  async function flushAllDialogs() {
    clearTimeout(taskDebounceTimer);
    clearTimeout(taskDeadlineTimer);
    clearTimeout(noteDebounceTimer);
    clearTimeout(noteDeadlineTimer);
    taskDebounceTimer = null;
    taskDeadlineTimer = null;
    noteDebounceTimer = null;
    noteDeadlineTimer = null;
    if (taskSlot && taskSlot.revision !== taskSlot.committed) await flushTaskSave();
    if (noteSlot && noteSlot.revision !== noteSlot.committed) await flushNoteSave();
  }

  function resetAllDialogs() {
    resetTaskDialog();
    resetNoteDialog();
  }

  $('#note-done-button').addEventListener('click', () => closeNoteDialog());
  noteDialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeNoteDialog();
  });
  let noteBackdropStart = false;
  noteDialog.addEventListener('pointerdown', (event) => { noteBackdropStart = event.target === noteDialog; });
  noteDialog.addEventListener('pointercancel', () => { noteBackdropStart = false; });
  noteDialog.addEventListener('click', (event) => {
    if (noteBackdropStart && event.target === noteDialog) closeNoteDialog();
    noteBackdropStart = false;
  });
  noteDialog.addEventListener('keydown', (event) => {
    const mod = (event.metaKey || event.ctrlKey) && !event.altKey;
    if (!event.isComposing && !closingNote && mod && (event.code === 'KeyS' || event.key === 'Enter')) {
      event.preventDefault();
      closeNoteDialog();
    }
  });

  const noteTitleInput = $('#note-title');
  const noteBodyInput = $('#note-body');
  noteTitleInput.addEventListener('input', () => {
    updateNoteControls();
    scheduleNoteSave();
  });
  noteTitleInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !noteReading) {
      event.preventDefault();
      noteBodyInput.focus();
    }
  });
  $('#note-folder-select').addEventListener('change', () => scheduleNoteSave());
  $('#note-add-folder-btn').addEventListener('click', () => {
    openFolderDialog(null, (newFolderId) => {
      populateFolderSelect(newFolderId);
      scheduleNoteSave();
    });
  });
  $('#note-pin-button').addEventListener('click', () => {
    if (!noteSlot) return;
    noteSlot.pinned = !noteSlot.pinned;
    updateNoteControls();
    scheduleNoteSave();
  });

  noteBodyInput.addEventListener('beforeinput', (event) => {
    if (event.isComposing) return;
    if (['insertLineBreak', 'insertParagraph'].includes(event.inputType) && event.cancelable && continueNoteList()) {
      event.preventDefault();
    } else if (['historyUndo', 'historyRedo'].includes(event.inputType) && event.cancelable) {
      event.preventDefault();
      noteHistory(event.inputType === 'historyUndo');
    } else {
      noteBeforeSnap = noteSnapshot();
    }
  });
  noteBodyInput.addEventListener('input', (event) => {
    if (!noteSlot) return;
    const ordinary = ['insertText', 'deleteContentBackward', 'deleteContentForward'].includes(event.inputType);
    rememberNote(noteBeforeSnap || noteSlot.after, ordinary);
    noteBeforeSnap = null;
    noteSlot.after = noteSnapshot();
    updateNoteControls();
    scheduleNoteSave();
  });
  noteBodyInput.addEventListener('keydown', (event) => {
    if (event.isComposing || closingNote) return;
    const mod = (event.metaKey || event.ctrlKey) && !event.altKey;
    if (mod && ['KeyZ', 'KeyY'].includes(event.code)) {
      event.preventDefault();
      noteHistory(event.code === 'KeyZ' && !event.shiftKey);
    } else if (event.key === 'Enter' && event.shiftKey) {
      event.preventDefault();
      const { value, start, end } = noteSnapshot();
      applyNoteChange({ value: `${value.slice(0, start)}\n${value.slice(end)}`, start: start + 1, end: start + 1 });
    } else if (event.key === 'Enter' && continueNoteList()) {
      event.preventDefault();
    }
  });
  noteBodyInput.addEventListener('click', (event) => {
    const { value, selectionStart: pos, selectionEnd: end } = noteBodyInput;
    if (!event.detail || event.detail > 1 || pos !== end || !noteSlot) return;
    const start = value.slice(0, pos).lastIndexOf('\n') + 1;
    const prefix = value.slice(start, pos + 2).match(/^([ \t]*)[☐☑](?:[ \t\n]|$)/u);
    if (!prefix) return;
    const marker = start + prefix[1].length;
    if (pos === marker || pos === marker + 1) toggleNoteCheck(marker);
  });

  $('#note-toolbar').addEventListener('mousedown', (event) => event.preventDefault());
  $('#note-toolbar').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-note-tool]');
    if (btn && noteSlot) handleNoteTool(btn.dataset.noteTool);
  });
  $('#note-review').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-check-offset]');
    if (btn) toggleNoteCheck(Number(btn.dataset.checkOffset), btn);
  });

  $('#note-to-task-btn').addEventListener('click', async () => {
    try {
      $('#note-panel-error').textContent = '';
      if (noteSlot && noteSlot.revision !== noteSlot.committed) await flushNoteSave();
      const selection = noteReading ? '' : noteBodyInput.value.slice(noteBodyInput.selectionStart, noteBodyInput.selectionEnd);
      const draft = extractTaskFromNote(noteTitleInput.value, selection.trim() || noteBodyInput.value);
      resetNoteDialog();
      openCreateTask(draft);
      toast('Створено задачу з нотатки');
    } catch (error) {
      $('#note-panel-error').textContent = error.message;
    }
  });

  $('#delete-note-button').addEventListener('click', () => {
    if (!noteSlot?.saved || !session) return;
    const id = noteSlot.id;
    askConfirm({
      title: 'Видалити нотатку?',
      text: 'Відновити текст після видалення неможливо.',
      action: async () => {
        await flushAllDialogs().catch(() => {});
        const remaining = session.notes.filter((note) => note.id !== id);
        await saveWorkspace(session, { notes: remaining });
        notifyChange(session.id);
        resetNoteDialog();
        renderView();
        toast('Нотатку видалено');
      },
    });
  });

  async function work(form, operation) {
    if (busy) return;
    busy = true;
    const startedAtEpoch = sessionEpoch;
    const originalFocus = document.activeElement;
    const focusTaskId = originalFocus?.closest('[data-task-id]')?.dataset.taskId || null;
    const focusTaskAction = ['toggle', 'view', 'edit'].includes(originalFocus?.dataset.action) ? originalFocus.dataset.action : 'edit';
    const focusStepId = originalFocus?.closest('#detail-steps [data-step-id]')?.dataset.stepId;
    const errorEl = form?.querySelector('.form-error');
    if (errorEl) errorEl.textContent = '';

    const scopeRoot = form || document.querySelector('dialog[open]:not(#task-dialog):not(#note-dialog)');
    const controls = scopeRoot ? [...scopeRoot.querySelectorAll('button, input, textarea, select')] : [];
    const disabled = controls.map((el) => el.disabled);
    controls.forEach((el) => { el.disabled = true; });
    form?.setAttribute('aria-busy', 'true');

    try {
      await operation();
    } catch (error) {
      if (startedAtEpoch !== sessionEpoch) return;
      const message = error.message || 'Не вдалося виконати дію. Спробуй ще раз.';
      if (error.code === 'CONFLICT' || error.code === 'PROFILE_NOT_FOUND' || error.code === 'INVALID_SESSION') {
        await lockSpace();
        toast('Дані змінено в іншому вікні. Введи PIN повторно.', true);
      } else if (errorEl && form.closest('dialog')?.open) {
        errorEl.textContent = message;
      } else {
        toast(message, true);
      }
    } finally {
      busy = false;
      controls.forEach((el, i) => { el.disabled = disabled[i]; });
      form?.removeAttribute('aria-busy');
      if (session && focusStepId && $('#task-detail-dialog').open) {
        $$('#detail-steps [data-step-id]').find((item) => item.dataset.stepId === focusStepId)?.focus({ preventScroll: true });
      } else if (session && currentView === 'tasks' && !document.querySelector('dialog[open]') && focusTaskId) {
        const row = $$('#task-list [data-task-id]').find((item) => item.dataset.taskId === focusTaskId);
        const target = row?.querySelector(`[data-action="${focusTaskAction}"]`) || $('#task-list [data-action="toggle"]') || $('#nav-add');
        target?.focus({ preventScroll: true });
      } else if (originalFocus?.isConnected && originalFocus.getClientRects().length) {
        originalFocus.focus({ preventScroll: true });
      }
      if (pendingLock || (document.hidden && hiddenAt && Date.now() - hiddenAt >= HIDDEN_LOCK_MS)) {
        pendingLock = false;
        await lockSpace();
      }
      checkTaskAlerts();
    }
  }

  async function refreshSpaceState() {
    spaceInfo = await getSpaceInfo();
    if (spaceInfo) {
      unlockPad.setLength(spaceInfo.pinLength || 4);
      $('#lock-subtitle').textContent = spaceInfo.damaged
        ? 'Локальне сховище пошкоджено.'
        : spaceInfo.pinLength === 4
          ? '4 цифри для доступу до простору'
          : `Введи PIN (${spaceInfo.pinLength} цифр)`;
    }
    renderView();
  }

  function renderView() {
    const hasSpace = Boolean(spaceInfo);
    $('#welcome-view').hidden = Boolean(session) || hasSpace;
    $('#welcome-controls').hidden = Boolean(session) || hasSpace;
    $('#lock-view').hidden = Boolean(session) || !hasSpace;

    $('#app-nav').hidden = !session;
    $('#tasks-view').hidden = !session || currentView !== 'tasks';
    $('#notes-view').hidden = !session || currentView !== 'notes';
    $('#space-view').hidden = !session || currentView !== 'space';

    for (const view of ['tasks', 'notes', 'space']) {
      const button = $(`#nav-${view}`);
      button.classList.toggle('active', currentView === view);
      if (currentView === view) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }

    const addLabel = currentView === 'notes' ? 'Нова нотатка' : 'Нова задача';
    $('#nav-add').setAttribute('aria-label', addLabel);
    $('#nav-add').title = addLabel;

    renderUpdateBanner();
    if (!session) return;

    $('#storage-repair-note').textContent = repairWarning;
    $('#storage-repair-note').hidden = !repairWarning;

    renderTasks();
    renderNotes();
    $('#alerts-enabled').checked = alertPreferences.enabled;
  }

  function persistAlertPreferences() {
    try { alertStorage?.setItem(alertPreferenceKey, JSON.stringify(alertPreferences)); } catch {}
  }

  function renderAdvanceAlerts(candidates) {
    const current = new Map(candidates.map((alert) => [alert.schedule, alert]));
    alertNotices = alertNotices.flatMap((alert) => (current.has(alert.schedule) ? [current.get(alert.schedule)] : []));
    $('#advance-alerts').hidden = !session || !alertPreferences.enabled || alertNotices.length === 0;
    const list = $('#advance-alert-list');
    const focusedId = document.activeElement?.dataset.alertTaskId;
    list.replaceChildren();
    for (const alert of alertNotices.slice(0, 3)) {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.alertTaskId = alert.task.id;
      const title = document.createElement('span');
      title.textContent = alert.task.title;
      const time = document.createElement('small');
      time.textContent = `За ${alert.minutes} хв · ${alert.task.time}`;
      button.append(title, time);
      button.addEventListener('click', () => openTaskDetail(alert.task.id));
      item.append(button);
      list.append(item);
    }
    $('#advance-alert-more').hidden = alertNotices.length <= 3;
    $('#advance-alert-more').textContent = alertNotices.length > 3 ? `Ще ${alertNotices.length - 3} — у стрічці задач.` : '';
    if (focusedId) $$('#advance-alert-list button').find((b) => b.dataset.alertTaskId === focusedId)?.focus({ preventScroll: true });
  }

  function checkTaskAlerts() {
    if (alertCheckRunning || busy || !session || document.hidden || pendingLock || !alertPreferences.enabled) return;
    alertCheckRunning = true;
    try {
      const candidates = upcomingAlerts(session.tasks);
      const fresh = [];
      for (const alert of candidates) {
        const key = `${session.id}|${alert.schedule}|${alert.milestone}`;
        if (!seenAlertKeys.has(key)) {
          fresh.push(alert);
          for (const milestone of ALERT_MILESTONES) {
            if (milestone >= alert.milestone) seenAlertKeys.add(`${session.id}|${alert.schedule}|${milestone}`);
          }
        }
      }
      if (fresh.length) {
        const latest = new Map(alertNotices.map((alert) => [alert.schedule, alert]));
        fresh.forEach((alert) => latest.set(alert.schedule, alert));
        alertNotices = [...latest.values()].sort((a, b) => a.dueAt - b.dueAt);
        $('#advance-alert-announcement').textContent = `Наближається час. Нових нагадувань: ${fresh.length}.`;
      }
      renderAdvanceAlerts(candidates);
    } catch {} finally {
      alertCheckRunning = false;
    }
  }

  $('#dismiss-alerts').addEventListener('click', () => {
    if (busy) return;
    alertNotices = [];
    $('#advance-alerts').hidden = true;
    $('#advance-alert-list').replaceChildren();
    $('#advance-alert-announcement').textContent = '';
  });

  $('#alerts-enabled').addEventListener('change', () => {
    alertPreferences.enabled = $('#alerts-enabled').checked;
    persistAlertPreferences();
    if (!alertPreferences.enabled) {
      alertNotices = [];
      $('#advance-alerts').hidden = true;
      $('#advance-alert-list').replaceChildren();
      $('#advance-alert-announcement').textContent = '';
    }
    checkTaskAlerts();
  });

  function timelineEnd(days = timelineDays) {
    try { return addDays(localToday(), days - 1); } catch { return '9999-12-31'; }
  }

  function tasksForFilter(filter) {
    const today = localToday();
    return session.tasks.filter((task) => (
      filter === 'done'
        ? task.done
        : !task.done && (filter === 'today' ? task.date <= today : task.date >= today && (task.date <= timelineEnd() || task.date === revealDate))
    ));
  }

  function renderDueReminders() {
    if (!session) return;
    const today = localToday();
    const nowTime = localTime();
    const due = session.tasks.filter((task) => (
      task.kind === 'reminder' &&
      !task.done &&
      (task.date < today || (task.date === today && (task.time === null || task.time <= nowTime)))
    ));
    $('#reminder-due').hidden = due.length === 0 || currentFilter === 'done';
    $('#reminder-due').replaceChildren(icon('bell'), document.createTextNode(`Нагадування на зараз: ${due.length}`));
  }

  function renderTasks() {
    if (!session) return;
    const today = localToday();
    const rulesById = new Map(session.routines.map((r) => [r.id, r]));
    $('#tasks-view').dataset.feed = currentFilter;
    $('#tasks-view').setAttribute('aria-label', `Задачі: ${filters[currentFilter]}`);
    $('#feed-title').textContent = filters[currentFilter];
    const feedIndex = Object.keys(filters).indexOf(currentFilter);
    $$('#feed-dots span').forEach((dot, index) => dot.classList.toggle('active', index === feedIndex));
    $('#feed-prev').setAttribute('aria-label', `Попередня стрічка: ${Object.values(filters)[(feedIndex + 2) % 3]}`);
    $('#feed-next').setAttribute('aria-label', `Наступна стрічка: ${Object.values(filters)[(feedIndex + 1) % 3]}`);
    renderDueReminders();

    const tasks = tasksForFilter(currentFilter).sort((a, b) => (
      currentFilter === 'done'
        ? (b.completedAt || '').localeCompare(a.completedAt || '') || b.date.localeCompare(a.date)
        : a.date.localeCompare(b.date) || (a.time ?? '99:99').localeCompare(b.time ?? '99:99') || a.createdAt.localeCompare(b.createdAt)
    ));
    const list = $('#task-list');
    list.replaceChildren();
    $('#tasks-empty').hidden = tasks.length > 0 || currentFilter === 'upcoming';
    $('#timeline-more').hidden = currentFilter !== 'upcoming' || timelineEnd() === '9999-12-31';

    const empty = currentFilter === 'done'
      ? ['Кожна справа має значення', 'Відмічай виконане галочкою праворуч.\nЗавершені справи з’являться тут.']
      : ['Сьогодні вільно', 'Натисни великий «+» внизу, щоб додати задачу.'];
    $('#empty-title').textContent = empty[0];
    $('#empty-text').textContent = empty[1];

    const groups = new Map();
    if (currentFilter === 'upcoming') {
      for (let date = today; date <= timelineEnd(); date = addDays(date)) {
        groups.set(date, []);
        if (date === '9999-12-31') break;
      }
    }
    for (const task of tasks) {
      const date = currentFilter === 'done' ? (task.completedAt ? localToday(new Date(task.completedAt)) : 'unknown') : task.date;
      if (!groups.has(date)) groups.set(date, []);
      groups.get(date).push(task);
    }
    for (const [date, items] of groups) {
      const section = document.createElement('section');
      section.className = 'timeline-day';
      section.dataset.date = date;
      const label = document.createElement('h2');
      const overdue = currentFilter === 'today' && date < today;
      label.className = `task-group-label${overdue ? ' overdue' : ''}`;
      label.textContent = date === 'unknown'
        ? 'Без часу виконання'
        : `${date === today ? 'Сьогодні · ' : date === timelineEnd(2) ? 'Завтра · ' : ''}${date.split('-').reverse().join('.')}${overdue ? ' · Прострочено' : ''}`;
      section.append(label);
      for (const task of items) section.append(taskRow(task, rulesById));
      if (!items.length) {
        const emptyDay = document.createElement('p');
        emptyDay.className = 'empty-day';
        emptyDay.textContent = 'Нічого не заплановано';
        section.append(emptyDay);
      }
      list.append(section);
    }
  }

  function toggleTaskCompletion(taskId, fromDetail = false) {
    if (!session || busy) return;
    work(fromDetail ? $('#task-detail-content') : null, async () => {
      const current = session.tasks.find((item) => item.id === taskId);
      if (!current) return;
      if (!current.done && hasIncompleteSteps(current)) {
        openTaskDetail(current.id);
        return;
      }
      const now = new Date().toISOString();
      const changed = session.tasks.map((item) => (
        item.id === taskId ? { ...transitionCompletion(item, !item.done, now), updatedAt: now } : item
      ));
      await saveTaskChanges(changed);
      if (fromDetail) $('#task-detail-dialog').close();
      renderTasks();
      toast(current.done ? 'Задачу повернуто в активні' : 'Задачу виконано. Час збережено.');
    });
  }

  function taskRow(task, rulesById) {
    const today = localToday();
    const row = document.createElement('article');
    row.className = `task-row${task.done ? ' done' : ''}`;
    row.dataset.taskId = task.id;
    row.dataset.kind = task.kind;
    if (task.routineId) {
      row.dataset.routineId = task.routineId;
      row.dataset.occurrenceDate = task.occurrenceDate;
    }

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'task-action task-toggle';
    toggle.dataset.action = 'toggle';
    toggle.setAttribute('aria-pressed', String(task.done));
    const blocked = !task.done && hasIncompleteSteps(task);
    toggle.classList.toggle('completion-blocked', blocked);
    toggle.setAttribute('aria-label', blocked ? `Перейти до етапів: ${task.title}` : `${task.done ? 'Повернути в активні' : 'Виконати'}: ${task.title}`);
    toggle.title = blocked ? 'Спочатку виконай усі етапи' : task.done ? 'Повернути в активні' : 'Виконати задачу';
    toggle.append(icon(blocked ? 'list' : 'check'));
    toggle.addEventListener('click', () => {
      if (blocked) openTaskDetail(task.id);
      else toggleTaskCompletion(task.id);
    });

    const content = document.createElement('button');
    content.type = 'button';
    content.className = 'task-content';
    content.dataset.action = 'view';
    content.setAttribute('aria-label', `Відкрити задачу: ${task.title}`);
    const title = document.createElement('span');
    title.className = 'task-title';
    title.textContent = task.title;
    const meta = document.createElement('span');
    meta.className = `task-meta${task.date < today && !task.done ? ' overdue-text' : ''}`;
    meta.append(icon('calendar'), document.createTextNode(formatDate(task.date, { year: 'numeric' })));
    const time = document.createElement('span');
    time.className = 'task-time';
    time.append(icon('clock'), document.createTextNode(task.time || 'Протягом дня'));
    meta.append(time);
    content.append(title, meta);

    if (task.routineId || task.kind === 'reminder') {
      const badge = document.createElement('span');
      badge.className = 'task-repeat-badge';
      const rule = task.routineId ? rulesById.get(task.routineId) : null;
      const badgeText = task.routineId ? formatRuleSummary(rule) : 'Нагадування';
      badge.append(icon(task.routineId ? 'repeat' : 'bell'), document.createTextNode(badgeText));
      content.append(badge);
    }
    if (task.steps.length) {
      const progress = document.createElement('span');
      progress.className = 'task-step-summary';
      progress.textContent = `Етапи: ${task.steps.filter((step) => step.done).length} / ${task.steps.length}`;
      content.append(progress);
    }
    if (task.done) {
      const completed = document.createElement('span');
      completed.className = 'task-completed-at';
      renderCompletion(completed, task);
      content.append(completed);
    }
    content.addEventListener('click', () => openTaskDetail(task.id));

    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'task-action task-edit';
    edit.dataset.action = 'edit';
    edit.setAttribute('aria-label', `Редагувати: ${task.title}`);
    edit.title = 'Редагувати задачу';
    edit.append(icon('edit'));
    edit.addEventListener('click', () => openEditTask(task));

    const actions = document.createElement('div');
    actions.className = 'task-actions';
    actions.append(edit, toggle);
    row.append(content, actions);
    return row;
  }

  async function refreshOccurrences(through = timelineEnd(), allowRead = false) {
    const expectedSession = session;
    if (!expectedSession) return;
    try {
      if (!expectedSession.routines.some((rule) => rule.enabled)) {
        generatedThrough = through;
        return;
      }
      const tasks = materializeRoutines(expectedSession.tasks, expectedSession.routines, through);
      if (tasks.length !== expectedSession.tasks.length) {
        await saveWorkspace(expectedSession, { tasks, routines: expectedSession.routines });
        notifyChange(expectedSession.id);
      }
      if (session === expectedSession) generatedThrough = through;
    } catch (error) {
      if (!allowRead || ['CONFLICT', 'PROFILE_NOT_FOUND', 'INVALID_SESSION'].includes(error.code)) throw error;
      if (session === expectedSession) {
        generatedThrough = through;
        repairWarning = `Не вдалося додати повторення. ${error.message}`;
      }
    }
  }

  function refreshCalendar() {
    if (!session || busy || document.querySelector('dialog[open]')) return;
    work(null, async () => {
      if (lastToday !== localToday()) {
        lastToday = localToday();
        timelineDays = 7;
      }
      await refreshOccurrences(timelineEnd(), true);
      renderView();
    });
  }

  function renderNotes(limit = noteLimit) {
    if (!session) return;
    noteLimit = limit;
    const folders = session.folders;
    if (activeFolderId !== 'all' && !folders.some((f) => f.id === activeFolderId)) {
      activeFolderId = 'all';
    }
    const folderById = new Map(folders.map((f) => [f.id, f]));

    const tabs = $('#folder-tabs');
    tabs.replaceChildren();
    const makeChip = (id, name, count) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'folder-chip';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(activeFolderId === id));
      const label = document.createElement('span');
      label.textContent = name;
      const badge = document.createElement('span');
      badge.className = 'folder-chip-count';
      badge.textContent = String(count);
      btn.append(label, badge);
      btn.addEventListener('click', () => {
        activeFolderId = id;
        noteLimit = 60;
        renderNotes();
      });
      return btn;
    };

    tabs.append(makeChip('all', 'Усі', session.notes.length));
    for (const folder of folders) {
      const count = session.notes.filter((n) => n.folderId === folder.id).length;
      tabs.append(makeChip(folder.id, folder.name, count));
    }
    $('#edit-folder-button').hidden = activeFolderId === 'all';

    const filtered = session.notes
      .filter((note) => activeFolderId === 'all' || note.folderId === activeFolderId)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));

    const list = $('#note-list');
    list.replaceChildren();
    $('#notes-empty').hidden = filtered.length > 0;
    if (!filtered.length) {
      const folderName = activeFolderId === 'all' ? null : folderById.get(activeFolderId)?.name;
      $('#notes-empty-title').textContent = folderName ? `У папці «${folderName}» порожньо` : 'Польовий нотатник';
      $('#notes-empty-text').textContent = 'Натисни великий «+» внизу — записи зберігаються автоматично.';
      return;
    }

    let currentPinnedGroup = null;
    for (const note of filtered.slice(0, limit)) {
      if (currentPinnedGroup !== note.pinned) {
        currentPinnedGroup = note.pinned;
        const heading = document.createElement('h2');
        heading.className = 'note-group-heading';
        heading.textContent = note.pinned ? 'Закріплені' : 'Записи';
        list.append(heading);
      }
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'note-card';
      card.dataset.noteId = note.id;

      const lines = note.body.trim().slice(0, 350).split('\n');
      const titleText = note.title.trim() || lines.shift() || 'Без назви';
      const previewText = lines.join(' ').trim();
      const updatedDate = new Date(note.updatedAt);

      const meta = document.createElement('span');
      meta.className = 'note-card-meta';
      if (note.pinned) meta.append(icon('pin', 'icon note-pin-icon'));
      meta.append(document.createTextNode(`${noteDateFormatter.format(updatedDate)} · ${timeFormatter.format(updatedDate)}`));

      if (activeFolderId === 'all' && note.folderId && folderById.has(note.folderId)) {
        const folderBadge = document.createElement('span');
        folderBadge.className = 'note-folder-badge';
        folderBadge.textContent = folderById.get(note.folderId).name;
        meta.append(folderBadge);
      }

      const totalChecks = note.body.match(/^[ \t]*[☐☑]/gm)?.length || 0;
      if (totalChecks) {
        const doneChecks = note.body.match(/^[ \t]*☑/gm)?.length || 0;
        const checkBadge = document.createElement('span');
        checkBadge.className = 'note-check-badge';
        checkBadge.textContent = `✓ ${doneChecks}/${totalChecks}`;
        meta.append(checkBadge);
      }

      const titleEl = document.createElement('strong');
      titleEl.textContent = titleText;
      card.append(meta, titleEl);
      if (previewText) {
        const previewEl = document.createElement('span');
        previewEl.className = 'note-card-preview';
        previewEl.textContent = previewText;
        card.append(previewEl);
      }
      card.addEventListener('click', () => openEditNote(note));
      list.append(card);
    }

    if (filtered.length > limit) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'btn btn-quiet note-more-btn';
      more.textContent = 'Показати ще нотатки';
      more.addEventListener('click', () => renderNotes(limit + 60));
      list.append(more);
    }
  }

  function openFolderDialog(folder = null, onCreated = null) {
    if (!session || busy) return;
    editingFolderId = folder?.id || null;
    onFolderCreatedCallback = onCreated;
    $('#folder-form').reset();
    $('#folder-name-input').value = folder?.name || '';
    $('#folder-dialog-title').textContent = folder ? 'Редагувати папку' : 'Нова папка';
    $('#delete-folder-button').hidden = !folder;
    showDialog('#folder-dialog', '#folder-name-input');
  }

  $('#add-folder-button').addEventListener('click', () => openFolderDialog(null));
  $('#edit-folder-button').addEventListener('click', () => {
    const folder = session?.folders.find((f) => f.id === activeFolderId);
    if (folder) openFolderDialog(folder);
  });

  $('#folder-form').addEventListener('submit', (event) => {
    event.preventDefault();
    work(event.currentTarget, async () => {
      const name = normalizeFolderName($('#folder-name-input').value);
      const duplicate = session.folders.some(
        (f) => f.id !== editingFolderId && f.name.toLocaleLowerCase('uk') === name.toLocaleLowerCase('uk'),
      );
      if (duplicate) throw new Error('Папка з такою назвою вже існує.');

      const now = new Date().toISOString();
      let targetId = editingFolderId;
      let nextFolders;
      if (editingFolderId) {
        nextFolders = session.folders.map((f) => (f.id === editingFolderId ? { ...f, name, updatedAt: now } : f));
      } else {
        targetId = crypto.randomUUID();
        nextFolders = [...session.folders, { id: targetId, name, createdAt: now, updatedAt: now }];
      }
      await saveWorkspace(session, { folders: nextFolders });
      notifyChange(session.id);
      const cb = onFolderCreatedCallback;
      onFolderCreatedCallback = null;
      $('#folder-dialog').close();
      if (cb) cb(targetId);
      else activeFolderId = targetId;
      renderNotes();
      toast(editingFolderId ? 'Папку перейменовано' : 'Папку створено');
    });
  });

  $('#delete-folder-button').addEventListener('click', () => {
    if (busy || !editingFolderId) return;
    const folder = session?.folders.find((f) => f.id === editingFolderId);
    if (!folder) return;
    $('#folder-dialog').close();
    askConfirm({
      title: `Видалити папку «${folder.name}»?`,
      text: 'Самі нотатки не видаляться — вони залишаться доступними у вкладці «Усі».',
      action: async () => {
        const nextFolders = session.folders.filter((f) => f.id !== folder.id);
        const nextNotes = session.notes.map((n) => (n.folderId === folder.id ? { ...n, folderId: null } : n));
        await saveWorkspace(session, { folders: nextFolders, notes: nextNotes });
        notifyChange(session.id);
        if (activeFolderId === folder.id) activeFolderId = 'all';
        renderNotes();
        toast('Папку видалено, нотатки збережено');
      },
    });
  });

  function openTaskDetail(id) {
    if (busy || !session) return;
    detailTaskId = id;
    historyLimit = 100;
    $('#detail-history').open = false;
    $('#detail-feedback').textContent = '';
    renderTaskDetail();
    showDialog('#task-detail-dialog', '#detail-title');
    $('#task-detail-dialog').scrollTop = 0;
  }

  function clearTaskDetail() {
    detailTaskId = null;
    $('#detail-title').textContent = '';
    $('#detail-date').replaceChildren();
    $('#detail-state').textContent = '';
    $('#detail-completed-at').replaceChildren();
    $('#detail-completed-at').hidden = true;
    $('#detail-feedback').textContent = '';
    $('#detail-history-list').replaceChildren();
    $('#detail-history').hidden = true;
    $('#detail-history').open = false;
    $('#detail-history-count').textContent = '';
    historyLimit = 100;
    $('#detail-progress-label').textContent = '';
    $('#detail-finish').textContent = '';
    $('#detail-progress').value = 0;
    $('#detail-steps').replaceChildren();
    $('#task-detail-content .form-error').textContent = '';
  }

  function renderTaskDetail() {
    const task = session?.tasks.find((item) => item.id === detailTaskId);
    if (!task) return;
    const scrollTop = $('#task-detail-dialog').scrollTop;
    const rule = task.routineId ? session.routines.find((r) => r.id === task.routineId) : null;
    const repeatSuffix = task.routineId ? ` · ${formatRuleSummary(rule)}` : '';

    $('#detail-title').textContent = task.title;
    $('#detail-date').replaceChildren(
      icon('calendar'),
      document.createTextNode(`${formatDate(task.date, { year: 'numeric' })} · ${task.time || 'Протягом дня'}${repeatSuffix}`),
    );
    $('#detail-state').textContent = task.done ? 'Виконана' : 'Активна';
    $('#detail-completed-at').hidden = !task.done;
    if (task.done) renderCompletion($('#detail-completed-at'), task);
    else $('#detail-completed-at').replaceChildren();

    const complete = task.steps.filter((step) => step.done).length;
    $('#detail-progress-label').textContent = `${complete} з ${task.steps.length} виконано`;
    $('#detail-progress-label').hidden = task.steps.length === 0;
    $('#detail-progress').max = task.steps.length || 1;
    $('#detail-progress').value = complete;
    $('#detail-progress').hidden = task.steps.length === 0;
    $('#detail-empty').hidden = task.steps.length > 0;
    $('#detail-save-note').hidden = task.steps.length === 0;

    $('#detail-finish').hidden = !task.done && complete !== task.steps.length;
    $('#detail-finish').replaceChildren(
      icon(task.done ? 'repeat' : 'check'),
      document.createTextNode(task.done ? 'Повернути в активні' : 'Завершити задачу'),
    );

    $('#detail-steps').replaceChildren();
    task.steps.forEach((step, index) => {
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `detail-step${step.done ? ' done' : ''}`;
      button.dataset.stepId = step.id;
      button.dataset.stepAction = 'toggle';
      button.setAttribute('aria-pressed', String(step.done));
      button.setAttribute('aria-label', `${step.done ? 'Повернути в активні' : 'Виконати'} етап ${index + 1}: ${step.title}`);
      const check = document.createElement('span');
      check.className = 'detail-step-check';
      check.append(icon('check'));
      const text = document.createElement('span');
      text.className = 'detail-step-title';
      text.textContent = step.title;
      const number = document.createElement('span');
      number.className = 'detail-step-number';
      number.textContent = String(index + 1).padStart(2, '0');
      const copy = document.createElement('span');
      copy.className = 'detail-step-copy';
      copy.append(text);
      if (step.done) {
        const completed = document.createElement('span');
        completed.className = 'detail-step-completed-at';
        renderCompletion(completed, step);
        copy.append(completed);
      }
      button.append(check, copy, number);
      button.addEventListener('click', () => work($('#task-detail-content'), async () => {
        const now = new Date().toISOString();
        let reopened = false;
        const changed = session.tasks.map((item) => {
          if (item.id !== task.id) return item;
          let updated = {
            ...item,
            updatedAt: now,
            steps: item.steps.map((part) => (part.id === step.id ? transitionCompletion(part, !part.done, now) : part)),
          };
          if (updated.done && hasIncompleteSteps(updated)) {
            updated = transitionCompletion(updated, false, now);
            reopened = true;
          }
          return updated;
        });
        await saveTaskChanges(changed);
        renderTasks();
        renderTaskDetail();
        $('#detail-feedback').textContent = reopened ? 'Задачу повернуто в активні: є невиконаний етап.' : '';
      }));
      row.append(button);
      $('#detail-steps').append(row);
    });
    renderCompletionHistory(task);
    $('#task-detail-dialog').scrollTop = scrollTop;
  }

  function renderCompletionHistory(task) {
    const events = task.completionHistory.map((event) => ({
      ...event,
      title: event.done ? 'Задачу виконано' : 'Задачу повернуто в активні',
    }));
    task.steps.forEach((step) => step.completionHistory.forEach((event) => {
      events.push({ ...event, title: `Етап «${step.title}» ${event.done ? 'виконано' : 'повернуто в активні'}` });
    }));
    events.sort((a, b) => b.at.localeCompare(a.at));
    $('#detail-history').hidden = events.length === 0;
    $('#detail-history-count').textContent = String(events.length);
    $('#detail-history-list').replaceChildren();
    for (const event of events.slice(0, historyLimit)) {
      const row = document.createElement('li');
      const title = document.createElement('span');
      title.className = 'completion-event-title';
      title.textContent = event.title;
      row.append(title, completionTime(event.at));
      $('#detail-history-list').append(row);
    }
    $('#detail-history-more').hidden = events.length <= historyLimit;
  }

  $('#detail-history-more').addEventListener('click', () => {
    if (busy) return;
    const task = session?.tasks.find((item) => item.id === detailTaskId);
    if (task) {
      historyLimit += 100;
      renderCompletionHistory(task);
    }
  });
  $('#detail-finish').addEventListener('click', () => {
    if (detailTaskId) toggleTaskCompletion(detailTaskId, true);
  });
  $('#detail-edit').addEventListener('click', () => {
    const task = session?.tasks.find((item) => item.id === detailTaskId);
    if (!busy && task) {
      $('#task-detail-dialog').close();
      openEditTask(task);
    }
  });

  async function enterSpace(newSession, expectedEpoch = sessionEpoch) {
    if (expectedEpoch !== sessionEpoch || pendingLock) {
      revokeSession(newSession);
      return;
    }
    let pendingRepairWarning = '';
    if (newSession.tasks.some((task) => task.done && hasIncompleteSteps(task))) {
      const now = new Date().toISOString();
      try {
        await saveTasks(newSession, repairIncompleteTasks(newSession.tasks, now));
        notifyChange(newSession.id);
      } catch (error) {
        if (['CONFLICT', 'PROFILE_NOT_FOUND', 'INVALID_SESSION'].includes(error.code)) {
          revokeSession(newSession);
          throw error;
        }
        pendingRepairWarning = `Не вдалося повернути задачі з невиконаними етапами в активні. ${error.message}`;
      }
      if (expectedEpoch !== sessionEpoch || pendingLock) {
        revokeSession(newSession);
        return;
      }
    }
    revokeSession(session);
    session = newSession;
    seenAlertKeys.clear();
    repairWarning = pendingRepairWarning;
    currentView = 'tasks';
    currentFilter = 'today';
    activeFolderId = 'all';
    noteLimit = 60;
    timelineDays = 7;
    revealDate = null;
    generatedThrough = null;
    await refreshOccurrences(timelineEnd(), true);
    if (expectedEpoch !== sessionEpoch || pendingLock) return;
    resetIdleTimer();
    renderView();
    window.scrollTo(0, 0);
    requestPersistence().catch(() => {});
  }

  function clearSession() {
    sessionEpoch += 1;
    clearTimeout(idleTimer);
    resetAllDialogs();
    unlockPad.reset();
    seenAlertKeys.clear();
    alertNotices = [];
    $('#advance-alert-list').replaceChildren();
    $('#advance-alert-more').textContent = '';
    $('#advance-alert-announcement').textContent = '';
    $('#advance-alerts').hidden = true;
    revokeSession(session);
    session = null;
    repairWarning = '';
    $('#storage-repair-note').textContent = '';
    $('#storage-repair-note').hidden = true;
    generatedThrough = null;
    detailTaskId = null;
    editingFolderId = null;
    onFolderCreatedCallback = null;
    confirmAction = null;
    confirmSecondaryAction = null;
    confirmRequiresPin = false;
    $('#task-list').replaceChildren();
    $('#note-list').replaceChildren();
    $('#folder-tabs').replaceChildren();
    $$('dialog[open]').forEach((dialog) => dialog.close());
    $$('form').forEach((form) => form.reset());
    $('#confirm-text').textContent = '';
    clearTaskDetail();
    $('#toast').hidden = true;
    renderView();
  }

  async function lockSpace() {
    if (hasUnsavedChanges()) {
      try { await flushAllDialogs(); } catch {}
    }
    clearSession();
    await refreshSpaceState();
    window.scrollTo(0, 0);
    if (updateWaiting && registration?.waiting) {
      applyWaitingUpdate();
    }
  }

  function updateConnection() {
    $('#offline-detail').textContent = updateWaiting
      ? 'Нову версію завантажено у фоні. Натисни, щоб оновити без втрати даних.'
      : offlineReady
        ? 'Увесь додаток у кеші — працює без інтернету й тихо оновлюється онлайн.'
        : 'Дочекайся першого кешування для роботи без інтернету.';
    $('#update-row-title').textContent = updateWaiting ? 'Встановити готове оновлення' : 'Перевірити оновлення';
    renderUpdateBanner();
  }

  function renderUpdateBanner() {
    $('#update-banner').hidden = !updateWaiting || !session;
  }

  async function applyWaitingUpdate() {
    if (!registration?.waiting || reloadingForUpdate) return;
    if (hasUnsavedChanges()) {
      try { await flushAllDialogs(); } catch {}
    }
    registration.waiting.postMessage({ type: 'SKIP_WAITING' });
  }

  function handleWaitingWorker(worker) {
    if (!worker) return;
    updateWaiting = true;
    updateConnection();
    if (!session && !document.querySelector('dialog[open]')) {
      applyWaitingUpdate();
    }
  }

  async function checkForAppUpdate(manual = false) {
    if (!registration) {
      if (manual) toast('Оновлення доступні при відкритті через сервер або GitHub Pages.', true);
      return;
    }
    if (registration.waiting) {
      await applyWaitingUpdate();
      return;
    }
    if (!navigator.onLine) {
      if (manual) toast('Зараз немає інтернету — додаток працює з офлайн-кешу.');
      return;
    }
    try {
      lastUpdateCheck = Date.now();
      await registration.update();
      if (registration.waiting) {
        handleWaitingWorker(registration.waiting);
        if (manual) toast('Знайдено нову версію! Натисни «Оновити зараз».');
      } else if (manual && !registration.installing) {
        toast('У тебе найновіша версія додатка.');
      }
    } catch {
      if (manual) toast('Не вдалося перевірити оновлення. Спробуй пізніше.', true);
    }
  }

  async function setupOffline() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext || location.protocol === 'file:') {
      $('#offline-detail').textContent = 'Для встановлення PWA й офлайн-кешу відкрий додаток через локальний сервер або GitHub Pages.';
      return;
    }
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloadingForUpdate) return;
      reloadingForUpdate = true;
      window.location.reload();
    });
    try {
      registration = await navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' });
      const onReady = () => {
        offlineReady = true;
        updateConnection();
      };
      if (registration.active) onReady();
      navigator.serviceWorker.ready.then(onReady);

      if (registration.waiting && navigator.serviceWorker.controller) {
        handleWaitingWorker(registration.waiting);
      }
      registration.addEventListener('updatefound', () => {
        const installing = registration.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) {
            handleWaitingWorker(registration.waiting || installing);
          }
        });
      });

      if (navigator.onLine) {
        lastUpdateCheck = Date.now();
        registration.update().catch(() => {});
      }
    } catch {
      $('#offline-detail').textContent = 'Офлайн-копію ще не завантажено. Перевір з’єднання та онови сторінку.';
    }
  }

  $('#apply-update-button').addEventListener('click', () => applyWaitingUpdate());
  $('#check-update-button').addEventListener('click', () => checkForAppUpdate(true));

  function askConfirm({ title, text, action, submitLabel = 'Видалити', secondaryLabel = null, secondaryAction = null, pin = false }) {
    $('#confirm-title').textContent = title;
    $('#confirm-text').textContent = text;
    $('#confirm-error').textContent = '';
    confirmRequiresPin = pin;
    $('#delete-pin-section').hidden = !pin;
    $('#confirm-submit').hidden = pin;
    $('#confirm-submit').textContent = submitLabel;
    $('#confirm-secondary').hidden = pin || !secondaryLabel || !secondaryAction;
    $('#confirm-secondary').textContent = secondaryLabel || '';
    if (pin) {
      deletePinPad.setLength(session?.pinLength || 4);
      deletePinPad.reset();
    }
    confirmAction = action;
    confirmSecondaryAction = secondaryAction;
    showDialog('#confirm-dialog', pin ? null : '#confirm-submit');
  }

  $('#confirm-submit').addEventListener('click', () => {
    if (confirmRequiresPin || !confirmAction) return;
    work(null, async () => {
      await confirmAction();
      $('#confirm-dialog').close();
      confirmAction = null;
      confirmSecondaryAction = null;
    });
  });

  $('#confirm-secondary').addEventListener('click', () => {
    if (confirmRequiresPin || !confirmSecondaryAction) return;
    work(null, async () => {
      await confirmSecondaryAction();
      $('#confirm-dialog').close();
      confirmAction = null;
      confirmSecondaryAction = null;
    });
  });

  $('#create-space-button').addEventListener('click', () => {
    if (busy) return;
    resetSetupPinFlow();
    showDialog('#setup-pin-dialog');
  });

  $('#change-pin-button').addEventListener('click', () => {
    if (busy || !session) return;
    resetChangePinFlow();
    showDialog('#change-pin-dialog');
  });

  $('#delete-space-button').addEventListener('click', () => {
    if (busy || !session) return;
    askConfirm({
      title: 'Очистити простір назавжди?',
      text: `Введи PIN-код, щоб підтвердити повне видалення записів простору ${SPACE_NAME} з цього пристрою.`,
      pin: true,
      action: async (pin) => {
        const expectedSession = session;
        const verified = await unlockSpace(expectedSession.id, pin);
        try {
          if (session !== expectedSession) return;
          if (verified.revision !== expectedSession.revision) {
            const error = new Error('Дані змінено в іншому вікні.');
            error.code = 'CONFLICT';
            throw error;
          }
          await deleteSpace(verified);
        } finally {
          revokeSession(verified);
        }
        try { alertStorage?.removeItem(alertPreferenceKey); } catch {}
        const id = expectedSession.id;
        notifyChange(id);
        spaceInfo = null;
        clearSession();
        await refreshSpaceState();
        toast('Усі дані видалено з пристрою');
      },
    });
  });

  for (const view of ['tasks', 'notes', 'space']) {
    $(`#nav-${view}`).addEventListener('click', () => {
      if (busy || !session) return;
      currentView = view;
      renderView();
      window.scrollTo(0, 0);
    });
  }

  $('#nav-add').addEventListener('click', () => {
    if (busy || !session) return;
    if (currentView === 'notes') openCreateNote();
    else openCreateTask();
  });

  function changeFeed(direction) {
    if (busy || !session || document.querySelector('dialog[open]')) return;
    const keys = Object.keys(filters);
    currentFilter = keys[(keys.indexOf(currentFilter) + direction + keys.length) % keys.length];
    renderTasks();
    window.scrollTo(0, 0);
  }
  $('#feed-prev').addEventListener('click', () => changeFeed(-1));
  $('#feed-next').addEventListener('click', () => changeFeed(1));

  let swipe = null;
  let suppressTaskClickUntil = 0;
  $('#tasks-view').addEventListener('touchstart', (event) => {
    if (event.touches.length !== 1 || event.target.closest('.task-action, .feed-arrow, #load-more-days') || busy) {
      swipe = null;
      return;
    }
    const point = event.touches[0];
    swipe = { x: point.clientX, y: point.clientY, at: Date.now() };
  }, { passive: true });
  $('#tasks-view').addEventListener('touchend', (event) => {
    if (!swipe || event.changedTouches.length !== 1) return;
    const point = event.changedTouches[0];
    const dx = point.clientX - swipe.x;
    const dy = point.clientY - swipe.y;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && Date.now() - swipe.at < 1500) {
      suppressTaskClickUntil = Date.now() + 500;
      changeFeed(dx < 0 ? 1 : -1);
    }
    swipe = null;
  }, { passive: true });
  $('#tasks-view').addEventListener('touchcancel', () => { swipe = null; }, { passive: true });
  $('#tasks-view').addEventListener('click', (event) => {
    if (Date.now() < suppressTaskClickUntil) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);

  async function loadMoreDays() {
    if (busy || !session || currentView !== 'tasks' || currentFilter !== 'upcoming' || document.querySelector('dialog[open]')) return;
    await work(null, async () => {
      const nextDays = timelineDays + 7;
      await refreshOccurrences(timelineEnd(nextDays));
      timelineDays = nextDays;
      renderTasks();
    });
  }
  $('#load-more-days').addEventListener('click', loadMoreDays);
  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting) && window.scrollY > 100) loadMoreDays();
    }, { rootMargin: '0px 0px 120px 0px' }).observe($('#timeline-more'));
  }

  function dismissOnBackdrop(dialog) {
    let startedOutside = false;
    const outside = (event) => {
      const bounds = dialog.getBoundingClientRect();
      return event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom;
    };
    dialog.addEventListener('pointerdown', (event) => { startedOutside = event.target === dialog && outside(event); });
    dialog.addEventListener('pointercancel', () => { startedOutside = false; });
    dialog.addEventListener('close', () => { startedOutside = false; });
    dialog.addEventListener('click', (event) => {
      if (startedOutside && event.target === dialog && outside(event)) closeDialog(dialog);
      startedOutside = false;
    });
  }
  dismissOnBackdrop($('#task-detail-dialog'));
  dismissOnBackdrop($('#folder-dialog'));
  dismissOnBackdrop($('#install-dialog'));
  dismissOnBackdrop($('#setup-pin-dialog'));
  dismissOnBackdrop($('#change-pin-dialog'));

  $$('[data-close]').forEach((button) => button.addEventListener('click', () => closeDialog(button.closest('dialog'))));
  $$('dialog:not(#task-dialog):not(#note-dialog)').forEach((dialog) => {
    dialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
    dialog.addEventListener('close', () => {
      if (dialog.id === 'setup-pin-dialog') resetSetupPinFlow();
      if (dialog.id === 'change-pin-dialog') resetChangePinFlow();
      if (dialog.id === 'confirm-dialog') {
        confirmAction = null;
        confirmSecondaryAction = null;
        confirmRequiresPin = false;
        deletePinPad.reset();
      }
      if (dialog.id === 'folder-dialog') {
        editingFolderId = null;
        onFolderCreatedCallback = null;
        $('#folder-name-input').value = '';
      }
      if (dialog.id === 'task-detail-dialog') {
        const closedTaskId = detailTaskId;
        clearTaskDetail();
        if (session && !document.querySelector('dialog[open]')) {
          const row = $$('#task-list [data-task-id]').find((item) => item.dataset.taskId === closedTaskId);
          (row?.querySelector('[data-action="view"]') || $('#nav-add'))?.focus({ preventScroll: true });
        }
      }
    });
  });

  function showInstall() {
    const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const root = $('#install-instructions');
    root.replaceChildren();
    const lines = standalone
      ? ['Додаток уже відкрито як встановлений PWA. Усе готово до роботи онлайн та офлайн!']
      : ios
        ? [
          'Відкрий цю адресу в Safari.',
          'Натисни «Поширити» (значок квадрата зі стрілкою).',
          'Обери «На початковий екран» → «Додати».',
        ]
        : [
          'На телефоні (Chrome): натисни меню ⋮ → «Встановити додаток».',
          'На Mac / ПК (Chrome, Edge або Safari): натисни значок встановлення в адресному рядку або «Файл → Додати в Dock».',
          'Інтерфейс виглядатиме однаково на всіх пристроях.',
        ];
    const list = document.createElement('ol');
    list.className = 'install-steps';
    lines.forEach((line) => {
      const item = document.createElement('li');
      item.textContent = line;
      list.append(item);
    });
    root.append(list);
    $('#native-install-button').hidden = !deferredInstall || standalone;
    showDialog('#install-dialog');
  }
  $$('.install-button').forEach((button) => button.addEventListener('click', showInstall));
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstall = event;
  });
  window.addEventListener('appinstalled', () => {
    deferredInstall = null;
    $('#native-install-button').hidden = true;
    toast('Додаток встановлено');
  });
  $('#native-install-button').addEventListener('click', async () => {
    if (!deferredInstall) return;
    try {
      await deferredInstall.prompt();
      await deferredInstall.userChoice;
    } catch {
      toast('Скористайся меню браузера для встановлення.', true);
    }
    deferredInstall = null;
    $('#native-install-button').hidden = true;
  });

  document.addEventListener('keydown', (event) => {
    if (
      !session || busy || event.isComposing || event.ctrlKey || event.altKey || event.metaKey ||
      event.repeat || event.target.closest('input,textarea,select,[contenteditable]') || document.querySelector('dialog[open]')
    ) return;
    if (event.code === 'KeyT') {
      event.preventDefault();
      openCreateTask();
    } else if (event.code === 'KeyN') {
      event.preventDefault();
      openCreateNote();
    }
  });

  async function syncFromOtherTab() {
    if (!session) {
      await refreshSpaceState().catch(() => {});
      return;
    }
    if (busy || hasUnsavedChanges() || taskDialog.open || noteDialog.open) return;
    try {
      await reloadSession(session);
      renderView();
      checkTaskAlerts();
    } catch (error) {
      if (error.code === 'INVALID_SESSION' || error.code === 'PROFILE_NOT_FOUND') {
        await lockSpace();
      }
    }
  }

  channel?.addEventListener('message', () => {
    syncFromOtherTab().catch(() => {});
  });

  window.addEventListener('online', () => {
    updateConnection();
    checkForAppUpdate(false);
  });
  window.addEventListener('offline', updateConnection);

  document.addEventListener('visibilitychange', () => {
    clearTimeout(hiddenTimer);
    if (document.hidden) {
      hiddenAt = Date.now();
      if (hasUnsavedChanges()) flushAllDialogs().catch(() => {});
      hiddenTimer = setTimeout(() => {
        pendingLock = true;
        if (!busy) {
          pendingLock = false;
          lockSpace().catch(() => {});
        }
      }, HIDDEN_LOCK_MS);
    } else {
      if (hiddenAt && Date.now() - hiddenAt >= HIDDEN_LOCK_MS) {
        pendingLock = true;
        if (!busy) {
          pendingLock = false;
          lockSpace().catch(() => {});
        }
      }
      hiddenAt = null;
      if (session) {
        resetIdleTimer();
        syncFromOtherTab().then(() => {
          refreshCalendar();
          checkTaskAlerts();
        }).catch(() => {});
      }
      if (navigator.onLine && Date.now() - lastUpdateCheck > 300000) {
        checkForAppUpdate(false);
      }
    }
  });

  window.addEventListener('beforeunload', (event) => {
    if (hasUnsavedChanges()) {
      flushAllDialogs().catch(() => {});
      event.preventDefault();
      event.returnValue = true;
    }
  });
  window.addEventListener('pagehide', () => {
    if (hasUnsavedChanges()) flushAllDialogs().catch(() => {});
    clearSession();
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) lockSpace().catch(() => {});
  });

  setInterval(() => {
    const today = localToday();
    if (session && !document.hidden) {
      if (today !== lastToday || generatedThrough !== timelineEnd()) refreshCalendar();
      else renderDueReminders();
      checkTaskAlerts();
    }
    if (navigator.onLine && Date.now() - lastUpdateCheck > 1800000) {
      checkForAppUpdate(false);
    }
  }, 30000);

  async function boot() {
    try {
      if (!window.isSecureContext || location.protocol === 'file:') {
        throw new Error('Відкрий додаток через локальний сервер (localhost) на Mac або через GitHub Pages (HTTPS).');
      }
      if (!window.crypto?.subtle || !window.indexedDB) {
        throw new Error('Браузер не підтримує локальне захищене сховище.');
      }
      await refreshSpaceState();
      updateConnection();
      await setupOffline();
    } catch (error) {
      $('#welcome-view').hidden = false;
      $('#welcome-title').textContent = 'ЗАПУСТИ СЕРВЕР';
      $('.welcome-intro').textContent = error.message;
      $('#create-space-button').disabled = true;
    }
  }

  boot();
}

if (typeof document !== 'undefined') {
  initApp();
}
