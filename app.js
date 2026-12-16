"use strict";

const el = (id) => document.getElementById(id);
const stage = el("stage");
const canvas = el("scene");
const ctx = canvas.getContext("2d");
const video = el("video");
const detector = new AR.Detector({ dictionaryName: MARKER_DICTIONARY, maxHammingDistance: 3 });
const tracking = new MarkerTracker();
const scan = document.createElement("canvas");
const scanCtx = scan.getContext("2d", { willReadFrequently: true });
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const formatter = new Intl.NumberFormat("uk", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signal = { frequency: 440, amplitude: 0.65, shape: "sine", reference: false };

let mode = "demo";
let stream;
let cameraRequest = 0;
let estimator;
let lastScan = -Infinity;
let audio;
let oscillator;
let gain;
let playing = false;
let audioRequest = 0;

function status(state, message) {
  const caption = el("scene-status");
  if (caption.dataset.state !== state || caption.textContent !== message) {
    caption.dataset.state = state;
    caption.textContent = message;
    el("target").hidden = state !== "searching";
  }
}

function setMode(nextMode) {
  mode = nextMode;
  stage.dataset.mode = nextMode;
  video.hidden = nextMode !== "camera";
  el("demo").setAttribute("aria-pressed", String(nextMode === "demo"));
  el("camera").setAttribute("aria-pressed", String(nextMode === "camera"));
}

function stopCamera(message) {
  cameraRequest++;
  stream?.getTracks().forEach((track) => track.stop());
  stream = null;
  video.srcObject = null;
  tracking.reset();
  lastScan = -Infinity;
  setMode("demo");
  if (message) status("error", message);
  else status("demo", "Демо працює без камери. Для AR перемкнись на камеру й наведи її на мітку.");
}

async function startCamera() {
  if (mode === "camera") return;
  if (!navigator.mediaDevices?.getUserMedia) {
    stopCamera("Камера потребує захищеної сторінки. Відкрий локальний HTML у Chrome або Edge чи скористайся HTTPS.");
    return;
  }
  const request = ++cameraRequest;
  setMode("camera");
  status("starting", "Дозволь доступ до камери у браузері.");
  try {
    const candidate = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } }
    });
    if (request !== cameraRequest) {
      candidate.getTracks().forEach((track) => track.stop());
      return;
    }
    stream = candidate;
    stream.getVideoTracks()[0].addEventListener("ended", () => {
      if (request === cameraRequest) stopCamera("Камеру від’єднано. Можна продовжити в демо.");
    });
    video.srcObject = stream;
    await video.play();
    if (request === cameraRequest) status("searching", "Наведи камеру на AR-мітку. Тримай у кадрі всі чотири кути.");
  } catch (error) {
    if (request !== cameraRequest) return;
    const messages = {
      NotAllowedError: "Доступ до камери відхилено. Дозволь його в браузері та натисни «Камера» ще раз.",
      NotFoundError: "Камеру не знайдено. Під’єднай вебкамеру або продовж у демо.",
      NotReadableError: "Камера недоступна. Закрий інші програми, які її використовують, і спробуй ще раз."
    };
    stopCamera(messages[error.name] || "Не вдалося ввімкнути камеру. Можна продовжити в демо.");
  }
}

function trackMarker(timestamp) {
  const scale = Math.min(1, 540 / Math.max(video.videoWidth, video.videoHeight));
  const width = Math.max(1, Math.round(video.videoWidth * scale));
  const height = Math.max(1, Math.round(video.videoHeight * scale));
  if (scan.width !== width || scan.height !== height || !estimator) {
    scan.width = width;
    scan.height = height;
    // Без калібрування камери оцінюємо фокусну відстань за розміром кадру.
    estimator = new POS.Posit(1, Math.max(width, height));
    tracking.reset();
  }

  scanCtx.drawImage(video, 0, 0, width, height);
  const markers = detector.detect(scanCtx.getImageData(0, 0, width, height));
  const marker = markers.find((candidate) => candidate.id === MARKER_ID);
  if (!marker) return;

  const corners = marker.corners.map(({ x, y }) => ({ x: x - width / 2, y: height / 2 - y }));
  tracking.observe(corners, estimator, timestamp);
}

function drawCamera(width, height, timestamp, elapsed) {
  const scale = Math.min(width / video.videoWidth, height / video.videoHeight);
  const frame = { width: video.videoWidth * scale, height: video.videoHeight * scale };
  frame.x = (width - frame.width) / 2;
  frame.y = (height - frame.height) / 2;
  if (timestamp - lastScan >= 45) {
    try {
      trackMarker(timestamp);
    } catch {
      stopCamera("Не вдалося обробити кадр камери. Спробуй увімкнути камеру ще раз.");
      return;
    }
    lastScan = timestamp;
  }
  const match = tracking.sample(timestamp);
  if (match) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(frame.x, frame.y, frame.width, frame.height);
    ctx.clip();
    if (match.pose) {
      status("locked", "Мітку розпізнано. Рухай камеру, щоб оглянути хвилю.");
      ctx.globalAlpha = Math.min(match.opacity, match.poseOpacity);
      const project = cameraProjection(match.pose, estimator.focalLength, scan.width, scan.height, frame);
      drawWaveScene(ctx, project, signal, elapsed, true);
    } else {
      status("seen", "Мітку видно. Трохи зміни кут камери, щоб з’явилася хвиля.");
    }
    ctx.globalAlpha = match.opacity;
    drawMarkerFrame(ctx, match.corners, scan.width, scan.height, frame);
    ctx.restore();
  } else {
    status("searching", "Наведи камеру на AR-мітку. Тримай у кадрі всі чотири кути.");
  }
}

function render(timestamp) {
  const width = stage.clientWidth;
  const height = stage.clientHeight;
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  const pixelWidth = Math.round(width * pixelRatio);
  const pixelHeight = Math.round(height * pixelRatio);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  const offset = reducedMotion.matches ? 0 : timestamp;
  if (mode === "demo") {
    const backdrop = ctx.createRadialGradient(width * 0.52, height * 0.48, 0, width * 0.52, height * 0.5, width * 0.67);
    backdrop.addColorStop(0, "#254a40");
    backdrop.addColorStop(1, "#102c28");
    ctx.fillStyle = backdrop;
    ctx.fillRect(0, 0, width, height);
    drawWaveScene(ctx, demoProjection(width, height), signal, offset, false);
  } else {
    ctx.clearRect(0, 0, width, height);
    if (video.readyState >= 2 && video.videoWidth > 0 && !video.paused) drawCamera(width, height, timestamp, offset);
  }
  requestAnimationFrame(render);
}

function refreshAudio() {
  if (!audio) return;
  if (oscillator.type !== signal.shape) oscillator.type = signal.shape;
  oscillator.frequency.setTargetAtTime(signal.frequency, audio.currentTime, 0.015);
  gain.gain.setTargetAtTime(playing ? signal.amplitude * 0.12 : 0, audio.currentTime, 0.015);
}

function setPlaying(value) {
  playing = value;
  el("sound").setAttribute("aria-pressed", String(playing));
  el("sound").querySelector("use").setAttribute("href", playing ? "#pause-icon" : "#play-icon");
  el("sound").querySelector("span").textContent = playing ? "Зупинити тон" : "Відтворити тон";
  refreshAudio();
}

async function toggleAudio() {
  if (playing) {
    setPlaying(false);
    return;
  }
  el("sound").disabled = true;
  el("audio-status").hidden = true;
  const request = ++audioRequest;
  try {
    if (!audio) {
      const Audio = window.AudioContext || window.webkitAudioContext;
      audio = new Audio();
      oscillator = audio.createOscillator();
      gain = audio.createGain();
      gain.gain.value = 0;
      oscillator.connect(gain).connect(audio.destination);
      oscillator.start();
    }
    if (audio.state !== "running") await audio.resume();
    if (request === audioRequest && !document.hidden) setPlaying(true);
  } catch {
    el("audio-status").textContent = "Не вдалося запустити звук. Візуалізація доступна.";
    el("audio-status").hidden = false;
  } finally {
    el("sound").disabled = false;
  }
}

function readControls() {
  signal.frequency = el("frequency").valueAsNumber;
  const amp = el("amplitude").valueAsNumber;
  signal.amplitude = amp / 100;
  signal.shape = document.querySelector('input[name="shape"]:checked').value;
  signal.reference = el("reference").checked;
  el("frequency-value").innerHTML = `${signal.frequency} <small>Гц</small>`;
  el("amplitude-value").innerHTML = `${amp} <small>%</small>`;
  el("period").innerHTML = `${formatter.format(1000 / signal.frequency)} <small>мс</small>`;
  el("frequency").setAttribute("aria-valuetext", `${signal.frequency} герц`);
  el("amplitude").setAttribute("aria-valuetext", `${amp} відсотків`);
  el("reference-legend").hidden = !signal.reference;
  document.querySelectorAll("[data-frequency]").forEach((button) => {
    button.setAttribute("aria-pressed", String(Number(button.dataset.frequency) === signal.frequency));
  });
  refreshAudio();
}

document.querySelector(".controls").addEventListener("input", readControls);
document.querySelectorAll("[data-frequency]").forEach((button) => {
  button.addEventListener("click", () => {
    el("frequency").value = button.dataset.frequency;
    readControls();
  });
});
el("demo").addEventListener("click", () => stopCamera());
el("camera").addEventListener("click", startCamera);
el("sound").addEventListener("click", toggleAudio);
el("open-marker").addEventListener("click", () => el("marker-dialog").showModal());
el("print-marker").addEventListener("click", () => window.print());
function stopMedia() {
  if (mode === "camera") stopCamera();
  audioRequest++;
  if (playing) setPlaying(false);
}
window.addEventListener("pagehide", stopMedia);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopMedia();
});
readControls();
requestAnimationFrame(render);
