/**
 * Обёртка над face-api: загрузка моделей, детекция и сопоставление лиц.
 *
 * Оптимизации:
 *  - WebGL-бэкенд TensorFlow (GPU);
 *  - для камеры — быстрый TinyFaceDetector, для фото/регистрации — точный SSD MobileNet,
 *    который подгружается лениво только при первой необходимости;
 *  - «прогрев» сетей после загрузки, чтобы первый кадр не тормозил из-за компиляции шейдеров;
 *  - сопоставление по плоскому Float32Array без лишних аллокаций.
 */
const FaceEngine = (() => {
  'use strict';

  const MODEL_URL = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.15/model/';
  const DESCRIPTOR_SIZE = 128;

  let ready = false;
  let ssdPromise = null;
  const tinyOptionsCache = new Map();
  let ssdOptions = null;

  function tinyOptions(inputSize) {
    if (!tinyOptionsCache.has(inputSize)) {
      tinyOptionsCache.set(inputSize, new faceapi.TinyFaceDetectorOptions({ inputSize, scoreThreshold: 0.5 }));
    }
    return tinyOptionsCache.get(inputSize);
  }

  async function init(onStatus = () => {}, inputSize = 320) {
    if (typeof faceapi === 'undefined') {
      throw new Error('Библиотека face-api не загрузилась. Проверьте подключение к интернету.');
    }

    onStatus('Инициализация TensorFlow…');
    try {
      await faceapi.tf.setBackend('webgl');
    } catch (e) {
      console.warn('WebGL недоступен, используется CPU', e);
    }
    await faceapi.tf.ready();

    onStatus('Загрузка нейросетей (≈7 МБ, один раз)…');
    await Promise.all([
      faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
      faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
      faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
    ]);

    onStatus('Подготовка видеокарты…');
    await faceapi.detectFaceLandmarks(blankCanvas());
    await faceapi.computeFaceDescriptor(blankCanvas());
    await warmupSize(inputSize);

    ready = true;
    return faceapi.tf.getBackend();
  }

  let blank = null;
  /** Пустой кадр размера веб-камеры (640×480): WebGL компилирует шейдеры под форму входа */
  function blankCanvas() {
    if (!blank) {
      blank = document.createElement('canvas');
      blank.width = 640;
      blank.height = 480;
      const ctx = blank.getContext('2d');
      ctx.fillStyle = '#888';
      ctx.fillRect(0, 0, 640, 480);
    }
    return blank;
  }

  /**
   * Прогрев детектора для конкретного размера входа. Для каждого размера WebGL
   * компилирует свои шейдеры (≈1–3 с) — делаем это заранее, а не на первом кадре камеры.
   */
  const warmedSizes = new Set();
  async function warmupSize(inputSize) {
    if (warmedSizes.has(inputSize)) return;
    warmedSizes.add(inputSize);
    await faceapi.detectAllFaces(blankCanvas(), tinyOptions(inputSize));
  }

  /** Ленивая загрузка точного детектора (+ прогрев) */
  function ensureSsd() {
    if (!ssdPromise) {
      ssdPromise = faceapi.nets.ssdMobilenetv1.loadFromUri(MODEL_URL).then(async () => {
        ssdOptions = new faceapi.SsdMobilenetv1Options({ minConfidence: 0.5, maxResults: 50 });
        await faceapi.detectAllFaces(blankCanvas(), ssdOptions);
      });
      ssdPromise.catch(() => { ssdPromise = null; });
    }
    return ssdPromise;
  }

  /** Быстрая детекция для видеопотока */
  function detectLive(input, inputSize = 320) {
    return faceapi
      .detectAllFaces(input, tinyOptions(inputSize))
      .withFaceLandmarks()
      .withFaceDescriptors();
  }

  /** Точная детекция для фотографий и регистрации */
  async function detectAccurate(input) {
    await ensureSsd();
    return faceapi
      .detectAllFaces(input, ssdOptions)
      .withFaceLandmarks()
      .withFaceDescriptors();
  }

  /* ------------------------- Сопоставление ------------------------- */

  /**
   * Матчер строится один раз при изменении списка студентов.
   * Все дескрипторы лежат в одном Float32Array — это быстро и бережёт память.
   */
  function createMatcher(students) {
    let total = 0;
    for (const s of students) total += s.descriptors.length;

    const vectors = new Float32Array(total * DESCRIPTOR_SIZE);
    const owners = new Int32Array(total);
    let k = 0;
    students.forEach((s, i) => {
      for (const d of s.descriptors) {
        vectors.set(d, k * DESCRIPTOR_SIZE);
        owners[k] = i;
        k++;
      }
    });

    /** Минимальное евклидово расстояние от дескриптора до каждого студента */
    function distances(desc) {
      const best = new Float32Array(students.length).fill(Infinity);
      for (let v = 0; v < total; v++) {
        const off = v * DESCRIPTOR_SIZE;
        let sum = 0;
        for (let j = 0; j < DESCRIPTOR_SIZE; j++) {
          const diff = desc[j] - vectors[off + j];
          sum += diff * diff;
        }
        const o = owners[v];
        if (sum < best[o]) best[o] = sum;
      }
      for (let i = 0; i < best.length; i++) best[i] = Math.sqrt(best[i]);
      return best;
    }

    /**
     * Сопоставляет все лица кадра. Один студент не может быть сразу двумя лицами:
     * пары (лицо, студент) берутся жадно по возрастанию расстояния.
     */
    function match(descriptors, threshold) {
      const pairs = [];
      descriptors.forEach((d, fi) => {
        const dist = distances(d);
        for (let si = 0; si < dist.length; si++) {
          if (dist[si] < threshold) pairs.push({ fi, si, dist: dist[si] });
        }
      });
      pairs.sort((a, b) => a.dist - b.dist);

      const result = new Array(descriptors.length).fill(null);
      const usedStudents = new Set();
      for (const p of pairs) {
        if (result[p.fi] || usedStudents.has(p.si)) continue;
        result[p.fi] = { student: students[p.si], distance: p.dist };
        usedStudents.add(p.si);
      }
      return result;
    }

    return { distances, match, size: total };
  }

  return {
    init,
    ensureSsd,
    warmupSize,
    detectLive,
    detectAccurate,
    createMatcher,
    DESCRIPTOR_SIZE,
    get ready() { return ready; },
    get ssdLoaded() { return !!ssdOptions; },
  };
})();
