/**
 * speech-engine/silence.js — the ONE silence threshold and RMS helper.
 *
 * The WebSocket transport's VAD floor and the drivers' silence gate must agree:
 * if the transport calls a frame "silence" while a driver evaluates the same
 * audio against a lower floor, quiet rooms get transcribed (and hallucinated)
 * instead of dropped. One exported constant and one RMS function keep them
 * aligned.
 */

/** RMS (0..1 of full scale) at or above which audio counts as speech. */
export const SILENCE_RMS_FLOOR = 0.01;

/** 44-byte canonical WAV header length used by framesToWav(). */
export const WAV_HEADER_BYTES = 44;

/** RMS of an Int16-LE PCM payload, normalized to 0..1. Never logged. */
export function rmsOfPcm(pcm) {
  const samples = Math.floor(pcm.length / 2);
  if (samples === 0) return 0;
  let energy = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const value = pcm.readInt16LE(i) / 32768;
    energy += value * value;
  }
  return Math.sqrt(energy / samples);
}

/** Is this buffered WAV effectively silence? */
export function wavIsSilent(wav, floor = SILENCE_RMS_FLOOR) {
  return rmsOfPcm(wav.subarray(WAV_HEADER_BYTES)) < floor;
}
