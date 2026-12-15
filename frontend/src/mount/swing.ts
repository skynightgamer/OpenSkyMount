// The swing zone on the preflight's Safety step: a pulse that rises over a dome as far as the payload reaches. Only
// the pulse is drawn. Built at radius 1 around the altitude axis; it turns red while E-STOP is active.
import * as THREE from "three";

const DEG = Math.PI / 180;
const WHITE = 0xffffff;
const RED = 0xff453a;
const PULSE_SECONDS = 4.5;
const STILL = 0.35; // where the pulse rests when motion is reduced

const VERTEX = `
  varying float vY;
  void main() {
    vY = position.y;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }`;

const FRAGMENT = `
  uniform vec3 uColor; uniform float uOpacity; uniform float uBoost; uniform float uScan;
  varying float vY;
  void main() {
    float d = uScan - vY;
    float band = d >= 0.0 ? exp(-d * 11.0) : exp(d * 90.0);
    float behind = gl_FrontFacing ? 1.0 : 0.45;
    float a = band * smoothstep(0.0, 0.12, uScan) * (1.0 - uScan) * 0.6 * behind;
    gl_FragColor = vec4(uColor, a * uBoost * uOpacity);
  }`;

export function buildSwingZone() {
  const material = new THREE.ShaderMaterial({
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
    uniforms: { uColor: { value: new THREE.Color(WHITE) }, uOpacity: { value: 0 }, uBoost: { value: 1 }, uScan: { value: STILL } },
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const dome = new THREE.Mesh(new THREE.SphereGeometry(1, 96, 48, 0, Math.PI * 2, 0, 90 * DEG), material);

  return {
    dome,
    setRadius(r: number) {
      dome.scale.setScalar(r);
    },
    setStopped(on: boolean) {
      material.uniforms.uColor.value.set(on ? RED : WHITE);
      material.uniforms.uBoost.value = on ? 1.7 : 1;
    },
    /** Call before each frame: copies the fade into the shader and moves the pulse (time < 0: it stays put). */
    sync(time: number) {
      material.uniforms.uOpacity.value = material.opacity;
      material.uniforms.uScan.value = time < 0 ? STILL : (time / PULSE_SECONDS) % 1;
    },
  };
}
