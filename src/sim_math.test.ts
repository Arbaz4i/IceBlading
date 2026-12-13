import test from 'node:test';
import assert from 'node:assert/strict';
import { microRelief, ridgeSharpen, decodeMedDem } from './terrain_data.js';
import { LIGHTING_PRESETS, sunDirFromPreset } from './lighting_presets.js';
import { wrapAngle, computeFallAngleDeg, evaluateAirLanding } from './physics.js';
import { evalSkiHalfWidth, evalRockerY } from './ski_rig.js';

test('microRelief and ridgeSharpen behave deterministically and respect slope thresholds', () => {
  const a1 = microRelief(123.4, -567.8, 0.45, 0.8);
  const a2 = microRelief(123.4, -567.8, 0.45, 0.8);
  assert.equal(a1, a2);
  assert.ok(Number.isFinite(a1));

  assert.equal(ridgeSharpen(100, 200, 0.0), 0);
  assert.equal(ridgeSharpen(100, 200, 0.72), 0);
  const steep = ridgeSharpen(100, 200, 1.4);
  assert.ok(steep >= -2.25 && steep <= 2.25);
});

test('decodeMedDem reconstructs 16-bit heights, escapes, AO, and clamps out-of-range values', () => {
  // 2x2 grid: raw quantized heights before *step: [10, 12, 15, 300]
  // i=0: pred=0, val=+10 (res=138)
  // i=1: pred=10, val=+2 (res=130)
  // i=2: pred=10, val=+5 (res=133)
  // i=3: left=15, up=12, ul=10 -> ul <= min(left, up) so MED pred = max(left, up) = 15; escape 285 -> hq=300
  const w = 2;
  const h = 2;
  const resRGBA = new Uint8Array(w * h * 4);
  const aoRGBA = new Uint8Array(w * h * 4);
  const residuals = [10, 2, 5, 0];
  for (let i = 0; i < 4; i++) {
    resRGBA[i * 4] = 128 + residuals[i];
    aoRGBA[i * 4] = 40 + i * 15;
  }
  const step = 200; // 300 * 200 = 60000 (< 65535)
  const decoded = decodeMedDem(resRGBA, aoRGBA, w, h, step, [3, 285]);
  assert.equal(decoded.width, 2);
  assert.equal(decoded.height, 2);
  const expected = [2000, 2400, 3000, 60000];
  for (let i = 0; i < 4; i++) {
    const k = i * 4;
    const val = (decoded.data[k] << 8) | decoded.data[k + 1];
    assert.equal(val, expected[i]);
    assert.equal(decoded.data[k + 2], 40 + i * 15);
    assert.equal(decoded.data[k + 3], 255);
  }

  // Test clamping at 0 and 65535
  const clampRes = new Uint8Array(8);
  clampRes[0] = 128 - 5; // hq = -5 -> clamp to 0
  clampRes[4] = 128 + 100; // hq = 95
  const clamped = decodeMedDem(clampRes, new Uint8Array(8), 2, 1, 1000, []);
  assert.equal((clamped.data[0] << 8) | clamped.data[1], 0);
  assert.equal((clamped.data[4] << 8) | clamped.data[5], 65535);
});

test('sunDirFromPreset produces normalized sun vectors matching azimuth quadrants', () => {
  for (const preset of LIGHTING_PRESETS) {
    const v = sunDirFromPreset(preset);
    assert.ok(Math.abs(v.length() - 1) < 1e-6, `${preset.id} sun vector should be normalized`);
    assert.ok(v.y > 0, `${preset.id} sun should be above horizon`);
  }
  const morning = LIGHTING_PRESETS.find((p) => p.id === 'morning');
  const alpenglow = LIGHTING_PRESETS.find((p) => p.id === 'alpenglow');
  assert.ok(morning && alpenglow);
  assert.ok(sunDirFromPreset(morning).x > 0, 'morning sun should shine from East (+X)');
  assert.ok(sunDirFromPreset(alpenglow).x < 0, 'alpenglow sun should shine from West (-X)');
});

test('wrapAngle and computeFallAngleDeg map bearings accurately', () => {
  assert.ok(Math.abs(wrapAngle(Math.PI * 3) - Math.PI) < 1e-6);
  assert.ok(Math.abs(wrapAngle(-Math.PI * 2.5) - (-Math.PI * 0.5)) < 1e-6);
  assert.equal(computeFallAngleDeg(0.01, 0.01, 1.2), 0);
  assert.ok(Math.abs(computeFallAngleDeg(0, 1, 0)) < 1e-6);
  assert.ok(Math.abs(computeFallAngleDeg(-1, 0, 0) - 90) < 1e-4);
  assert.ok(Math.abs(computeFallAngleDeg(1, 0, 0) - (-90)) < 1e-4);
});

test('evaluateAirLanding classifies stomped, sketchy, switch, and wipeout landings', () => {
  const clean = evaluateAirLanding({
    tiltErrDeg: 8,
    impactNormalSpeed: 10,
    crossErrDeg: 10,
    upAlign: 0.95,
    hSpd: 18,
    bigAir: false,
    surfaceId: 'powder',
    signedTravelDot: 0.92,
  });
  assert.equal(clean.crashed, false);
  assert.equal(clean.sketchy, false);
  assert.equal(clean.landedSwitch, false);

  const switchLand = evaluateAirLanding({
    tiltErrDeg: 10,
    impactNormalSpeed: 11,
    crossErrDeg: 8,
    upAlign: 0.95,
    hSpd: 16,
    bigAir: false,
    surfaceId: 'powder',
    signedTravelDot: -0.9,
  });
  assert.equal(switchLand.crashed, false);
  assert.equal(switchLand.landedSwitch, true);

  const sketchy = evaluateAirLanding({
    tiltErrDeg: 45,
    impactNormalSpeed: 11,
    crossErrDeg: 15,
    upAlign: 0.72,
    hSpd: 15,
    bigAir: false,
    surfaceId: 'powder',
    signedTravelDot: 0.9,
  });
  assert.equal(sketchy.crashed, false);
  assert.equal(sketchy.sketchy, true);

  const flatCrash = evaluateAirLanding({
    tiltErrDeg: 12,
    impactNormalSpeed: 15,
    crossErrDeg: 10,
    upAlign: 0.9,
    hSpd: 15,
    bigAir: false,
    surfaceId: 'ice',
    signedTravelDot: 0.9,
  });
  assert.equal(flatCrash.crashed, true);
  assert.match(flatCrash.reason, /FLAT IMPACT/);

  const edgeCrash = evaluateAirLanding({
    tiltErrDeg: 12,
    impactNormalSpeed: 9,
    crossErrDeg: 75,
    upAlign: 0.9,
    hSpd: 16,
    bigAir: true,
    surfaceId: 'powder',
    signedTravelDot: 0.9,
  });
  assert.equal(edgeCrash.crashed, true);
  assert.match(edgeCrash.reason, /CAUGHT EDGE/);
});

test('evalSkiHalfWidth and evalRockerY define a valid tapered twin-tip freeride profile', () => {
  const waist = evalSkiHalfWidth(0.44);
  const tipShoulder = evalSkiHalfWidth(0.84);
  const tailShoulder = evalSkiHalfWidth(0.14);
  assert.ok(tipShoulder > waist, 'shovel should be wider than waist');
  assert.ok(tailShoulder > waist, 'tail should be wider than waist');
  assert.ok(evalSkiHalfWidth(0) < tailShoulder && evalSkiHalfWidth(0) >= 0.015, 'tail spoon should taper cleanly');
  assert.ok(evalSkiHalfWidth(1) < tipShoulder && evalSkiHalfWidth(1) >= 0.015, 'nose spoon should taper cleanly');
  assert.ok(evalRockerY(1.0) > evalRockerY(0.0), 'early-rise tip rocker should exceed tail rocker');
  assert.ok(evalRockerY(0.5) > 0 && evalRockerY(0.5) < 0.02, 'subtle underfoot camber');
});
