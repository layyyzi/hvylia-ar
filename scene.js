"use strict";

const TAU = 2 * Math.PI;
const TIME_WINDOW = 0.008;
const WAVE_HALF_WIDTH = 1.36;
const WAVE_CENTER = -0.54;
const MARKER_ID = 42;
const MARKER_DICTIONARY = "ARUCO_MIP_36h12";

function waveValue(shape, phase) {
  const sine = Math.sin(phase);
  if (shape === "triangle") return 2 * Math.asin(sine) / Math.PI;
  if (shape === "square") return sine >= 0 ? 1 : -1;
  return sine;
}

function demoProjection(width, height) {
  const scale = Math.min(width / 4.35, height / 2.36);
  return ([x, y, z]) => {
    const perspective = 4.8 / (4.8 + y * 0.67 + z * 0.27 - x * 0.11);
    return [
      width * 0.49 + (x + y * 0.55) * scale * perspective,
      height * 0.62 + (x * 0.14 - y * 0.52 + z) * scale * perspective
    ];
  };
}

function estimateMarkerPose(estimator, corners) {
  const pose = estimator.pose(corners);
  const shortestSide = Math.min(...corners.map((corner, i) => {
    const next = corners[(i + 1) % corners.length];
    return Math.hypot(next.x - corner.x, next.y - corner.y);
  }));
  // POSIT додає похибки чотирьох кутів. Допуск має зростати разом із розміром мітки в кадрі.
  const tolerance = Math.max(7, shortestSide * 0.12);
  return pose.bestError >= 0 && pose.bestError <= tolerance && pose.bestTranslation[2] > 0 ? pose : null;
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

function drawWaveScene(ctx, project, { frequency, amplitude, shape, reference }, elapsed, cameraMode) {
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

  function wave(y, hz, level, type) {
    const points = [];
    const travel = elapsed * 0.0000016;
    for (let i = 0; i <= 192; i++) {
      const fraction = i / 192;
      const phase = TAU * hz * (fraction * TIME_WINDOW - travel);
      const z = WAVE_CENTER - 0.48 * level * waveValue(type, phase);
      points.push([left + fraction * (right - left), y, z]);
    }
    return points;
  }

  const frontWave = wave(front, frequency, amplitude, shape);
  const backWave = wave(back, frequency, amplitude, shape);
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
      ctx.fillText(i === 4 ? "8 мс" : String(i * 2), x, y + 10);
    }
  }
  ctx.restore();
}
