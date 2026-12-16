/* Запуск перевірки: node check.cjs */
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { createContext, runInContext } = require("node:vm");

const context = createContext({ assert });
for (const file of ["vendor/cv.js", "vendor/aruco.js", "vendor/svd.js", "vendor/posit1.js", "scene.js"]) {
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

console.log("OK: мітка, поворот, прив’язка, порожній кадр і форми сигналу");
