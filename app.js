"use strict";

const el = (id) => document.getElementById(id);
const stage = el("stage");
const instrument = el("instrument");
const canvas = el("scene");
const ctx = canvas.getContext("2d");
const video = el("video");
const detector = new AR.Detector({ dictionaryName: MARKER_DICTIONARY, maxHammingDistance: 3 });
const tracking = new MarkerTracker();
const scan = document.createElement("canvas");
const scanCtx = scan.getContext("2d", { willReadFrequently: true });
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const decimal = new Intl.NumberFormat("uk", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const measure = new Intl.NumberFormat("uk", { maximumFractionDigits: 1 });
const STORAGE_KEY = "hvylia-ar-settings";
const AudioEngine = window.AudioContext || window.webkitAudioContext;
const samples = new Float32Array(193);
const capturedSamples = new Float32Array(samples.length);
const bins = new Float32Array(SPECTRUM_SIZE).fill(SPECTRUM_FLOOR);
const signal = {};
const microphoneTrace = { amplitude: 0, frequency: DEFAULT_SETTINGS.frequency, shape: "sine", reference: false };

let settings;
let paused = false;
let elapsed = 0;
let lastFrame = null;
let lastPaint = -Infinity;
let frameHandle = 0;
let tone;
let mic;
let camera;
let estimator;
let candidate;
let nextScan = 0;
let lastRead = -Infinity;
let lastMetrics = -Infinity;
let fallbackFullscreen = false;

function pressed(id, value) {
  el(id).setAttribute("aria-pressed", String(value));
}

function status(state, message) {
  const caption = el("scene-status");
  if (caption.dataset.state === state && caption.textContent === message) return;
  caption.dataset.state = state;
  caption.textContent = message;
  el("target").hidden = state !== "searching";
}

function stopTracks(stream) {
  stream?.getTracks().forEach((track) => track.stop());
}

function mediaError(error, cameraMode) {
  const device = cameraMode ? "камери" : "мікрофона";
  const button = cameraMode ? "Камера" : "Увімкнути мікрофон";
  const messages = {
    NotAllowedError: `Доступ до ${device} заблоковано. Дозволь його в налаштуваннях сайту й натисни «${button}».`,
    NotFoundError: `Пристрій для ${cameraMode ? "відео" : "звуку"} не знайдено. Перевір підключення й спробуй ще раз.`,
    NotReadableError: `Пристрій для ${cameraMode ? "відео" : "звуку"} недоступний. Закрий інші програми, які його використовують.`,
    OverconstrainedError: `Пристрій для ${cameraMode ? "відео" : "звуку"} не підтримує потрібні параметри. Спробуй інший пристрій.`
  };
  return messages[error.name] || `Не вдалося отримати доступ до ${device}. Спробуй ще раз.`;
}

function stopCamera(message) {
  const current = camera;
  camera = null;
  if (current?.videoFrameHandle) video.cancelVideoFrameCallback?.(current.videoFrameHandle);
  stopTracks(current?.stream);
  video.pause();
  video.srcObject = null;
  video.hidden = true;
  tracking.reset();
  candidate = null;
  nextScan = 0;
  stage.dataset.mode = "demo";
  pressed("demo", true);
  pressed("camera", false);
  if (message) status("error", message);
  else status("demo", "Для AR увімкни камеру й наведи її на мітку.");
  invalidate();
}

async function startCamera() {
  if (camera) {
    if (el("scene-status").dataset.state !== "interrupted") return;
    stopCamera();
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    stopCamera("Для доступу до камери відкрий сайт через HTTPS або localhost у звичайній вкладці браузера.");
    return;
  }
  const current = {};
  camera = current;
  stage.dataset.mode = "camera";
  video.hidden = false;
  pressed("demo", false);
  pressed("camera", true);
  status("starting", "Дозволь доступ до камери в браузері.");
  invalidate();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: "environment" }, width: { ideal: 640 }, height: { ideal: 480 },
        frameRate: { ideal: 24 }
      }
    });
    if (current !== camera) {
      stopTracks(stream);
      return;
    }
    current.stream = stream;
    const track = stream.getVideoTracks()[0];
    current.track = track;
    track.addEventListener("ended", () => {
      if (current === camera) stopCamera("Камеру від’єднано. Натисни «Камера», щоб підключити її знову.");
    });
    video.srcObject = stream;
    if (video.requestVideoFrameCallback) {
      function onVideoFrame(timestamp) {
        if (camera !== current) return;
        current.lastVideoFrame = timestamp;
        current.videoFrameHandle = video.requestVideoFrameCallback(onVideoFrame);
      }
      current.lastVideoFrame = performance.now();
      current.videoFrameHandle = video.requestVideoFrameCallback(onVideoFrame);
    }
    await video.play();
    if (current !== camera) return;
    status("searching", "Пошук мітки. Тримай усі чотири кути в кадрі.");
    invalidate();
  } catch (error) {
    if (current === camera) stopCamera(mediaError(error, true));
  }
}

function trackMarker(timestamp) {
  const scale = Math.min(1, 540 / Math.max(video.videoWidth, video.videoHeight));
  const width = Math.max(1, Math.round(video.videoWidth * scale));
  const height = Math.max(1, Math.round(video.videoHeight * scale));
  if (scan.width !== width || scan.height !== height || !estimator) {
    scan.width = width;
    scan.height = height;
    estimator = new POS.Posit(1, Math.max(width, height));
    tracking.reset();
    candidate = null;
  }
  scanCtx.drawImage(video, 0, 0, width, height);
  const marker = detector.detect(scanCtx.getImageData(0, 0, width, height))
    .find((match) => match.id === MARKER_ID);
  if (!marker) return;
  const corners = marker.corners.map(({ x, y }) => ({ x: x - width / 2, y: height / 2 - y }));
  candidate = confirmMarker(candidate, corners, timestamp);
  if (candidate?.confirmed) tracking.observe(corners, estimator, timestamp);
}

function drawPlot(project, width, height, cameraMode) {
  const live = settings.source === "mic";
  const trace = live ? microphoneTrace : signal;
  const captured = live ? samples : undefined;
  if (settings.view === "3d") {
    const waveProject = cameraMode ? markerWaveProjection(project) : demoProjection(width, height);
    drawWaveScene(ctx, waveProject, trace, elapsed, cameraMode, captured);
    return;
  }
  const tight = height < 160;
  let top = tight ? 12 : 38;
  if (!live && settings.view === "2d") top += tight ? 24 : 44;
  const bottom = height - (tight ? 45 : 54);
  const inset = tight ? 30 : 40;
  const flat = cameraMode
    ? ([x, y]) => project([(x - 0.5) * 2.72, (0.5 - y) * 1.5, 0])
    : ([x, y]) => [inset + x * (width - inset - 18), top + y * Math.max(1, bottom - top)];
  drawFlatPlot(ctx, flat, {
    signal: trace, elapsed, samples: captured, cameraMode,
    bins: settings.view === "spectrum" ? bins : null, maxHz: mic?.sampleRate / 2 || 24000
  });
}

function drawCamera(width, height, timestamp) {
  const scale = Math.min(width / video.videoWidth, height / video.videoHeight);
  const frame = { width: video.videoWidth * scale, height: video.videoHeight * scale };
  frame.x = (width - frame.width) / 2;
  frame.y = (height - frame.height) / 2;
  if (timestamp >= nextScan && (camera.lastVideoFrame === undefined || camera.lastVideoFrame !== camera.scannedFrame)) {
    camera.scannedFrame = camera.lastVideoFrame;
    try {
      trackMarker(timestamp);
      const scanTime = performance.now() - timestamp;
      nextScan = timestamp + Math.min(110, Math.max(66, scanTime * 3));
    } catch {
      stopCamera("Не вдалося обробити кадр. Увімкни камеру ще раз.");
      return;
    }
  }
  const match = tracking.sample(timestamp);
  if (!match) {
    status("searching", "Пошук мітки. Тримай усі чотири кути в кадрі.");
    return;
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(frame.x, frame.y, frame.width, frame.height);
  ctx.clip();
  if (match.pose) {
    if (match.opacity < 1 || match.poseOpacity < 1) status("seen", "Мітка зникає з кадру. Наведи камеру ще раз.");
    else status("locked", "Мітку розпізнано.");
    ctx.globalAlpha = Math.min(match.opacity, match.poseOpacity);
    drawPlot(cameraProjection(match.pose, estimator.focalLength, scan.width, scan.height, frame), width, height, true);
  } else {
    status("seen", "Мітку видно. Спробуй трохи змінити кут камери.");
  }
  ctx.globalAlpha = match.opacity;
  drawMarkerFrame(ctx, match.corners, scan.width, scan.height, frame);
  ctx.restore();
}

function invalidate(force = true) {
  if (force) lastPaint = -Infinity;
  if (!frameHandle && !document.hidden) frameHandle = requestAnimationFrame(render);
}

function render(timestamp) {
  frameHandle = 0;
  const live = Boolean(mic?.analyser && mic.context.state === "running" && !mic.track.muted);
  if ((camera || live) && timestamp - lastPaint < 31) {
    invalidate(false);
    return;
  }
  lastPaint = timestamp;
  const movingTone = !paused && settings.source === "tone" && settings.view !== "spectrum" && !reducedMotion.matches;
  if (movingTone && lastFrame !== null) elapsed += Math.min(timestamp - lastFrame, 50);
  lastFrame = movingTone ? timestamp : null;
  if (live && !paused) readMicrophone(timestamp);

  const width = stage.clientWidth;
  const height = stage.clientHeight;
  if (width && height) {
    const ratio = Math.min(window.devicePixelRatio || 1, camera ? 1.5 : 2);
    const pixelWidth = Math.round(width * ratio);
    const pixelHeight = Math.round(height * ratio);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (camera) {
      if (camera.track?.muted || (camera.lastVideoFrame !== undefined && timestamp - camera.lastVideoFrame > 1000)) {
        status("interrupted", "Камера зупинилась. Натисни «Камера», щоб відновити.");
      } else if (video.readyState >= 2 && video.videoWidth && !video.paused) {
        drawCamera(width, height, timestamp);
      }
    } else {
      drawPlot(null, width, height, false);
    }
  }
  if (movingTone || camera?.stream || (!paused && live)) invalidate(false);
}

function closeAudio(context) {
  if (context && context.state !== "closed") void context.close().catch(() => {});
}

function refreshTone() {
  if (!tone) return;
  const { oscillator, gain, context } = tone;
  if (oscillator.type !== signal.shape) oscillator.type = signal.shape;
  oscillator.frequency.setTargetAtTime(signal.frequency, context.currentTime, 0.015);
  gain.gain.setTargetAtTime(signal.amplitude * 0.12, context.currentTime, 0.015);
}

function toneButton(playing) {
  pressed("sound", playing);
  el("sound").querySelector("use").setAttribute("href", playing ? "#pause-icon" : "#play-icon");
  el("sound").querySelector("span").textContent = playing ? "Зупинити тон" : "Відтворити тон";
}

function stopTone() {
  const current = tone;
  tone = null;
  if (current) {
    current.oscillator.stop();
    current.oscillator.disconnect();
    current.gain.disconnect();
    closeAudio(current.context);
  }
  toneButton(false);
}

async function toggleTone() {
  if (tone) {
    stopTone();
    return;
  }
  let context;
  let current;
  el("audio-status").hidden = true;
  try {
    context = new AudioEngine();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    gain.gain.value = 0;
    oscillator.connect(gain).connect(context.destination);
    oscillator.start();
    tone = current = { context, oscillator, gain };
    toneButton(true);
    await context.resume();
    if (tone === current) refreshTone();
  } catch {
    if (!current || tone === current) {
      stopTone();
      closeAudio(context);
      el("audio-status").textContent = "Не вдалося відтворити тон. Спробуй ще раз.";
      el("audio-status").hidden = false;
    }
  }
}

function micStatus(state, text) {
  el("mic-status").dataset.state = state;
  el("mic-status").textContent = text;
}

function syncMicrophone(current) {
  if (mic !== current || !current.analyser) return;
  if (current.track.muted || current.context.state !== "running") {
    current.active = false;
    samples.fill(0);
    bins.fill(SPECTRUM_FLOOR);
    el("mic-calibrate").hidden = true;
    el("plot-label").textContent = microphoneLabel();
    showMeasurements(null);
    micStatus("error", "Звук перервано. Вимкни мікрофон і ввімкни його ще раз.");
  } else {
    el("mic-calibrate").hidden = false;
    if (current.gate.calibration) micStatus("calibrating", "Помовчи секунду, поки визначається фоновий шум.");
    else micStatus("active", "Мікрофон активний. Сигнал обробляється локально.");
  }
  invalidate();
}

function showMeasurements(data) {
  const values = {
    dominant: data?.frequency ? `${measure.format(Math.round(data.frequency))} Гц` : "—",
    peak: data ? `${measure.format(100 * data.peak)} %` : "—",
    level: data ? `${Number.isFinite(data.level) ? measure.format(data.level) : "−∞"} дБFS` : "—"
  };
  for (const [id, text] of Object.entries(values)) {
    if (el(id).textContent !== text) el(id).textContent = text;
  }
}

function stopMicrophone(message) {
  const current = mic;
  mic = null;
  stopTracks(current?.stream);
  current?.input?.disconnect();
  current?.analyser?.disconnect();
  current?.silent?.disconnect();
  closeAudio(current?.context);
  el("mic-calibrate").hidden = true;
  samples.fill(0);
  if (settings.source === "mic") {
    bins.fill(SPECTRUM_FLOOR);
    el("plot-label").textContent = microphoneLabel();
  }
  lastRead = lastMetrics = -Infinity;
  showMeasurements(null);
  pressed("mic", false);
  el("mic").textContent = "Увімкнути мікрофон";
  if (message) micStatus("error", message);
  else micStatus("idle", "Скажи щось або плесни. Звук обробляється локально.");
  invalidate();
}

async function toggleMicrophone() {
  if (mic) {
    stopMicrophone();
    return;
  }
  if (!AudioEngine || !navigator.mediaDevices?.getUserMedia) {
    stopMicrophone("Для мікрофона відкрий сайт через HTTPS або localhost у браузері з підтримкою Web Audio.");
    return;
  }
  const current = {};
  mic = current;
  el("mic").textContent = "Скасувати запит";
  pressed("mic", true);
  micStatus("starting", "Дозволь доступ до мікрофона в браузері.");
  try {
    current.context = new AudioEngine();
    const ready = current.context.resume();
    ready.catch(() => {}); // Запит дозволу може лишатися відкритим після вимкнення контексту.
    const stream = await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
    });
    if (mic !== current) {
      stopTracks(stream);
      return;
    }
    current.stream = stream;
    const track = stream.getAudioTracks()[0];
    current.track = track;
    track.addEventListener("ended", () => {
      if (mic === current) stopMicrophone("Мікрофон від’єднано. Перевір підключення й увімкни його ще раз.");
    });
    track.addEventListener("mute", () => syncMicrophone(current));
    track.addEventListener("unmute", () => syncMicrophone(current));
    await ready;
    if (mic !== current) return;
    current.input = current.context.createMediaStreamSource(stream);
    const analyser = current.context.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0.25;
    current.wave = new Float32Array(analyser.fftSize);
    current.fft = new Float32Array(analyser.frequencyBinCount);
    current.sampleRate = current.context.sampleRate;
    current.bands = spectrumBands(current.fft.length, current.sampleRate, bins.length);
    current.visualPeak = 0;
    current.gain = 1;
    current.gate = newMicrophoneGate();
    current.active = false;
    current.silent = current.context.createGain();
    current.silent.gain.value = 0;
    // Під'єднаний граф підтримує аналіз у WebKit, нульовий рівень виключає звук із динаміків.
    current.input.connect(analyser).connect(current.silent).connect(current.context.destination);
    current.analyser = analyser;
    el("mic").textContent = "Вимкнути мікрофон";
    current.context.addEventListener("statechange", () => syncMicrophone(current));
    if (current.context.state !== "running") void current.context.resume().catch(() => {});
    syncMicrophone(current);
  } catch (error) {
    if (mic === current) stopMicrophone(mediaError(error, false));
  }
}

function readMicrophone(timestamp) {
  if (timestamp - lastRead < 31) return;
  const seconds = (timestamp - lastRead) / 1000;
  lastRead = timestamp;
  const { analyser, wave, fft, sampleRate, bands } = mic;
  analyser.getFloatTimeDomainData(wave);
  captureWave(wave, sampleRate, capturedSamples);
  const visual = scaleMicrophoneWave(capturedSamples, mic.visualPeak, seconds, mic.gate);
  if (visual.active) smoothMicrophoneWave(samples, capturedSamples, seconds);
  else samples.fill(0);
  const changed = mic.active !== visual.active;
  const updateMetrics = changed || timestamp - lastMetrics >= 150;
  mic.visualPeak = visual.peak;
  mic.gain = visual.gain;
  mic.active = visual.active;
  if (!mic.gate.calibration && el("mic-status").dataset.state === "calibrating") {
    micStatus("active", "Мікрофон активний. Сигнал обробляється локально.");
  }
  if (visual.active && (updateMetrics || settings.view === "spectrum")) {
    analyser.getFloatFrequencyData(fft);
    microphoneSpectrum(fft, bands, bins);
  } else if (!visual.active && changed) {
    bins.fill(SPECTRUM_FLOOR);
  }
  if (updateMetrics) {
    lastMetrics = timestamp;
    const data = measureAudio(wave, visual.active ? fft : null, sampleRate);
    showMeasurements(data);
    const label = microphoneLabel();
    if (el("plot-label").textContent !== label) el("plot-label").textContent = label;
  }
}

function microphoneLabel() {
  if (mic?.analyser && !mic.active) return mic.gate.calibration ? "Визначаю фон" : "Фоновий шум";
  if (settings.view === "spectrum") return "FFT";
  const gain = Math.round(mic?.gain || 1);
  return gain > 1 ? `Сигнал ×${gain}` : "Сигнал";
}

function loadSettings() {
  try {
    return sanitizeSettings(JSON.parse(localStorage.getItem(STORAGE_KEY)));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function applySettings() {
  el("frequency").value = settings.frequency;
  el("amplitude").value = settings.amplitude;
  document.querySelector(`input[name="shape"][value="${settings.shape}"]`).checked = true;
  el("reference").checked = settings.reference;
  updateControls();
}

function updateControls() {
  const { frequency, amplitude, shape, reference, source, view } = settings;
  Object.assign(signal, { frequency, amplitude: amplitude / 100, shape, reference });
  const live = source === "mic";
  const spectrum = view === "spectrum";
  if (spectrum && !live) toneSpectrum(signal, 24000, bins);
  el("tone-controls").hidden = live;
  el("mic-controls").hidden = !live;
  el("tone-readout").hidden = live || spectrum;
  el("frequency-value").innerHTML = `${frequency} <small>Гц</small>`;
  el("amplitude-value").innerHTML = `${amplitude} <small>%</small>`;
  el("period").innerHTML = `${decimal.format(1000 / frequency)} <small>мс</small>`;
  el("wavelength").textContent = `${decimal.format(wavelength(frequency))} м`;
  el("frequency").setAttribute("aria-valuetext", `${frequency} герц`);
  el("amplitude").setAttribute("aria-valuetext", `${amplitude} відсотків`);
  el("reference-legend").hidden = !reference || live || spectrum;
  el("plot-label").textContent = live ? microphoneLabel() : spectrum ? "Гармоніки тону" : "Сигнал";
  el("plot-scale").textContent = spectrum ? "дБFS · лог. шкала" : `Вікно ${live ? 32 : 8} мс`;
  canvas.setAttribute("aria-label", spectrum ? "Частотний спектр сигналу" : `Звукова хвиля у ${view.toUpperCase()}`);
  pressed("source-tone", !live);
  pressed("source-mic", live);
  pressed("view-2d", view === "2d");
  pressed("view-3d", view === "3d");
  pressed("spectrum", spectrum);
  document.querySelectorAll("[data-frequency]").forEach((button) => {
    button.setAttribute("aria-pressed", String(Number(button.dataset.frequency) === frequency));
  });
  refreshTone();
  invalidate();
}

function saveSettings() {
  updateControls();
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch { /* Режим приватності може заборонити збереження. */ }
}

function selectSource(source) {
  if (settings.source === source) return;
  stopTone();
  stopMicrophone();
  bins.fill(SPECTRUM_FLOOR);
  settings.source = source;
  saveSettings();
}

function setPaused(value) {
  paused = value;
  lastFrame = null;
  pressed("pause", value);
  el("pause").textContent = value ? "Продовжити" : "Пауза";
  invalidate();
}

function fullscreenButton() {
  const expanded = document.fullscreenElement === instrument || fallbackFullscreen;
  pressed("fullscreen", expanded);
  const label = expanded ? "Вийти з повного екрана" : "На весь екран";
  el("fullscreen").querySelector("span").textContent = expanded ? "Вийти" : label;
  el("fullscreen").setAttribute("aria-label", label);
  invalidate();
}

function setFallbackFullscreen(value) {
  fallbackFullscreen = value;
  instrument.classList.toggle("is-fullscreen", value);
  document.body.classList.toggle("has-fullscreen", value);
  document.querySelector(".masthead").inert = value;
  document.querySelector(".controls").inert = value;
  fullscreenButton();
}

async function toggleFullscreen() {
  if (fallbackFullscreen) {
    setFallbackFullscreen(false);
    return;
  }
  if (document.fullscreenElement === instrument) {
    await document.exitFullscreen().catch(fullscreenButton);
    return;
  }
  try {
    if (document.fullscreenEnabled && instrument.requestFullscreen) {
      await instrument.requestFullscreen();
      return;
    }
  } catch { /* На iPhone та в окремих вбудованих браузерах потрібне розгортання в межах вкладки. */ }
  setFallbackFullscreen(true);
}

function stopMedia() {
  if (camera) stopCamera();
  if (mic) stopMicrophone();
  stopTone();
  cancelAnimationFrame(frameHandle);
  frameHandle = 0;
  lastFrame = null;
}

settings = loadSettings();
el("tone-controls").addEventListener("input", () => {
  settings.frequency = el("frequency").valueAsNumber;
  settings.amplitude = el("amplitude").valueAsNumber;
  settings.shape = document.querySelector('input[name="shape"]:checked').value;
  settings.reference = el("reference").checked;
  saveSettings();
});
document.querySelectorAll("[data-frequency]").forEach((button) => {
  button.addEventListener("click", () => {
    settings.frequency = Number(button.dataset.frequency);
    el("frequency").value = settings.frequency;
    saveSettings();
  });
});
for (const [id, view] of [["view-2d", "2d"], ["view-3d", "3d"], ["spectrum", "spectrum"]]) {
  el(id).addEventListener("click", () => {
    settings.view = view;
    lastFrame = null;
    saveSettings();
  });
}
el("demo").addEventListener("click", () => stopCamera());
el("camera").addEventListener("click", startCamera);
el("source-tone").addEventListener("click", () => selectSource("tone"));
el("source-mic").addEventListener("click", () => selectSource("mic"));
el("sound").addEventListener("click", toggleTone);
el("mic").addEventListener("click", toggleMicrophone);
el("mic-calibrate").addEventListener("click", () => {
  if (!mic?.analyser) return;
  mic.gate = newMicrophoneGate();
  mic.active = false;
  lastMetrics = -Infinity;
  samples.fill(0);
  bins.fill(SPECTRUM_FLOOR);
  syncMicrophone(mic);
  setPaused(false);
});
el("pause").addEventListener("click", () => setPaused(!paused));
el("fullscreen").addEventListener("click", toggleFullscreen);
el("reset").addEventListener("click", () => {
  stopTone();
  stopMicrophone();
  settings = { ...DEFAULT_SETTINGS };
  elapsed = 0;
  setPaused(false);
  applySettings();
  saveSettings();
});
el("open-marker").addEventListener("click", () => el("marker-dialog").showModal());
el("open-help").addEventListener("click", () => el("help-dialog").showModal());
el("print-marker").addEventListener("click", () => window.print());
document.addEventListener("fullscreenchange", fullscreenButton);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && fallbackFullscreen) setFallbackFullscreen(false);
});
window.addEventListener("pagehide", stopMedia);
window.addEventListener("pageshow", invalidate);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopMedia();
  else invalidate();
});
reducedMotion.addEventListener("change", invalidate);
new ResizeObserver(invalidate).observe(stage);
applySettings();
