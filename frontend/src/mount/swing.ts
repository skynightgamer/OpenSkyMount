// A pulse that rises over the swing dome on the preflight's Safety step. Built at radius 1 around the altitude axis,
// to sit inside the dome's group; it turns red while E-STOP is active and is not drawn when motion is reduced.
import * as THREE from "three";

const WHITE = 0xffffff;
const RED = 0xff453a;
const PULSE_SECONDS = 4.5;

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

export function buildSwingPulse() {
  const material = new THREE.ShaderMaterial({
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
    uniforms: { uColor: { value: new THREE.Color(WHITE) }, uOpacity: { value: 0 }, uBoost: { value: 1 }, uScan: { value: 0 } },
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 96, 48, 0, Math.PI * 2, 0, Math.PI / 2), material);

  return {
    mesh,
    setStopped(on: boolean) {
      material.uniforms.uColor.value.set(on ? RED : WHITE);
      material.uniforms.uBoost.value = on ? 1.7 : 1;
    },
    /** Call before each frame: copies the fade into the shader and moves the pulse (time < 0: no pulse). */
    sync(time: number) {
      material.uniforms.uOpacity.value = material.opacity;
      material.uniforms.uScan.value = time < 0 ? 0 : (time / PULSE_SECONDS) % 1;
    },
  };
}
