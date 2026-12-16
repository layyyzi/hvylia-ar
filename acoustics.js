"use strict";

const SOUND_SPEED = 343;
const MIC_WINDOW = 0.032;
const MIN_SPECTRUM_HZ = 40;
const SPECTRUM_FLOOR = -90;
const SPECTRUM_SIZE = 128;
const SPECTRUM_GAIN = 20 * Math.log10(2 / 0.42); // Однобічний спектр і поправка вікна Блекмана.
const DEFAULT_SETTINGS = Object.freeze({
  frequency: 440, amplitude: 65, shape: "sine", reference: false,
  source: "tone", view: "3d"
});

function sanitizeSettings(data) {
  const saved = data && typeof data === "object" ? data : {};
  const setting = (value, min, max, fallback) => Number.isFinite(value)
    ? Math.round(Math.min(max, Math.max(min, value))) : fallback;
  return {
    frequency: setting(saved.frequency, 110, 880, DEFAULT_SETTINGS.frequency),
    amplitude: setting(saved.amplitude, 0, 100, DEFAULT_SETTINGS.amplitude),
    shape: ["sine", "triangle", "square"].includes(saved.shape) ? saved.shape : DEFAULT_SETTINGS.shape,
    reference: saved.reference === true,
    source: saved.source === "mic" ? "mic" : DEFAULT_SETTINGS.source,
    view: ["2d", "3d", "spectrum"].includes(saved.view) ? saved.view : DEFAULT_SETTINGS.view
  };
}

function wavelength(frequency) {
  return SOUND_SPEED / frequency;
}

function measureAudio(samples, bins, sampleRate) {
  let sumSquares = 0;
  let peak = 0;
  for (const value of samples) {
    sumSquares += value * value;
    peak = Math.max(peak, Math.abs(value));
  }
  const rms = Math.sqrt(sumSquares / samples.length);
  const binWidth = sampleRate / samples.length;
  let strongest = 0;
  let frequency = null;
  if (bins && rms >= 0.002) {
    for (let i = Math.ceil(MIN_SPECTRUM_HZ / binWidth); i < bins.length; i++) {
      if (!strongest || bins[i] > bins[strongest]) strongest = i;
    }
    if (strongest && bins[strongest] > -85) {
      const left = bins[strongest - 1];
      const center = bins[strongest];
      const right = bins[strongest + 1];
      const curvature = left - 2 * center + right;
      const offset = Number.isFinite(curvature) && curvature < 0 ? 0.5 * (left - right) / curvature : 0;
      frequency = (strongest + Math.max(-0.5, Math.min(0.5, offset))) * binWidth;
    }
  }
  return { frequency, peak: Math.min(1, peak), level: 20 * Math.log10(rms) };
}

function captureWave(samples, sampleRate, output) {
  const length = Math.min(samples.length, Math.round(MIC_WINDOW * sampleRate));
  let start = samples.length - length;
  const earliest = Math.max(1, start - Math.round(0.008 * sampleRate));
  for (let i = start; i >= earliest; i--) {
    if (samples[i - 1] <= 0 && samples[i] > 0) {
      start = i - samples[i] / (samples[i] - samples[i - 1]);
      break;
    }
  }
  for (let i = 0; i < output.length; i++) {
    const position = start + i * (length - 1) / (output.length - 1);
    const left = Math.floor(position);
    const right = Math.min(left + 1, samples.length - 1);
    output[i] = samples[left] + (samples[right] - samples[left]) * (position - left);
  }
}

function smoothMicrophoneWave(visible, captured, seconds) {
  const amount = 1 - Math.exp(-seconds / 0.065);
  for (let i = 0; i < visible.length; i++) visible[i] += (captured[i] - visible[i]) * amount;
}

function newMicrophoneGate() {
  return { calibration: [], elapsed: 0, floor: 0, frames: 0, hold: 0 };
}

function updateMicrophoneGate(gate, rms, peak, seconds) {
  const dt = Math.min(seconds, 0.06);
  if (gate.calibration) {
    // Нульові буфери під час запуску пристрою не мають занижувати оцінку фону.
    if (rms >= 0.0007) gate.calibration.push(rms);
    gate.elapsed += dt;
    if (gate.elapsed < 1) return false;
    const levels = gate.calibration.sort((a, b) => a - b);
    const background = levels.length >= 8 ? levels[Math.floor(levels.length * 0.75)] : 0.0007;
    gate.floor = Math.min(0.03, Math.max(0.0007, background));
    gate.calibration = null;
  }
  const threshold = gate.floor * (gate.hold > 0 ? 1.25 : 1.7);
  gate.frames = rms > threshold ? Math.min(gate.frames + 1, 3) : 0;
  if (gate.frames >= 3 || peak >= Math.max(0.065, gate.floor * 6)) gate.hold = 0.13;
  else gate.hold = Math.max(0, gate.hold - dt);
  if (!gate.hold) {
    const rate = rms < gate.floor ? 0.45 : 2.5;
    gate.floor = Math.max(0.0007, Math.min(0.03, gate.floor + (rms - gate.floor) * (1 - Math.exp(-dt / rate))));
  }
  return gate.hold > 0;
}

function scaleMicrophoneWave(samples, previousPeak, seconds, gate) {
  let sum = 0;
  for (const value of samples) sum += value;
  const mean = sum / samples.length;
  let peak = 0;
  let sumSquares = 0;
  for (const value of samples) {
    const centered = value - mean;
    peak = Math.max(peak, Math.abs(centered));
    sumSquares += centered * centered;
  }
  const active = !gate || updateMicrophoneGate(gate, Math.sqrt(sumSquares / samples.length), peak, seconds);
  const heldPeak = Math.max(peak, previousPeak * Math.exp(-seconds / 0.35));
  if (!active) {
    samples.fill(0);
    return { peak: heldPeak, gain: 1, active };
  }
  const gain = peak < 0.0004 ? 1 : Math.max(1, Math.min(14, 0.55 / heldPeak));
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.max(-1, Math.min(1, (samples[i] - mean) * gain));
  }
  return { peak: heldPeak, gain, active };
}

function spectrumPosition(hz, maxHz) {
  return Math.log(hz / MIN_SPECTRUM_HZ) / Math.log(maxHz / MIN_SPECTRUM_HZ);
}

function spectrumIndex(hz, maxHz, length) {
  return Math.min(length - 1, Math.floor(spectrumPosition(hz, maxHz) * length));
}

function spectrumBands(binCount, sampleRate, bandCount) {
  const maxHz = sampleRate / 2;
  const step = maxHz / binCount;
  const bands = new Int16Array(binCount).fill(-1);
  for (let i = Math.ceil(MIN_SPECTRUM_HZ / step); i < binCount; i++) {
    bands[i] = spectrumIndex(i * step, maxHz, bandCount);
  }
  return bands;
}

function microphoneSpectrum(bins, bands, output) {
  output.fill(SPECTRUM_FLOOR);
  for (let i = 0; i < bins.length; i++) {
    const index = bands[i];
    if (index < 0) continue;
    output[index] = Math.max(output[index], bins[i] + SPECTRUM_GAIN);
  }
}

function toneSpectrum({ frequency, amplitude, shape }, maxHz, output) {
  output.fill(SPECTRUM_FLOOR);
  for (let harmonic = 1; frequency * harmonic < maxHz; harmonic += 2) {
    const level = shape === "square" ? 4 / (Math.PI * harmonic)
      : shape === "triangle" ? 8 / (Math.PI * Math.PI * harmonic ** 2) : 1;
    const index = spectrumIndex(frequency * harmonic, maxHz, output.length);
    output[index] = Math.max(output[index], 20 * Math.log10(amplitude * level));
    if (shape === "sine") break;
  }
}
