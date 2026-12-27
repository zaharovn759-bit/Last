/**
 * FaceID Группа — логика интерфейса.
 */
(() => {
  'use strict';

  /* ============================ Константы ============================ */
  const SETTINGS_KEY = 'faceid-settings';
  const DEFAULT_SETTINGS = { threshold: 0.5, inputSize: 320, minHits: 3 };
  const MAX_DESCRIPTORS_PER_STUDENT = 20;   // больше — нет прироста точности, только медленнее
  const MAX_IMAGE_SIDE = 1280;              // большие фото уменьшаем — быстрее и меньше памяти
  const DUPLICATE_DISTANCE = 0.4;           // «очень похожее лицо» при регистрации

  /* ============================ Состояние ============================ */
  const $ = (sel) => document.querySelector(sel);
  const settings = loadSettings();
  let students = [];
  let matcher = FaceEngine.createMatcher([]);
  let pending = [];               // фото, ожидающие сохранения
  let currentTab = 'camera';

  const live = {
    running: false,
    starting: false,
    frames: 0,
    fpsTime: 0,
    streak: new Map(),            // id -> сколько кадров подряд распознан
    attendance: new Map(),        // id -> время первого распознавания
  };

  const els = {
    loader: $('#loader'), loaderText: $('#loaderText'),
    studentsCount: $('#studentsCount'), backendInfo: $('#backendInfo'),
    tabs: document.querySelectorAll('.tab'),
    // камера
    liveStart: $('#liveStart'), liveStop: $('#liveStop'),
    liveVideo: $('#liveVideo'), liveCanvas: $('#liveCanvas'), livePlaceholder: $('#livePlaceholder'),
    statFps: $('#statFps'), statMs: $('#statMs'), statFaces: $('#statFaces'), statTensors: $('#statTensors'),
    attendanceList: $('#attendanceList'), attendanceCount: $('#attendanceCount'),
    attendanceExport: $('#attendanceExport'), attendanceReset: $('#attendanceReset'),
    // группа
    regName: $('#regName'), regFiles: $('#regFiles'), regCamToggle: $('#regCamToggle'),
    regCamBox: $('#regCamBox'), regVideo: $('#regVideo'), regSnap: $('#regSnap'),
    regThumbs: $('#regThumbs'), regSave: $('#regSave'),
    studentList: $('#studentList'), studentSearch: $('#studentSearch'),
    dbExport: $('#dbExport'), dbImport: $('#dbImport'), dbClear: $('#dbClear'),
    // фото
    photoInput: $('#photoInput'), photoDrop: $('#photoDrop'), photoCanvas: $('#photoCanvas'),
    photoHint: $('#photoHint'), photoResults: $('#photoResults'),
    // настройки
    threshold: $('#threshold'), thresholdValue: $('#thresholdValue'),
    inputSize: $('#inputSize'), minHits: $('#minHits'), minHitsValue: $('#minHitsValue'),
    settingsReset: $('#settingsReset'),
  };

  /* ============================ Утилиты ============================ */
  function toast(message, type = 'info', ms = 4000) {
    const el = document.createElement('div');
    el.className = `toast toast--${type}`;
    el.textContent = message;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), ms);
  }

  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return Date.now().toString(36) + Math.random().toString(36).slice(2);
  }

  function similarity(distance) {
    return Math.max(0, Math.min(100, Math.round((1 - distance) * 100)));
  }

  function plural(n, one, few, many) {
    const m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return one;
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
    return many;
  }

  function formatTime(date) {
    return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function download(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function withBusy(button, text, fn) {
    const old = button.innerHTML;
    button.disabled = true;
    button.textContent = text;
    try {
      return await fn();
    } finally {
      button.disabled = false;
      button.innerHTML = old;
    }
  }

  function requireModels() {
    if (!FaceEngine.ready) {
      toast('Нейросети ещё загружаются, подождите…', 'warn');
      return false;
    }
    return true;
  }

  /** Файл -> canvas (с уменьшением больших изображений) */
  function fileToCanvas(file, maxSide = MAX_IMAGE_SIDE) {
    return new Promise((resolve, reject) => {
      if (!file.type.startsWith('image/')) {
        reject(new Error(`«${file.name}» — не изображение`));
        return;
      }
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.round(img.naturalWidth * k);
        c.height = Math.round(img.naturalHeight * k);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error(`Не удалось открыть «${file.name}» (формат не поддерживается браузером)`));
      };
      img.src = url;
    });
  }

  /** Кадр видео -> canvas */
  function videoToCanvas(video) {
    const c = document.createElement('canvas');
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0);
    return c;
  }

  /** Квадратная миниатюра лица для списка группы */
  function cropFace(source, box, size = 128) {
    const pad = 0.3;
    const side = Math.max(box.width, box.height) * (1 + 2 * pad);
    const x = box.x + box.width / 2 - side / 2;
    const y = box.y + box.height / 2 - side / 2;
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#1e293b';
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(source, x, y, side, side, 0, 0, size, size);
    return c.toDataURL('image/jpeg', 0.85);
  }

  /** Рисует рамки и подписи. mirror — для зеркального видео с фронтальной камеры */
  function drawDetections(canvas, detections, matches, mirror = false) {
    const ctx = canvas.getContext('2d');
    const scale = Math.max(1, canvas.width / 640);
    ctx.lineWidth = 3 * scale;
    ctx.font = `600 ${15 * scale}px system-ui, sans-serif`;
    ctx.textBaseline = 'middle';

    detections.forEach((det, i) => {
      const { x, y, width, height } = det.detection.box;
      const bx = mirror ? canvas.width - x - width : x;
      const m = matches[i];
      const color = m ? '#22c55e' : '#ef4444';
      const label = m ? `${m.student.name} · ${similarity(m.distance)}%` : 'Неизвестный';

      ctx.strokeStyle = color;
      ctx.strokeRect(bx, y, width, height);

      const th = 24 * scale;
      const tw = ctx.measureText(label).width + 12 * scale;
      const ty = y - th >= 0 ? y - th : y + height;
      ctx.fillStyle = color;
      ctx.fillRect(bx - ctx.lineWidth / 2, ty, tw, th);
      ctx.fillStyle = '#fff';
      ctx.fillText(label, bx + 6 * scale - ctx.lineWidth / 2, ty + th / 2);
    });
  }

  /* ============================ Настройки ============================ */
  function loadSettings() {
    const s = { ...DEFAULT_SETTINGS };
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      // проверяем значения: неверный inputSize (не кратный 32) уронит детектор
      if ([160, 224, 320, 416, 512].includes(saved.inputSize)) s.inputSize = saved.inputSize;
      if (saved.threshold >= 0.3 && saved.threshold <= 0.7) s.threshold = saved.threshold;
      if (Number.isInteger(saved.minHits) && saved.minHits >= 1 && saved.minHits <= 10) s.minHits = saved.minHits;
    } catch { /* повреждённые настройки — используем значения по умолчанию */ }
    return s;
  }

  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* приватный режим */ }
  }

  function renderSettings() {
    els.threshold.value = settings.threshold;
    els.thresholdValue.textContent = Number(settings.threshold).toFixed(2);
    els.inputSize.value = String(settings.inputSize);
    els.minHits.value = settings.minHits;
    els.minHitsValue.textContent = settings.minHits;
  }

  /* ============================ Студенты ============================ */
  function onStudentsChanged() {
    students.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    matcher = FaceEngine.createMatcher(students);
    // убираем из посещаемости удалённых
    const ids = new Set(students.map((s) => s.id));
    for (const id of live.attendance.keys()) if (!ids.has(id)) live.attendance.delete(id);
    for (const id of live.streak.keys()) if (!ids.has(id)) live.streak.delete(id);

    els.studentsCount.textContent = `${students.length} ${plural(students.length, 'студент', 'студента', 'студентов')}`;
    renderStudents();
    renderAttendance();
  }

  function renderStudents() {
    const q = els.studentSearch.value.trim().toLowerCase();
    const list = q ? students.filter((s) => s.name.toLowerCase().includes(q)) : students;
    const frag = document.createDocumentFragment();

    if (!list.length) {
      const li = document.createElement('li');
      li.className = 'empty student';
      li.textContent = students.length ? 'Никого не найдено' : 'Группа пуста — добавьте первого одногруппника';
      frag.appendChild(li);
    }

    for (const s of list) {
      const li = document.createElement('li');
      li.className = 'student';

      const img = document.createElement('img');
      img.src = s.photo;
      img.alt = s.name;
      img.loading = 'lazy';

      const info = document.createElement('div');
      info.className = 'student__info';
      const name = document.createElement('div');
      name.className = 'student__name';
      name.textContent = s.name;               // textContent — защита от XSS
      const meta = document.createElement('div');
      meta.className = 'student__meta';
      const n = s.descriptors.length;
      meta.textContent = `${n} ${plural(n, 'образец', 'образца', 'образцов')} лица`;
      info.append(name, meta);

      const del = document.createElement('button');
      del.className = 'btn btn--small btn--danger';
      del.textContent = 'Удалить';
      del.addEventListener('click', () => deleteStudent(s));

      li.append(img, info, del);
      frag.appendChild(li);
    }
    els.studentList.replaceChildren(frag);
  }

  async function deleteStudent(student) {
    if (!confirm(`Удалить «${student.name}» из группы?`)) return;
    try {
      await DB.remove(student.id);
      students = students.filter((s) => s.id !== student.id);
      onStudentsChanged();
      toast(`«${student.name}» удалён`, 'success');
    } catch (e) {
      toast(`Ошибка удаления: ${e.message}`, 'error');
    }
  }

  /* ---------- Регистрация ---------- */
  function addPending(canvas) {
    pending.push({ id: uid(), canvas });
    renderPending();
  }

  function renderPending() {
    const frag = document.createDocumentFragment();
    for (const p of pending) {
      const div = document.createElement('div');
      div.className = 'thumb';
      const rm = document.createElement('button');
      rm.textContent = '×';
      rm.title = 'Убрать фото';
      rm.addEventListener('click', () => {
        pending = pending.filter((x) => x.id !== p.id);
        renderPending();
      });
      div.append(p.canvas, rm);
      frag.appendChild(div);
    }
    els.regThumbs.replaceChildren(frag);
  }

  async function onRegFiles(files) {
    for (const file of files) {
      try {
        addPending(await fileToCanvas(file));
      } catch (e) {
        toast(e.message, 'error');
      }
    }
  }

  async function saveStudent() {
    if (els.regSave.disabled) return;          // уже идёт сохранение (повторный Enter)
    if (!requireModels()) return;
    const name = els.regName.value.trim().replace(/\s+/g, ' ');
    if (!name) { toast('Введите имя', 'error'); els.regName.focus(); return; }
    if (!pending.length) { toast('Добавьте хотя бы одно фото', 'error'); return; }

    await withBusy(els.regSave, '⏳ Обработка…', async () => {
      if (!FaceEngine.ssdLoaded) toast('Загружаю точную модель (≈5 МБ, один раз)…');

      const descriptors = [];
      const warnings = [];
      let photo = null;

      for (let i = 0; i < pending.length; i++) {
        const canvas = pending[i].canvas;
        const dets = await FaceEngine.detectAccurate(canvas);
        if (!dets.length) {
          warnings.push(`фото ${i + 1}: лицо не найдено`);
          continue;
        }
        let det = dets[0];
        if (dets.length > 1) {
          det = dets.reduce((a, b) =>
            b.detection.box.width * b.detection.box.height > a.detection.box.width * a.detection.box.height ? b : a);
          warnings.push(`фото ${i + 1}: ${dets.length} лица, взято самое крупное`);
        }
        descriptors.push(new Float32Array(det.descriptor));
        if (!photo) photo = cropFace(canvas, det.detection.box);
      }

      warnings.forEach((w) => toast(w, 'warn', 6000));
      if (!descriptors.length) {
        toast('Ни на одном фото не найдено лицо. Нужны чёткие фото анфас при хорошем свете.', 'error', 6000);
        return;
      }

      const existing = students.find((s) => s.name.toLowerCase() === name.toLowerCase());

      // проверка: не зарегистрирован ли этот человек под другим именем
      const similar = new Set();
      for (const d of descriptors) {
        const dist = matcher.distances(d);
        dist.forEach((v, si) => {
          if (v < DUPLICATE_DISTANCE && students[si] !== existing) similar.add(students[si].name);
        });
      }
      if (similar.size &&
        !confirm(`Это лицо очень похоже на: ${[...similar].join(', ')}.\nВсё равно сохранить как «${name}»?`)) {
        return;
      }

      let record;
      if (existing) {
        record = {
          ...existing,
          descriptors: [...existing.descriptors, ...descriptors].slice(-MAX_DESCRIPTORS_PER_STUDENT),
        };
      } else {
        record = { id: uid(), name, descriptors, photo, createdAt: Date.now() };
      }

      await DB.put(record);
      students = students.filter((s) => s.id !== record.id).concat(record);
      onStudentsChanged();

      pending = [];
      renderPending();
      els.regName.value = '';
      toast(existing
        ? `«${name}»: добавлено ${descriptors.length} новых образцов`
        : `«${name}» добавлен в группу`, 'success');
    }).catch((e) => toast(`Ошибка: ${e.message}`, 'error'));
  }

  /* ---------- Экспорт / импорт ---------- */
  function exportDb() {
    if (!students.length) { toast('Группа пуста', 'warn'); return; }
    const data = {
      app: 'faceid-group',
      version: 1,
      exportedAt: new Date().toISOString(),
      students: students.map((s) => ({
        name: s.name,
        photo: s.photo,
        createdAt: s.createdAt,
        descriptors: s.descriptors.map((d) => Array.from(d, (v) => +v.toFixed(6))),
      })),
    };
    download(`group-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data), 'application/json');
  }

  async function importDb(file) {
    try {
      const data = JSON.parse(await file.text());
      if (!data || !Array.isArray(data.students)) throw new Error('неверный формат файла');

      const imported = [];
      for (const s of data.students) {
        const name = String(s.name || '').trim().slice(0, 60);
        const descriptors = (Array.isArray(s.descriptors) ? s.descriptors : [])
          .filter((d) => Array.isArray(d) && d.length === FaceEngine.DESCRIPTOR_SIZE && d.every(Number.isFinite))
          .map((d) => new Float32Array(d));
        if (!name || !descriptors.length) continue;
        const photo = typeof s.photo === 'string' && s.photo.startsWith('data:image/') ? s.photo : '';
        const existing = students.find((x) => x.name.toLowerCase() === name.toLowerCase());
        imported.push(existing
          ? { ...existing, descriptors: [...existing.descriptors, ...descriptors].slice(-MAX_DESCRIPTORS_PER_STUDENT) }
          : { id: uid(), name, descriptors, photo, createdAt: Number(s.createdAt) || Date.now() });
      }
      if (!imported.length) throw new Error('в файле нет корректных записей');

      await DB.putMany(imported);
      const ids = new Set(imported.map((s) => s.id));
      students = students.filter((s) => !ids.has(s.id)).concat(imported);
      onStudentsChanged();
      toast(`Импортировано записей: ${imported.length}`, 'success');
    } catch (e) {
      toast(`Ошибка импорта: ${e.message}`, 'error');
    }
  }

  async function clearDb() {
    if (!students.length) return;
    if (!confirm('Удалить ВСЕХ студентов? Это действие нельзя отменить.')) return;
    try {
      await DB.clear();
      students = [];
      live.attendance.clear();
      onStudentsChanged();
      toast('Группа очищена', 'success');
    } catch (e) {
      toast(`Ошибка: ${e.message}`, 'error');
    }
  }

  /* ============================ Камера ============================ */
  async function startCamera(video) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Камера недоступна. Откройте сайт через http://localhost (start.bat) или https.');
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();
    if (!video.videoWidth) {
      await new Promise((r) => video.addEventListener('loadedmetadata', r, { once: true }));
    }
  }

  function stopCamera(video) {
    const stream = video.srcObject;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
  }

  function cameraError(e) {
    const map = {
      NotAllowedError: 'Доступ к камере запрещён. Разрешите его в настройках браузера (значок слева от адреса).',
      NotFoundError: 'Камера не найдена.',
      NotReadableError: 'Камера занята другим приложением (Zoom, Teams, другая вкладка).',
      OverconstrainedError: 'Камера не поддерживает нужное разрешение.',
    };
    return map[e && e.name] || (e && e.message) || 'Неизвестная ошибка камеры';
  }

  /* ---------- Живое распознавание ---------- */
  async function startLive() {
    if (!requireModels() || live.running || live.starting) return;
    live.starting = true;
    els.liveStart.disabled = true;
    try {
      await startCamera(els.liveVideo);
      // пользователь мог уйти на другую вкладку, пока браузер спрашивал разрешение
      if (currentTab !== 'camera') { stopCamera(els.liveVideo); els.liveStart.disabled = false; return; }
      els.liveCanvas.width = els.liveVideo.videoWidth;
      els.liveCanvas.height = els.liveVideo.videoHeight;
      els.livePlaceholder.hidden = true;
      els.liveStop.disabled = false;
      live.running = true;
      live.frames = 0;
      live.fpsTime = performance.now();
      if (!students.length) toast('Группа пуста — все лица будут «Неизвестный». Добавьте студентов во вкладке «Группа».', 'warn', 6000);
      requestAnimationFrame(liveLoop);
    } catch (e) {
      stopCamera(els.liveVideo);
      els.liveStart.disabled = false;
      toast(cameraError(e), 'error', 7000);
    } finally {
      live.starting = false;
    }
  }

  function stopLive() {
    live.running = false;
    stopCamera(els.liveVideo);
    live.streak.clear();
    const ctx = els.liveCanvas.getContext('2d');
    ctx.clearRect(0, 0, els.liveCanvas.width, els.liveCanvas.height);
    els.livePlaceholder.hidden = false;
    els.liveStart.disabled = false;
    els.liveStop.disabled = true;
    els.statFps.textContent = '0';
    els.statFaces.textContent = '0';
  }

  /**
   * Цикл распознавания. Следующий кадр запрашивается только после
   * завершения предыдущего — детекции не накапливаются и не тормозят браузер.
   */
  async function liveLoop() {
    if (!live.running) return;
    const video = els.liveVideo;

    if (video.readyState >= 2 && !document.hidden) {
      try {
        const t0 = performance.now();
        const detections = await FaceEngine.detectLive(video, settings.inputSize);
        const ms = performance.now() - t0;
        if (!live.running) return;   // камеру выключили во время детекции

        const matches = matcher.match(detections.map((d) => d.descriptor), settings.threshold);

        const canvas = els.liveCanvas;
        if (canvas.width !== video.videoWidth) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
        }
        canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
        drawDetections(canvas, detections, matches, true);
        updateAttendance(matches);

        live.frames++;
        const now = performance.now();
        if (now - live.fpsTime >= 1000) {
          els.statFps.textContent = (live.frames * 1000 / (now - live.fpsTime)).toFixed(1);
          els.statTensors.textContent = faceapi.tf.memory().numTensors;
          live.frames = 0;
          live.fpsTime = now;
        }
        els.statMs.textContent = Math.round(ms);
        els.statFaces.textContent = detections.length;
      } catch (e) {
        console.error(e);
        toast(`Ошибка распознавания: ${e.message}`, 'error');
        stopLive();
        return;
      }
    }
    requestAnimationFrame(liveLoop);
  }

  function updateAttendance(matches) {
    const seen = new Set();
    let changed = false;
    for (const m of matches) {
      if (!m) continue;
      const id = m.student.id;
      seen.add(id);
      const n = (live.streak.get(id) || 0) + 1;
      live.streak.set(id, n);
      if (n >= settings.minHits && !live.attendance.has(id)) {
        live.attendance.set(id, new Date());
        changed = true;
        toast(`✅ ${m.student.name} отмечен(а)`, 'success', 2500);
      }
    }
    for (const id of live.streak.keys()) if (!seen.has(id)) live.streak.delete(id);
    if (changed) renderAttendance();
  }

  function renderAttendance() {
    const frag = document.createDocumentFragment();
    const present = students.filter((s) => live.attendance.has(s.id))
      .sort((a, b) => live.attendance.get(a.id) - live.attendance.get(b.id));
    const absent = students.filter((s) => !live.attendance.has(s.id));

    if (!students.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'Группа пуста';
      frag.appendChild(li);
    }
    for (const s of present) frag.appendChild(attendanceItem(s, 'present', formatTime(live.attendance.get(s.id))));
    for (const s of absent) frag.appendChild(attendanceItem(s, 'absent', 'нет'));

    els.attendanceList.replaceChildren(frag);
    els.attendanceCount.textContent = `${present.length} / ${students.length}`;
  }

  function attendanceItem(student, cls, timeText) {
    const li = document.createElement('li');
    li.className = cls;
    const name = document.createElement('span');
    name.textContent = student.name;
    const time = document.createElement('time');
    time.textContent = timeText;
    li.append(name, time);
    return li;
  }

  function exportAttendance() {
    if (!students.length) { toast('Группа пуста', 'warn'); return; }
    const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
    const date = new Date().toLocaleDateString('ru-RU');
    const rows = [['Имя', 'Статус', 'Время', 'Дата']];
    for (const s of students) {
      const t = live.attendance.get(s.id);
      rows.push([s.name, t ? 'присутствует' : 'отсутствует', t ? formatTime(t) : '', date]);
    }
    // BOM + ';' — чтобы Excel корректно открыл кириллицу
    const csv = '\uFEFF' + rows.map((r) => r.map(esc).join(';')).join('\r\n');
    download(`attendance-${new Date().toISOString().slice(0, 10)}.csv`, csv, 'text/csv;charset=utf-8');
  }

  /* ---------- Камера для регистрации ---------- */
  async function toggleRegCamera() {
    if (els.regVideo.srcObject) { stopRegCamera(); return; }
    try {
      await startCamera(els.regVideo);
      if (currentTab !== 'group') { stopCamera(els.regVideo); return; }
      els.regCamBox.hidden = false;
      els.regCamToggle.textContent = '✖ Закрыть камеру';
    } catch (e) {
      stopCamera(els.regVideo);
      toast(cameraError(e), 'error', 7000);
    }
  }

  function stopRegCamera() {
    stopCamera(els.regVideo);
    els.regCamBox.hidden = true;
    els.regCamToggle.textContent = '📷 Снять с камеры';
  }

  /* ============================ Фото ============================ */
  async function recognizePhoto(file) {
    if (!requireModels()) return;
    try {
      els.photoHint.hidden = false;
      els.photoHint.textContent = FaceEngine.ssdLoaded ? '⏳ Распознаю…' : '⏳ Загружаю точную модель и распознаю…';
      els.photoCanvas.hidden = true;
      els.photoResults.replaceChildren();

      const src = await fileToCanvas(file);
      const detections = await FaceEngine.detectAccurate(src);
      const matches = matcher.match(detections.map((d) => d.descriptor), settings.threshold);

      const canvas = els.photoCanvas;
      canvas.width = src.width;
      canvas.height = src.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(src, 0, 0);
      drawDetections(canvas, detections, matches, false);
      canvas.hidden = false;
      els.photoHint.hidden = true;

      const frag = document.createDocumentFragment();
      if (!detections.length) {
        const li = document.createElement('li');
        li.className = 'empty';
        li.textContent = 'Лица не найдены';
        frag.appendChild(li);
      }
      // слева направо — как на фото
      detections
        .map((d, i) => ({ x: d.detection.box.x, m: matches[i] }))
        .sort((a, b) => a.x - b.x)
        .forEach(({ m }, i) => {
          const li = document.createElement('li');
          const left = document.createElement('span');
          left.textContent = `${i + 1}. ${m ? m.student.name : 'Неизвестный'}`;
          const right = document.createElement('span');
          right.className = m ? 'tag-ok' : 'tag-err';
          right.textContent = m ? `сходство ${similarity(m.distance)}%` : 'нет в базе';
          li.append(left, right);
          frag.appendChild(li);
        });
      els.photoResults.replaceChildren(frag);

      const known = matches.filter(Boolean).length;
      toast(`Найдено лиц: ${detections.length}, узнано: ${known}`, 'success');
    } catch (e) {
      els.photoHint.hidden = false;
      els.photoHint.textContent = 'Перетащите сюда групповое фото или нажмите «Выбрать фото»';
      toast(`Ошибка: ${e.message}`, 'error');
    }
  }

  /* ============================ Вкладки ============================ */
  function switchTab(name) {
    if (name === currentTab) return;
    if (currentTab === 'camera') stopLive();
    if (currentTab === 'group') stopRegCamera();
    currentTab = name;
    els.tabs.forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
  }

  /* ============================ События ============================ */
  function bindEvents() {
    els.tabs.forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

    els.liveStart.addEventListener('click', startLive);
    els.liveStop.addEventListener('click', stopLive);
    els.attendanceExport.addEventListener('click', exportAttendance);
    els.attendanceReset.addEventListener('click', () => {
      live.attendance.clear();
      live.streak.clear();
      renderAttendance();
    });

    els.regFiles.addEventListener('change', async (e) => {
      await onRegFiles([...e.target.files]);
      e.target.value = '';                      // позволяет выбрать те же файлы повторно
    });
    els.regCamToggle.addEventListener('click', toggleRegCamera);
    els.regSnap.addEventListener('click', () => {
      if (els.regVideo.videoWidth) {
        addPending(videoToCanvas(els.regVideo));
        toast('Снимок добавлен', 'success', 1500);
      }
    });
    els.regSave.addEventListener('click', saveStudent);
    els.regName.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveStudent(); });

    els.studentSearch.addEventListener('input', renderStudents);
    els.dbExport.addEventListener('click', exportDb);
    els.dbImport.addEventListener('change', async (e) => {
      if (e.target.files[0]) await importDb(e.target.files[0]);
      e.target.value = '';
    });
    els.dbClear.addEventListener('click', clearDb);

    els.photoInput.addEventListener('change', (e) => {
      if (e.target.files[0]) recognizePhoto(e.target.files[0]);
      e.target.value = '';
    });
    const drop = els.photoDrop;
    ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.add('drag');
    }));
    ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.remove('drag');
    }));
    drop.addEventListener('drop', (e) => {
      const file = e.dataTransfer.files[0];
      if (file) recognizePhoto(file);
    });

    els.threshold.addEventListener('input', () => {
      settings.threshold = Number(els.threshold.value);
      els.thresholdValue.textContent = settings.threshold.toFixed(2);
      saveSettings();
    });
    els.inputSize.addEventListener('change', () => {
      settings.inputSize = Number(els.inputSize.value);
      saveSettings();
      if (FaceEngine.ready) FaceEngine.warmupSize(settings.inputSize);
    });
    els.minHits.addEventListener('input', () => {
      settings.minHits = Number(els.minHits.value);
      els.minHitsValue.textContent = settings.minHits;
      saveSettings();
    });
    els.settingsReset.addEventListener('click', () => {
      Object.assign(settings, DEFAULT_SETTINGS);
      saveSettings();
      renderSettings();
      if (FaceEngine.ready) FaceEngine.warmupSize(settings.inputSize);
      toast('Настройки сброшены', 'success');
    });

    // освобождаем камеру при закрытии страницы
    window.addEventListener('pagehide', () => {
      stopCamera(els.liveVideo);
      stopCamera(els.regVideo);
    });

    window.addEventListener('unhandledrejection', (e) => {
      console.error(e.reason);
      toast(`Ошибка: ${e.reason && e.reason.message ? e.reason.message : e.reason}`, 'error');
    });
  }

  /* ============================ Запуск ============================ */
  async function init() {
    bindEvents();
    renderSettings();

    try {
      students = await DB.getAll();
    } catch (e) {
      toast(`Хранилище недоступно: ${e.message}`, 'error', 8000);
      students = [];
    }
    onStudentsChanged();

    try {
      const backend = await FaceEngine.init((msg) => { els.loaderText.textContent = msg; }, settings.inputSize);
      els.backendInfo.textContent = `готово · ${backend.toUpperCase()}`;
      els.backendInfo.className = 'pill pill--ok';
      els.loader.classList.add('hide');
      setTimeout(() => els.loader.remove(), 400);
      if (backend !== 'webgl') toast('WebGL недоступен — распознавание будет медленным (CPU).', 'warn', 7000);
      // точную модель грузим в фоне, когда браузер свободен — фото распознаются сразу
      const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 1500));
      idle(() => FaceEngine.ensureSsd().catch((e) => console.warn('SSD не загружен заранее', e)));
    } catch (e) {
      console.error(e);
      els.loader.classList.add('error');
      $('#loaderSpinner').hidden = true;
      els.loaderText.textContent = `Ошибка загрузки: ${e.message}`;
      els.backendInfo.textContent = 'ошибка загрузки';
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
