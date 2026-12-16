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
const samples = new Float32Array(385);
const bins = new Float32Array(SPECTRUM_SIZE).fill(SPECTRUM_FLOOR);
const signal = {};
const microphoneTrace = { amplitude: 0, frequency: DEFAULT_SETTINGS.frequency, shape: "sine", reference: false };

let settings;
let paused = false;
let elapsed = 0;
let lastFrame = null;
let frameHandle = 0;
let backdrop;
let tone;
let mic;
let camera;
let estimator;
let candidate;
let lastScan = -Infinity;
let lastVideoTime = -1;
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
  stopTracks(current?.stream);
  video.pause();
  video.srcObject = null;
  video.hidden = true;
  tracking.reset();
  candidate = null;
  lastScan = -Infinity;
  lastVideoTime = -1;
  stage.dataset.mode = "demo";
  pressed("demo", true);
  pressed("camera", false);
  if (message) status("error", message);
  else status("demo", "Для AR увімкни камеру й наведи її на мітку.");
  invalidate();
}

async function startCamera() {
  if (camera) return;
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
        facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 },
        frameRate: { ideal: 30 }
      }
    });
    if (current !== camera) {
      stopTracks(stream);
      return;
    }
    current.stream = stream;
    stream.getVideoTracks()[0].addEventListener("ended", () => {
      if (current === camera) stopCamera("Камеру від’єднано. Натисни «Камера», щоб підключити її знову.");
    });
    video.srcObject = stream;
    await video.play();
    if (current !== camera) return;
    status("searching", "Пошук мітки. Тримай усі чотири кути в кадрі.");
    invalidate();
  } catch (error) {
    if (current === camera) stopCamera(mediaError(error, true));
  }
}

function trackMarker(timestamp) {
  const scale = Math.min(1, 600 / Math.max(video.videoWidth, video.videoHeight));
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
    drawWaveScene(ctx, project || demoProjection(width, height), trace, elapsed, cameraMode, captured);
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
  if (timestamp - lastScan >= 48 && video.currentTime !== lastVideoTime) {
    lastVideoTime = video.currentTime;
    lastScan = timestamp;
    try {
      trackMarker(timestamp);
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

function invalidate() {
  if (!frameHandle && !document.hidden) frameHandle = requestAnimationFrame(render);
}

function render(timestamp) {
  frameHandle = 0;
  const movingTone = !paused && settings.source === "tone" && settings.view !== "spectrum" && !reducedMotion.matches;
  if (movingTone && lastFrame !== null) elapsed += Math.min(timestamp - lastFrame, 50);
  lastFrame = movingTone ? timestamp : null;
  if (mic?.analyser && !paused) readMicrophone(timestamp);

  const width = stage.clientWidth;
  const height = stage.clientHeight;
  if (width && height) {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const pixelWidth = Math.round(width * ratio);
    const pixelHeight = Math.round(height * ratio);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
      backdrop = null;
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    if (camera) {
      ctx.clearRect(0, 0, width, height);
      if (video.readyState >= 2 && video.videoWidth && !video.paused) drawCamera(width, height, timestamp);
    } else {
      if (!backdrop) {
        backdrop = ctx.createRadialGradient(width * 0.52, height * 0.48, 0, width * 0.52, height * 0.5, width * 0.67);
        backdrop.addColorStop(0, "#254a40");
        backdrop.addColorStop(1, "#102c28");
      }
      ctx.fillStyle = backdrop;
      ctx.fillRect(0, 0, width, height);
      drawPlot(null, width, height, false);
    }
  }
  if (movingTone || camera?.stream || (!paused && mic?.analyser)) invalidate();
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
  closeAudio(current?.context);
  samples.fill(0);
  if (settings.source === "mic") bins.fill(SPECTRUM_FLOOR);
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
    track.addEventListener("ended", () => {
      if (mic === current) stopMicrophone("Мікрофон від’єднано. Перевір підключення й увімкни його ще раз.");
    });
    track.addEventListener("mute", () => {
      if (mic === current) micStatus("error", "Мікрофон тимчасово не передає звук. Якщо це не зникне, увімкни його ще раз.");
    });
    track.addEventListener("unmute", () => {
      if (mic === current) micStatus("active", "Мікрофон активний. Сигнал обробляється локально.");
    });
    await ready;
    if (mic !== current) return;
    current.input = current.context.createMediaStreamSource(stream);
    const analyser = current.context.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0.25;
    current.wave = new Float32Array(analyser.fftSize);
    current.fft = new Float32Array(analyser.frequencyBinCount);
    current.sampleRate = current.context.sampleRate;
    current.input.connect(analyser);
    current.analyser = analyser;
    el("mic").textContent = "Вимкнути мікрофон";
    micStatus("active", "Мікрофон активний. Сигнал обробляється локально.");
    invalidate();
  } catch (error) {
    if (mic === current) stopMicrophone(mediaError(error, false));
  }
}

function readMicrophone(timestamp) {
  if (timestamp - lastRead < 31) return;
  lastRead = timestamp;
  const { analyser, wave, fft, sampleRate } = mic;
  const updateMetrics = timestamp - lastMetrics >= 150;
  analyser.getFloatTimeDomainData(wave);
  analyser.getFloatFrequencyData(fft);
  captureWave(wave, sampleRate, samples);
  microphoneSpectrum(fft, sampleRate, bins);
  if (updateMetrics) {
    lastMetrics = timestamp;
    showMeasurements(measureAudio(wave, fft, sampleRate));
  }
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
  el("plot-label").textContent = spectrum ? (live ? "FFT" : "Гармоніки тону") : "Сигнал";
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
