"use strict";

const TAU = 2 * Math.PI;
const TIME_WINDOW = 0.008;
const WAVE_HALF_WIDTH = 1.36;
const WAVE_CENTER = -0.54;
const MARKER_ID = 42;
const MARKER_DICTIONARY = "ARUCO_MIP_36h12";
const MARKER_LOST_AFTER = 360;
const MARKER_FADE_DURATION = 130;

function waveValue(shape, phase) {
  const sine = Math.sin(phase);
  if (shape === "triangle") return 2 * Math.asin(sine) / Math.PI;
  if (shape === "square") return sine >= 0 ? 1 : -1;
  return sine;
}

function demoProjection(width, height) {
  const compact = height < 210;
  const scale = Math.min(width / 4.35, (compact ? Math.max(0, height - 24) : height) / 2.36);
  return ([x, y, z]) => {
    const perspective = 4.8 / (4.8 + y * 0.67 + z * 0.27 - x * 0.11);
    return [
      width * 0.49 + (x + y * 0.55) * scale * perspective,
      height * (compact ? 0.56 : 0.62) + (x * 0.14 - y * 0.52 + z) * scale * perspective
    ];
  };
}

function estimateMarkerPose(estimator, corners, previous) {
  const pose = estimator.pose(corners);
  const shortestSide = Math.min(...corners.map((corner, i) => {
    const next = corners[(i + 1) % corners.length];
    return Math.hypot(next.x - corner.x, next.y - corner.y);
  }));
  // POSIT додає похибки чотирьох кутів. Допуск має зростати разом із розміром мітки в кадрі.
  const tolerance = Math.max(7, shortestSide * 0.12);
  const usable = (error, translation) => error >= 0 && error <= tolerance && translation?.[2] > 0;
  const best = usable(pose.bestError, pose.bestTranslation);
  const alternative = usable(pose.alternativeError, pose.alternativeTranslation);
  if (alternative && (!best || (previous && Math.abs(pose.bestError - pose.alternativeError) <= 3))) {
    // Майже однакові проєкції можуть дати два нахили. Зберігаємо той, що ближчий до попереднього.
    const closeness = (rotation) => rotation.flat().reduce((sum, value, i) =>
      sum + value * previous.bestRotation[Math.floor(i / 3)][i % 3], 0);
    if (!best || closeness(pose.alternativeRotation) > closeness(pose.bestRotation)) {
      return { bestRotation: pose.alternativeRotation, bestTranslation: pose.alternativeTranslation };
    }
  }
  return best ? pose : null;
}

function confirmMarker(previous, corners, timestamp) {
  const sides = corners.map((point, i) => {
    const next = corners[(i + 1) % corners.length];
    return Math.hypot(point.x - next.x, point.y - next.y);
  });
  if (Math.min(...sides) < 13) return null;
  const limit = Math.max(18, Math.max(...sides) * 0.65);
  const close = previous && timestamp - previous.timestamp <= 150 && corners.every((point, i) =>
    Math.hypot(point.x - previous.corners[i].x, point.y - previous.corners[i].y) <= limit);
  return { corners, timestamp, confirmed: Boolean(close) };
}

function rotationQuaternion([[a, b, c], [d, e, f], [g, h, i]]) {
  const trace = a + e + i;
  if (trace > 0) {
    const s = 2 * Math.sqrt(trace + 1);
    return [(h - f) / s, (c - g) / s, (d - b) / s, s / 4];
  }
  if (a >= e && a >= i) {
    const s = 2 * Math.sqrt(1 + a - e - i);
    return [s / 4, (b + d) / s, (c + g) / s, (h - f) / s];
  }
  if (e >= i) {
    const s = 2 * Math.sqrt(1 + e - a - i);
    return [(b + d) / s, s / 4, (f + h) / s, (c - g) / s];
  }
  const s = 2 * Math.sqrt(1 + i - a - e);
  return [(c + g) / s, (f + h) / s, s / 4, (d - b) / s];
}

function quaternionRotation([x, y, z, w]) {
  return [
    [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
    [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
    [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]
  ];
}

class MarkerTracker {
  constructor() {
    this.reset();
  }

  reset() {
    this.targetCorners = this.corners = null;
    this.targetPose = this.translation = this.rotation = this.targetRotation = null;
    this.seenAt = this.poseAt = this.renderedAt = -Infinity;
  }

  observe(corners, estimator, timestamp) {
    if (timestamp - this.seenAt >= MARKER_LOST_AFTER) this.reset();
    const pose = estimateMarkerPose(estimator, corners, this.targetPose);
    this.targetCorners = corners;
    this.seenAt = timestamp;
    if (pose) {
      this.targetPose = pose;
      this.targetRotation = rotationQuaternion(pose.bestRotation);
      this.poseAt = timestamp;
    }
  }

  sample(timestamp) {
    if (!this.targetCorners) return null;
    const age = timestamp - this.seenAt;
    if (age >= MARKER_LOST_AFTER) {
      this.reset();
      return null;
    }

    const dt = Math.min(timestamp - this.renderedAt, 50);
    this.renderedAt = timestamp;
    this.corners ??= this.targetCorners;
    const distance = Math.max(...this.targetCorners.map((point, i) =>
      Math.hypot(point.x - this.corners[i].x, point.y - this.corners[i].y)));
    // Малий рух фільтруємо сильніше. Великі зміщення мають швидко наздоганяти мітку.
    const movement = Math.max(0, Math.min(1, (distance - 3) / 26));
    const easing = 1 - Math.exp(-dt / (145 - 107 * movement));
    this.corners = this.targetCorners.map((point, i) => ({
      x: this.corners[i].x + (point.x - this.corners[i].x) * easing,
      y: this.corners[i].y + (point.y - this.corners[i].y) * easing
    }));

    const poseAge = timestamp - this.poseAt;
    let pose = null;
    if (this.targetPose && poseAge < MARKER_LOST_AFTER) {
      const target = this.targetPose.bestTranslation;
      this.translation ??= target;
      this.translation = this.translation.map((value, i) => value + (target[i] - value) * easing);
      this.rotation ??= this.targetRotation;
      // Кватерніони q і -q задають один поворот. Вибираємо короткий напрям інтерполяції.
      const dot = this.rotation.reduce((sum, value, i) => sum + value * this.targetRotation[i], 0);
      const turn = 1 - Math.exp(-dt / (170 - 110 * movement));
      const next = this.rotation.map((value, i) =>
        value + ((dot < 0 ? -1 : 1) * this.targetRotation[i] - value) * turn);
      const length = Math.hypot(...next);
      this.rotation = next.map((value) => value / length);
      pose = { bestRotation: quaternionRotation(this.rotation), bestTranslation: this.translation };
    } else {
      this.targetPose = this.translation = this.rotation = null;
    }
    const opacity = (elapsed) => Math.min(1, (MARKER_LOST_AFTER - elapsed) / MARKER_FADE_DURATION);
    return { corners: this.corners, pose, opacity: opacity(age), poseOpacity: pose ? opacity(poseAge) : 0 };
  }
}

function drawMarkerFrame(ctx, corners, imageWidth, imageHeight, frame) {
  const points = corners.map(({ x, y }) => ({
    x: frame.x + (x / imageWidth + 0.5) * frame.width,
    y: frame.y + (0.5 - y / imageHeight) * frame.height
  }));
  ctx.save();
  ctx.beginPath();
  const leg = 0.24;
  points.forEach((point, i) => {
    const before = points[(i + 3) % 4];
    const after = points[(i + 1) % 4];
    ctx.moveTo(point.x + (before.x - point.x) * leg, point.y + (before.y - point.y) * leg);
    ctx.lineTo(point.x, point.y);
    ctx.lineTo(point.x + (after.x - point.x) * leg, point.y + (after.y - point.y) * leg);
  });
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.lineWidth = 5;
  ctx.strokeStyle = "#102c28d9";
  ctx.stroke();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = "#e6f9a5";
  ctx.stroke();
  ctx.restore();
}

function cameraProjection(pose, focalLength, imageWidth, imageHeight, frame) {
  const rotation = pose.bestRotation;
  const translation = pose.bestTranslation;
  const scaleX = frame.width / imageWidth;
  const scaleY = frame.height / imageHeight;
  return ([x, y, z]) => {
    const cameraX = rotation[0][0] * x + rotation[0][1] * y + rotation[0][2] * z + translation[0];
    const cameraY = rotation[1][0] * x + rotation[1][1] * y + rotation[1][2] * z + translation[1];
    const depth = rotation[2][0] * x + rotation[2][1] * y + rotation[2][2] * z + translation[2];
    const perspective = focalLength / Math.max(depth, 0.01);
    return [
      frame.x + (imageWidth / 2 + cameraX * perspective) * scaleX,
      frame.y + (imageHeight / 2 - cameraY * perspective) * scaleY
    ];
  };
}

// Розмах хвилі спрямований уздовж мітки, а не вглиб кадру при фронтальному ракурсі.
function markerWaveProjection(project) {
  return ([x, y, z]) => project([x + y * 0.32, -z + y * 0.42 - 0.42, 0.5 + y * 0.7]);
}

function drawWaveScene(ctx, project, { frequency, amplitude, shape, reference }, elapsed, cameraMode, samples) {
  function trace(points) {
    ctx.beginPath();
    let first = true;
    for (const point of points) {
      const [x, y] = project(point);
      if (first) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      first = false;
    }
  }

  function line(points, color, width = 1) {
    trace(points);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  }

  const left = -WAVE_HALF_WIDTH;
  const right = WAVE_HALF_WIDTH;
  const front = -0.69;
  const back = 0.69;
  const base = [[left, back, 0], [left, front, 0], [right, front, 0], [right, back, 0]];
  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  trace(base);
  ctx.closePath();
  ctx.fillStyle = cameraMode ? "#113a31a0" : "#20433c";
  ctx.fill();
  ctx.strokeStyle = cameraMode ? "#dcf1c5a0" : "#80aa93";
  ctx.lineWidth = 1.2;
  ctx.stroke();

  for (let i = 1; i < 8; i++) {
    const x = left + i * (right - left) / 8;
    line([[x, front, 0], [x, back, 0]], "#b3d4bf57");
  }
  for (let i = 1; i < 6; i++) {
    const y = front + i * (back - front) / 6;
    line([[left, y, 0], [right, y, 0]], "#b3d4bf57");
  }

  ctx.setLineDash([4, 5]);
  line([[left, front, WAVE_CENTER], [right, front, WAVE_CENTER]], "#d5e7d678");
  line([[left, front, 0], [left, front, -1.02]], "#d5e7d678");
  ctx.setLineDash([]);

  function wave(y, hz, level, type, captured) {
    const points = [];
    const travel = elapsed * 0.0000016;
    const segments = captured ? captured.length - 1 : 192;
    for (let i = 0; i <= segments; i++) {
      const fraction = i / segments;
      const phase = TAU * hz * (fraction * TIME_WINDOW - travel);
      const z = WAVE_CENTER - 0.48 * (captured ? captured[i] : level * waveValue(type, phase));
      points.push([left + fraction * (right - left), y, z]);
    }
    return points;
  }

  const frontWave = wave(front, frequency, amplitude, shape, samples);
  const backWave = frontWave.map(([x, , z]) => [x, back, z]);
  trace(backWave.concat(frontWave.slice().reverse()));
  ctx.closePath();
  ctx.fillStyle = "#b5e77838";
  ctx.fill();
  for (let i = 0; i < frontWave.length; i += 8) {
    line([frontWave[i], backWave[i]], "#b6e3834d");
  }
  line(backWave, "#c3e8ad", 1.35);
  line(frontWave, "#426b3f", 5);
  line(frontWave, "#defa85", 2.7);

  if (reference) {
    ctx.setLineDash([6, 4]);
    line(wave(front, 440, 0.65, "sine"), "#a6dcec", 2);
    ctx.setLineDash([]);
  }

  if (!cameraMode) {
    ctx.fillStyle = "#d1e7da";
    ctx.font = "700 11px Manrope, sans-serif";
    ctx.textAlign = "center";
    for (let i = 0; i <= 4; i++) {
      const [x, y] = project([left + i * (right - left) / 4, front - 0.15, 0]);
      const milliseconds = i * (samples ? 8 : 2);
      ctx.fillText(i === 4 ? `${milliseconds} мс` : String(milliseconds), x, y + 10);
    }
  }
  ctx.restore();
}

function drawFlatPlot(ctx, project, { signal, elapsed, samples, bins, maxHz, cameraMode }) {
  function path(points) {
    ctx.beginPath();
    for (const [i, point] of points.entries()) {
      const [x, y] = project(point);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
  }
  function line(points, color, width = 1) {
    path(points);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  }
  function label(text, x, y, align = "center") {
    ctx.textAlign = align;
    ctx.fillText(text, x, y);
  }

  ctx.save();
  ctx.lineJoin = "round";
  path([[0, 0], [1, 0], [1, 1], [0, 1]]);
  ctx.closePath();
  ctx.fillStyle = cameraMode ? "#113a31cf" : "#20433c";
  ctx.fill();
  ctx.strokeStyle = "#80aa93";
  ctx.stroke();

  ctx.fillStyle = "#d1e7da";
  ctx.font = "700 11px Manrope, sans-serif";
  for (let i = 0; i <= 4; i++) {
    const fraction = i / 4;
    line([[0, fraction], [1, fraction]], "#b3d4bf57");
    if (!cameraMode) {
      const [x, y] = project([0, fraction]);
      label(bins ? `${Math.round(SPECTRUM_FLOOR * fraction)}` : `${1 - 2 * fraction}`, x - 7, y + 4, "right");
    }
  }

  const ticks = bins ? [100, 1000, 10000].filter((hz) => hz < maxHz) : [0, 0.25, 0.5, 0.75, 1];
  for (const tick of ticks) {
    const x = bins ? spectrumPosition(tick, maxHz) : tick;
    line([[x, 0], [x, 1]], "#b3d4bf57");
    if (!cameraMode) {
      const [left, bottom] = project([x, 1]);
      const name = bins ? (tick < 1000 ? `${tick} Гц` : `${tick / 1000} кГц`)
        : `${tick * (samples ? 32 : 8)}${tick === 1 ? " мс" : ""}`;
      label(name, left, bottom + 16);
    }
  }

  if (bins) {
    const [left, bottom] = project([0, 1]);
    const [right, edge] = project([1, 1]);
    const count = Math.max(1, Math.min(bins.length, Math.floor(Math.hypot(right - left, edge - bottom) / 3)));
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const end = Math.floor((i + 1) * bins.length / count);
      let peak = SPECTRUM_FLOOR;
      for (let j = Math.floor(i * bins.length / count); j < end; j++) peak = Math.max(peak, bins[j]);
      if (peak <= SPECTRUM_FLOOR) continue;
      const x = (i + 0.5) / count;
      ctx.moveTo(...project([x, 1]));
      ctx.lineTo(...project([x, Math.max(0, peak / SPECTRUM_FLOOR)]));
    }
    ctx.strokeStyle = "#defa85";
    ctx.lineWidth = cameraMode ? 1.4 : 2;
    ctx.stroke();
  } else {
    function trace(level, frequency, shape, captured) {
      const count = captured?.length || 193;
      return Array.from({ length: count }, (_, i) => {
        const x = i / (count - 1);
        const phase = TAU * frequency * (x * TIME_WINDOW - elapsed * 0.0000016);
        const amplitude = captured ? captured[i] : level * waveValue(shape, phase);
        return [x, (1 - Math.max(-1, Math.min(1, amplitude))) / 2];
      });
    }
    line(trace(signal.amplitude, signal.frequency, signal.shape, samples), "#defa85", 2.5);
    if (signal.reference) {
      ctx.setLineDash([6, 4]);
      line(trace(0.65, 440, "sine"), "#a6dcec", 1.8);
    }
  }
  ctx.restore();
}
