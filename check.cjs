/* Запуск перевірки: node check.cjs */
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { createContext, runInContext } = require("node:vm");

const context = createContext({ assert });
for (const file of ["vendor/cv.js", "vendor/aruco.js", "vendor/svd.js", "vendor/posit1.js", "scene.js", "acoustics.js"]) {
  runInContext(readFileSync(join(__dirname, file), "utf8"), context);
}
context.markerFile = readFileSync(join(__dirname, "marker.svg"), "utf8").trim();

runInContext(`
  const detector = new AR.Detector({ dictionaryName: MARKER_DICTIONARY, maxHammingDistance: 3 });
  assert.equal(detector.dictionary.generateSVG(MARKER_ID), markerFile);
  const width = 320;
  const height = 240;
  const data = new Uint8ClampedArray(width * height * 4);
  const code = detector.dictionary.codeList[MARKER_ID];

  function paintMarker(turn, offsetX, yaw) {
    const depth = 3.4;
    const tx = offsetX * depth / width;
    const sin = Math.sin(yaw);
    const cos = Math.cos(yaw);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const rx = (x - width / 2) / width;
        const ry = (height / 2 - y) / width;
        const u = (rx * depth - tx) / (cos + rx * sin);
        const v = ry * (depth - sin * u);
        const localX = turn ? v : u;
        const localY = turn ? -u : v;
        const col = Math.floor((0.5 + localX) * 8);
        const row = Math.floor((0.5 - localY) * 8);
        let brightness = 224;
        if (col >= 0 && col < 8 && row >= 0 && row < 8) {
          const inCode = col > 0 && col < 7 && row > 0 && row < 7;
          brightness = inCode && code[(row - 1) * 6 + col - 1] === "1" ? 255 : 0;
        }
        const pixel = (y * width + x) * 4;
        data[pixel] = data[pixel + 1] = data[pixel + 2] = brightness;
        data[pixel + 3] = 255;
      }
    }
    const [marker] = detector.detect({ width, height, data });
    assert.equal(marker?.id, MARKER_ID, "Розпізнавання мітки");
    const estimator = new POS.Posit(1, width);
    const corners = marker.corners.map(({ x, y }) => ({ x: x - width / 2, y: height / 2 - y }));
    const pose = estimateMarkerPose(estimator, corners);
    assert.ok(pose, "Обчислення пози мітки");
    const project = cameraProjection(pose, width, width, height, { x: 0, y: 0, width, height });
    const [cx, cy] = project([0, 0, 0]);
    assert.ok(Math.abs(cx - width / 2 - offsetX) < 5 && Math.abs(cy - height / 2) < 5, "Прив'язка центру сцени");
  }

  paintMarker(false, 0, 0);
  paintMarker(true, 28, 0.45);
  paintMarker(false, -65, 0.68);
  const phoneCorners = [[68, 170], [251, 168], [243, 357], [62, 351]]
    .map(([x, y]) => ({ x: x - 152, y: 269 - y }));
  const phoneEstimator = new POS.Posit(1, 538);
  assert.ok(estimateMarkerPose(phoneEstimator, phoneCorners), "Поза мітки з кадру телефона");
  const drawnCorners = [];
  const noop = () => {};
  const canvas = { save: noop, beginPath: noop, moveTo: noop, stroke: noop, restore: noop,
    lineTo: (x, y) => drawnCorners.push([Number(x.toFixed(1)), Number(y.toFixed(1))]) };
  drawMarkerFrame(canvas, phoneCorners, 304, 538, { x: 24, y: 10, width: 152, height: 269 });
  assert.deepEqual(drawnCorners.filter((_, i) => i % 2 === 0),
    [[58, 95], [149.5, 94], [145.5, 188.5], [55, 185.5]], "Рамка збігається з кутами мітки");

  const flat = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const flipped = [[-1, 0, 0], [0, 1, 0], [0, 0, -1]];
  assert.equal(quaternionRotation(rotationQuaternion(flipped))[2][2], -1);
  const stablePose = { bestRotation: flat, bestTranslation: [0, 0, 3] };
  const ambiguous = { pose: () => ({ bestError: 2, bestRotation: flipped, bestTranslation: [0, 0, 3],
    alternativeError: 3, alternativeRotation: flat, alternativeTranslation: [0, 0, 3] }) };
  assert.equal(estimateMarkerPose(ambiguous, phoneCorners, stablePose).bestRotation, flat,
    "Майже однакові рішення POSIT не перевертають сцену");

  const origin = [{ x: -50, y: 50 }, { x: 50, y: 50 }, { x: 50, y: -50 }, { x: -50, y: -50 }];
  const shift = (x) => origin.map((point) => ({ x: point.x + x, y: point.y }));
  const first = confirmMarker(null, origin, 0);
  assert.equal(first.confirmed, false, "Один кадр ще не фіксує мітку");
  assert.equal(confirmMarker(first, shift(4), 48).confirmed, true);
  assert.equal(confirmMarker(first, shift(100), 48).confirmed, false, "Раптовий стрибок потребує другого кадру");
  assert.equal(confirmMarker(first, origin, 170).confirmed, false);
  assert.equal(confirmMarker(first, origin.map(({ x, y }) => ({ x: x / 10, y: y / 10 })), 48), null);
  const mockEstimator = { pose: (points) => ({ bestError: 0, bestRotation: flat,
    bestTranslation: [(points[0].x + 50) / 100, 0, 3] }) };
  const tracker = new MarkerTracker();
  tracker.observe(origin, mockEstimator, 0);
  tracker.sample(0);
  for (let i = 1; i <= 12; i++) {
    const time = i * 48;
    tracker.observe(shift(i % 2 === 0 ? -2 : 2), mockEstimator, time);
    let filtered;
    for (let j = 0; j < 3; j++) filtered = tracker.sample(time + j * 16);
    assert.ok(Math.abs(filtered.corners[0].x + 50) < 1, "Фільтр приглушує тремтіння рамки");
    assert.ok(Math.abs(filtered.pose.bestTranslation[0]) < 0.01, "Фільтр приглушує тремтіння хвилі");
  }
  tracker.observe(shift(55), mockEstimator, 624);
  const start = tracker.sample(624);
  assert.ok(start.corners[0].x < 0 && start.corners[0].x > -45, "Рамка наздоганяє рух без стрибка");
  let following;
  for (let time = 640; time <= 864; time += 16) {
    if (time % 48 === 0) tracker.observe(shift(55), mockEstimator, time);
    following = tracker.sample(time);
  }
  assert.ok(following.corners[0].x > 0, "Рамка встигає за переміщенням мітки");
  assert.ok(following.pose.bestTranslation[0] > 0.5, "Хвиля встигає за переміщенням мітки");
  assert.equal(tracker.sample(1000).opacity, 1, "Коротка втрата одного чи кількох кадрів не гасить сцену");
  assert.ok(tracker.sample(1152).opacity < 1, "При втраті мітки сцена поступово зникає");
  assert.equal(tracker.sample(1240), null, "Сцена не лишається в кадрі без мітки");
  tracker.observe(shift(-35), mockEstimator, 1280);
  assert.equal(tracker.sample(1280).corners[0].x, -85, "Після тривалої втрати рамка відразу на новій мітці");
  assert.deepEqual(detector.detect({ width, height, data: data.fill(255) }), []);
  assert.ok(Math.abs(waveValue("sine", Math.PI / 2) - 1) < 0.001);
  assert.ok(Math.abs(waveValue("triangle", Math.PI / 6) - 1 / 3) < 0.001);
  assert.equal(waveValue("square", Math.PI * 1.5), -1);
`, context);

runInContext(`
  assert.deepEqual(sanitizeSettings(null), DEFAULT_SETTINGS);
  const restored = sanitizeSettings({ frequency: 2000, amplitude: "33", shape: "other", reference: true,
    source: "mic", view: "spectrum", camera: true, playing: true });
  assert.deepEqual(restored, { frequency: 880, amplitude: 65, shape: "sine", reference: true,
    source: "mic", view: "spectrum" });
  assert.ok(Math.abs(wavelength(440) - 0.78) < 0.001);
  assert.equal(wavelength(220), 2 * wavelength(440));

  const wave = new Float32Array(4096);
  const fft = new Float32Array(2048).fill(-Infinity);
  const sampleRate = 48000;
  assert.deepEqual(measureAudio(wave, fft, sampleRate), { frequency: null, peak: 0, level: -Infinity });
  const captured = new Float32Array(385);
  captureWave(wave, sampleRate, captured);
  assert.ok(captured.every((sample) => sample === 0));
  wave[wave.length - 10] = 0.9;
  assert.ok(Math.abs(measureAudio(wave, fft, sampleRate).peak - 0.9) < 0.001, "Короткий імпульс дає піковий рівень");
  assert.equal(measureAudio(wave, fft, sampleRate).frequency, null);

  const hz = 440;
  const amplitude = 0.5;
  for (let i = 0; i < wave.length; i++) wave[i] = amplitude * Math.sin(TAU * hz * i / sampleRate);
  const peakBin = hz / (sampleRate / wave.length);
  const center = Math.round(peakBin);
  for (let i = center - 2; i <= center + 2; i++) fft[i] = -20 - 4 * (i - peakBin) ** 2;
  fft[1] = -1;
  const results = measureAudio(wave, fft, sampleRate);
  assert.ok(Math.abs(results.frequency - hz) < 0.01, "Інтерполяція піка та ігнорування частот нижче 40 Гц");
  assert.ok(Math.abs(results.peak - amplitude) < 0.001);
  assert.ok(Math.abs(results.level - 20 * Math.log10(amplitude / Math.sqrt(2))) < 0.1);
  captureWave(wave, sampleRate, captured);
  assert.ok(captured.every((value) => Math.abs(value) <= amplitude));
  assert.ok(Math.abs(captured[0]) < 0.00001, "Крива починається на перетині нуля");

  const visible = new Float32Array(2);
  const snapshot = Float32Array.of(0.5, -0.5);
  smoothMicrophoneWave(visible, snapshot, 0.033);
  assert.ok(visible[0] > 0.15 && visible[0] < 0.25, "Перший кадр робить лише частину переходу");
  assert.ok(Math.abs(visible[0] + visible[1]) < 0.001);
  for (let i = 0; i < 10; i++) smoothMicrophoneWave(visible, snapshot, 0.033);
  assert.ok(Math.abs(visible[0] - snapshot[0]) < 0.005, "Стабільна хвиля зберігає форму");
  smoothMicrophoneWave(visible, Float32Array.of(-0.5, 0.5), 0.033);
  assert.ok(visible[0] > 0.05 && visible[0] < 0.2, "Різка зміна згладжується між кадрами");

  const quiet = Float32Array.of(0.004, -0.004, 0.004, -0.004);
  const quietVisual = scaleMicrophoneWave(quiet, 0, 0.034);
  assert.equal(quietVisual.gain, 14);
  assert.ok(Math.max(...quiet) > 0.05, "Слабкий сигнал видно на графіку");
  const background = Float32Array.of(0.03, -0.03);
  scaleMicrophoneWave(background, 0, 0.034);
  assert.ok(Math.abs(Math.max(...background) - 0.42) < 0.001, "Пік 3% займає близько 42% шкали графіка");
  const voice = Float32Array.of(0.095, -0.095);
  scaleMicrophoneWave(voice, 0, 0.034);
  assert.ok(Math.abs(Math.max(...voice) - 0.55) < 0.001, "Підсилений голос має помірніший розмах");
  const silence = new Float32Array(4);
  assert.equal(scaleMicrophoneWave(silence, quietVisual.peak, 0.034).gain, 1);
  assert.ok(silence.every((value) => value === 0));
  const loud = Float32Array.of(-1, 1);
  assert.equal(scaleMicrophoneWave(loud, quietVisual.peak, 0.034).gain, 1);
  assert.deepEqual([...loud], [-1, 1]);

  const gate = newMicrophoneGate();
  const frame = (rms, peak = rms * 2) => updateMicrophoneGate(gate, rms, peak, 0.032);
  for (let i = 0; i < 15; i++) assert.equal(frame(0), false, "Нульові буфери під час запуску");
  for (let i = 0; i < 28; i++) assert.equal(frame(0.01, 0.035), false);
  assert.equal(gate.calibration, null);
  assert.ok(Math.abs(gate.floor - 0.01) < 0.001, "Запам'ятовується типовий фон близько −40 дБFS");
  const ambient = Float32Array.of(0.009, -0.009, 0.011, -0.011);
  assert.equal(scaleMicrophoneWave(ambient, 0, 0.032, gate).active, false);
  assert.deepEqual([...ambient], [0, 0, 0, 0]);
  assert.equal(frame(0.025, 0.04), false, "Один короткий сплеск фону не відкриває графік");
  assert.equal(frame(0.025, 0.04), false);
  assert.equal(frame(0.025, 0.04), true, "Три кадри голосу відкривають графік");
  assert.equal(frame(0.01), true, "Коротка пауза в голосі не смикає лінію");
  for (let i = 0; i < 5; i++) frame(0.01);
  assert.equal(frame(0.01, 0.035), false, "Графік знову рівний під час мовчання");
  assert.equal(frame(0.01, 0.11), true, "Короткий гучний імпульс відкриває графік одразу");
  for (let i = 0; i < 50; i++) frame(0.0008);
  assert.equal(frame(0.004, 0.006), false);
  assert.equal(frame(0.004, 0.006), false);
  assert.equal(frame(0.004, 0.006), true, "Після тихішого фону графік реагує на слабший сигнал");
  assert.equal(measureAudio(wave, null, sampleRate).frequency, null, "Без активного сигналу домінантну частоту не показуємо");

  const frontFacing = { bestRotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], bestTranslation: [0, 0, 3] };
  const projected = markerWaveProjection(cameraProjection(frontFacing, 240, 240, 320, { x: 0, y: 0, width: 240, height: 320 }));
  assert.ok(Math.abs(projected([0, 0, -1])[1] - projected([0, 0, 0])[1]) > 50,
    "Фронтальний ракурс мітки зберігає вертикальний розмах хвилі");

  const bins = new Float32Array(SPECTRUM_SIZE);
  const maxHz = sampleRate / 2;
  microphoneSpectrum(fft, spectrumBands(fft.length, sampleRate, bins.length), bins);
  assert.ok(bins[spectrumIndex(center * sampleRate / wave.length, maxHz, bins.length)] > -8);
  const fundamental = spectrumIndex(hz, maxHz, bins.length);
  const third = spectrumIndex(hz * 3, maxHz, bins.length);
  toneSpectrum({ frequency: hz, amplitude, shape: "sine" }, maxHz, bins);
  assert.ok(Math.abs(bins[fundamental] - 20 * Math.log10(amplitude)) < 0.01);
  assert.equal(bins.filter((value) => value > SPECTRUM_FLOOR).length, 1);
  toneSpectrum({ frequency: hz, amplitude, shape: "triangle" }, maxHz, bins);
  const triangleThird = bins[third];
  toneSpectrum({ frequency: hz, amplitude, shape: "square" }, maxHz, bins);
  assert.ok(bins[third] > triangleThird && bins[third] < bins[fundamental]);
  toneSpectrum({ frequency: hz, amplitude: 0, shape: "square" }, maxHz, bins);
  assert.ok(bins.every((value) => value === SPECTRUM_FLOOR));
`, context);

console.log("OK: AR-мітка і стабілізація, форми хвиль, налаштування, довжина хвилі, FFT та рівні сигналу");
