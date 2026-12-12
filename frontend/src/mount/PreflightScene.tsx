// The 3D stage of the preflight check (D61). The mount from the 3D view, live (it follows the telemetry like
// MountView), under the real stars of the site, with the camera flying to a shot per step (choreo.ts): a fly-in to
// the mount on Connect, a close-up with the swing zone on Safety, a zoom out to the Earth with the site pinned on
// Site & time (globe.ts) and back down onto the level plane and the home direction, the test-move arrows and the
// range stops (which can be clicked to send the mount there), the stars used for the alignment, and a slow orbit at
// the end. The person can drag and zoom at any time; the next step flies on from wherever the camera is.
import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { Starfield } from "../components/Welcome";
import { loadCatalog } from "../sky/SkyMap";
import { advanceMatrix, mulMV, type Mat3, type Vec3 } from "../sky/projection";
import { getState, simNow, useStore } from "../store";
import { ALT_HIGH, DUR, INTRO, SHOTS, TOP_DOWN, alignShot, clamp01, easeInOut, orbitLerp, toGlobeAt, toGroundAt, type Shot, type Vec } from "./choreo";
import { buildGlobe, geoToVec } from "./globe";
import { PIVOT_HEIGHT, buildMountRig, buildPayload, disposeTree, enableShadows, groundTexture, materials } from "./MountView";

const DEG = Math.PI / 180;
const RED = 0xff453a;
const STOP_R = 1.15; // distance of the range stop rings from the altitude axis (m)

export interface RangeStop {
  id: string;
  label: string;
  alt: number;
  az: number;
}

export interface PreflightSceneProps {
  /** Id of the step on screen (see SHOTS). */
  step: string;
  /** The preflight's ticks (moved-alt, moved-az, stop-<id>, ...). */
  marks: Record<string, boolean>;
  /** Fixed positions of the range and cable run, drawn as rings in the sky on the Test moves step. */
  stops: RangeStop[];
  canPickStop: boolean;
  /** A range stop ring was clicked. */
  onPickStop: (id: string) => void;
  alignmentStar: { id: string; name: string; alt: number; az: number } | null;
}

/** Direction of an altitude and azimuth in the ground frame (+x east, +y up, -z north). */
function dir(alt: number, az: number): THREE.Vector3 {
  const a = alt * DEG;
  const z = az * DEG;
  return new THREE.Vector3(Math.cos(a) * Math.sin(z), Math.sin(a), -Math.cos(a) * Math.cos(z));
}

function polyline(pts: THREE.Vector3[], mat: THREE.LineBasicMaterial | THREE.LineDashedMaterial): THREE.Line {
  const l = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), mat);
  if (mat instanceof THREE.LineDashedMaterial) l.computeLineDistances();
  return l;
}

function arrowHead(at: THREE.Vector3, toward: THREE.Vector3, mat: THREE.Material, size = 0.028): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.ConeGeometry(size, size * 2.6, 20), mat);
  m.position.copy(at);
  m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), toward.clone().normalize());
  return m;
}

function ringTexture(done: boolean): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const g = c.getContext("2d")!;
  g.lineWidth = 7;
  g.strokeStyle = "#fff";
  g.beginPath();
  g.arc(64, 64, 54, 0, Math.PI * 2);
  g.stroke();
  g.fillStyle = done ? "#fff" : "rgba(255,255,255,0.16)";
  g.beginPath();
  g.arc(64, 64, done ? 42 : 46, 0, Math.PI * 2);
  g.fill();
  if (done) {
    g.strokeStyle = "#000";
    g.lineWidth = 9;
    g.lineCap = "round";
    g.lineJoin = "round";
    g.beginPath();
    g.moveTo(45, 66);
    g.lineTo(58, 79);
    g.lineTo(84, 51);
    g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

type FadeMat = THREE.Material & { opacity: number };
interface Overlay {
  objs: THREE.Object3D[];
  steps: string[];
  when?: () => boolean;
  v: number;
  mats: { m: FadeMat; base: number }[];
}
interface Tag {
  el: HTMLDivElement;
  pos: () => THREE.Vector3 | null;
  vis: () => number;
  globe?: boolean;
}

export default function PreflightScene(props: PreflightSceneProps) {
  const { step, alignmentStar } = props;
  const wrapRef = useRef<HTMLDivElement>(null);
  const live = useRef(props);
  live.current = props;
  const focusStarId = step === "align" ? alignmentStar?.id : null;
  const api = useRef<{ go: (s: string) => void; setSite: (lat: number, lon: number, name: string) => void; setPayload: (shape: string) => void } | null>(null);
  const [failed, setFailed] = useState(false);
  const site = useStore((s) => s.config?.config.observer);
  const payloadShape = useStore((s) => {
    const c = s.config;
    return c ? c.payloads[c.config.payload]?.shape ?? "phone" : "phone";
  });

  useEffect(() => {
    const wrap = wrapRef.current!;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true });
    } catch {
      setFailed(true);
      return;
    }
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const speed = reduced ? 0.12 : 1; // reduced motion: the same moves, over in a fraction of the time
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.autoClear = false;
    renderer.setClearColor(0x000000, 1);
    const canvas = renderer.domElement;
    canvas.className = "tour-canvas";
    canvas.setAttribute("aria-hidden", "true");
    wrap.prepend(canvas);
    const tagLayer = wrap.querySelector<HTMLDivElement>(".tour-tags")!;

    // ------------------------------------------------------------ ground scene
    const scene = new THREE.Scene();
    scene.fog = new THREE.Fog(0x16171a, 9, 42); // far ground fades into the glow along the horizon
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    scene.environmentIntensity = 0.42;
    const cam = new THREE.PerspectiveCamera(35, 1, 0.02, 200);
    cam.position.set(...INTRO.pos);
    cam.lookAt(...INTRO.target);
    const controls = new OrbitControls(cam, canvas);
    controls.target.set(...INTRO.target);
    controls.enableDamping = true;
    controls.enablePan = false;
    controls.minDistance = 0.35;
    controls.maxDistance = 9;
    controls.enabled = false;

    scene.add(new THREE.HemisphereLight(0xcfd8ea, 0x101010, 0.42));
    const key = new THREE.DirectionalLight(0xf2f5ff, 2.1);
    key.position.set(1.6, 3.2, 1.4);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    Object.assign(key.shadow.camera, { left: -1.2, right: 1.2, top: 1.4, bottom: -0.6, near: 0.5, far: 8 });
    key.shadow.bias = -0.0004;
    key.shadow.normalBias = 0.01;
    key.shadow.camera.updateProjectionMatrix();
    scene.add(key);
    const rim = new THREE.DirectionalLight(0xffffff, 0.7);
    rim.position.set(-2, 1.4, -2);
    scene.add(rim);

    const ground = new THREE.Mesh(new THREE.CircleGeometry(3, 96), new THREE.MeshStandardMaterial({ map: groundTexture(), roughness: 1 }));
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    scene.add(ground);
    const field = new THREE.Mesh(new THREE.RingGeometry(2.995, 80, 96, 1), new THREE.MeshStandardMaterial({ color: 0x0b0b0c, roughness: 1 }));
    field.rotation.x = -Math.PI / 2;
    field.position.y = -0.002;
    scene.add(field);
    // Night sky: a faint glow along the horizon, black at the zenith.
    const dome = new THREE.Mesh(
      new THREE.SphereGeometry(90, 48, 24),
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        depthWrite: false,
        vertexShader: "varying vec3 vD; void main() { vD = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
        fragmentShader: "varying vec3 vD; void main() { float h = max(vD.y, 0.0); gl_FragColor = vec4(mix(vec3(0.06, 0.063, 0.072), vec3(0.0), pow(smoothstep(0.0, 0.55, h), 0.55)), 1.0); }",
      }),
    );
    dome.renderOrder = -2;
    scene.add(dome);

    // Real stars at the site and simulation time (the sky map's catalogue and Earth-rotation matrix).
    const starGeo = new THREE.BufferGeometry();
    const stars = new THREE.Points(
      starGeo,
      new THREE.ShaderMaterial({
        uniforms: { uPr: { value: renderer.getPixelRatio() } },
        transparent: true,
        depthWrite: false,
        vertexShader: `attribute float mag; uniform float uPr; varying float vA;
          void main() { vA = clamp(1.3 - mag * 0.16, 0.32, 1.0); gl_PointSize = clamp(5.2 - 0.7 * mag, 1.4, 5.2) * uPr; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
        fragmentShader: `varying float vA; void main() { float r = length(gl_PointCoord - 0.5); if (r > 0.5) discard; gl_FragColor = vec4(vec3(1.0), vA * smoothstep(0.5, 0.15, r)); }`,
      }),
    );
    stars.renderOrder = -1;
    stars.frustumCulled = false;
    scene.add(stars);
    const named: { name: string; v: THREE.Vector3; mag: number }[] = [];
    let starsAt = -Infinity;
    const loadStars = async () => {
      starsAt = simNow();
      try {
        const [cat, fr] = await Promise.all([loadCatalog(), fetch(`/api/sky?t=${simNow()}`).then((r) => (r.ok ? (r.json() as Promise<{ time: number; matrix: Mat3 }>) : null))]);
        if (!fr || disposed) return;
        const m = advanceMatrix(fr.matrix, simNow() - fr.time);
        const pos: number[] = [];
        const mag: number[] = [];
        named.length = 0;
        cat.stars.forEach((s, i) => {
          if (s[3] > 5.6) return;
          const h = mulMV(m, [cat.starVec[i * 3], cat.starVec[i * 3 + 1], cat.starVec[i * 3 + 2]] as Vec3);
          if (h[2] < -0.02) return;
          const v = new THREE.Vector3(h[1], h[2], -h[0]).multiplyScalar(70);
          pos.push(v.x, v.y, v.z);
          mag.push(s[3]);
          if (s[5] && s[3] < 2.2 && h[2] > 0.2 && h[2] < 0.74) named.push({ name: s[5], v, mag: s[3] }); // 12° to 48° up: in the Align shot
        });
        named.sort((a, b) => a.mag - b.mag).splice(8);
        starGeo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
        starGeo.setAttribute("mag", new THREE.Float32BufferAttribute(mag, 1));
        starGeo.computeBoundingSphere();
        starTags.forEach((t, i) => (t.el.firstElementChild!.textContent = named[i]?.name ?? ""));
        dirty = true;
      } catch {
        /* the stage works without stars */
      }
    };

    // The mount itself.
    const M = materials();
    const rig = buildMountRig(M);
    scene.add(rig.mount);
    const pivot = new THREE.Vector3(0, PIVOT_HEIGHT, 0);
    let reach = 0.6;

    // ------------------------------------------------------------ overlays (fade in on their steps)
    const overlays: Overlay[] = [];
    const overlay = (steps: string[], objs: THREE.Object3D[], when?: () => boolean): Overlay => {
      const ov: Overlay = { objs, steps, when, v: 0, mats: [] };
      for (const o of objs)
        o.traverse((c) => {
          const m = (c as THREE.Mesh).material as FadeMat | undefined;
          if (!m || Array.isArray(m) || ov.mats.some((x) => x.m === m)) return;
          m.transparent = true;
          m.depthWrite = false;
          m.toneMapped = false;
          ov.mats.push({ m, base: m.opacity });
          c.renderOrder = 5;
        });
      objs.forEach((o) => (o.visible = false));
      overlays.push(ov);
      return ov;
    };
    const setBase = (ov: Overlay, m: THREE.Material, base: number) => {
      const r = ov.mats.find((x) => x.m === m);
      if (r) r.base = base;
    };
    const line = (opacity: number, color = 0xffffff) => new THREE.LineBasicMaterial({ color, transparent: true, opacity });
    const dashed = (opacity: number, dash = 0.05, gap = 0.035) => new THREE.LineDashedMaterial({ color: 0xffffff, transparent: true, opacity, dashSize: dash, gapSize: gap });
    const fill = (opacity: number, color = 0xffffff) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, side: THREE.DoubleSide, depthWrite: false });

    // Safety: the swing zone, a dome around the altitude axis as far as the payload reaches.
    const swing = new THREE.Group();
    swing.position.copy(pivot);
    const swingLine = line(0.28);
    for (const e of [0, 30, 60]) {
      const r = Math.cos(e * DEG);
      const y = Math.sin(e * DEG);
      swing.add(polyline(Array.from({ length: 97 }, (_, i) => new THREE.Vector3(r * Math.sin((i / 96) * 2 * Math.PI), y, -r * Math.cos((i / 96) * 2 * Math.PI))), swingLine));
    }
    for (const a of [0, 60, 120]) {
      swing.add(polyline(Array.from({ length: 49 }, (_, i) => {
        const t = (i / 48) * Math.PI;
        return new THREE.Vector3(Math.cos(t) * Math.sin(a * DEG), Math.sin(t), -Math.cos(t) * Math.cos(a * DEG));
      }), swingLine));
    }
    const swingFill = fill(0.035);
    swing.add(new THREE.Mesh(new THREE.SphereGeometry(1, 48, 16, 0, Math.PI * 2, 0, Math.PI / 2), swingFill));
    const swingRingMat = dashed(0.5);
    const swingRing = polyline(Array.from({ length: 129 }, (_, i) => new THREE.Vector3(Math.sin((i / 128) * 2 * Math.PI), 0.006, -Math.cos((i / 128) * 2 * Math.PI))), swingRingMat);
    scene.add(swing, swingRing);
    const ovSwing = overlay(["safety"], [swing, swingRing]);

    // Level & home: the plane that must be level, and the home direction (north, tube level).
    const baseY = rig.azGroup.position.y;
    const levelDisc = new THREE.Mesh(new THREE.CircleGeometry(0.95, 96), fill(0.09));
    levelDisc.rotation.x = -Math.PI / 2;
    levelDisc.position.y = baseY;
    const levelEdge = polyline(Array.from({ length: 129 }, (_, i) => new THREE.Vector3(0.95 * Math.sin((i / 128) * 2 * Math.PI), baseY, -0.95 * Math.cos((i / 128) * 2 * Math.PI))), line(0.6));
    const tickPts: THREE.Vector3[] = [];
    for (let d = 0; d < 360; d += 15) {
      const v = dir(0, d);
      tickPts.push(v.clone().multiplyScalar(0.95).setY(baseY), v.clone().multiplyScalar(d % 90 === 0 ? 1.06 : 1.0).setY(baseY));
    }
    const levelTicks = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(tickPts), line(0.45));
    const homeEnd = pivot.clone().add(new THREE.Vector3(0, 0, -1.35));
    const homeMat = fill(0.9);
    const home = polyline([pivot.clone().add(new THREE.Vector3(0, 0, -0.32)), homeEnd], dashed(0.8));
    const homeHead = arrowHead(homeEnd, new THREE.Vector3(0, 0, -1), homeMat);
    scene.add(levelDisc, levelEdge, levelTicks, home, homeHead);
    const ovLevel = overlay(["level"], [levelDisc, levelEdge, levelTicks, home, homeHead]);

    // Test moves: which way each axis turns, the range stops in the sky, and where the tube points.
    const azArcMat = line(0.5);
    const azHeadMat = fill(0.5);
    const azArc = polyline(Array.from({ length: 81 }, (_, i) => dir(0, 25 + (i / 80) * 290).multiplyScalar(0.92).setY(0.012)), azArcMat);
    const azHead = arrowHead(dir(0, 315).multiplyScalar(0.92).setY(0.012), new THREE.Vector3(Math.cos(315 * DEG), 0, Math.sin(315 * DEG)), azHeadMat, 0.03);
    const altH = rig.altGroup.position.y;
    const altPt = (e: number) => new THREE.Vector3(0.36, altH + 0.42 * Math.sin(e * DEG), -0.42 * Math.cos(e * DEG));
    const altArcMat = line(0.5);
    const altHeadMat = fill(0.5);
    const altArc = polyline(Array.from({ length: 41 }, (_, i) => altPt(8 + (i / 40) * 64)), altArcMat);
    const altHead = arrowHead(altPt(72), new THREE.Vector3(0, Math.cos(72 * DEG), Math.sin(72 * DEG)), altHeadMat, 0.02);
    scene.add(azArc, azHead);
    rig.azGroup.add(altArc, altHead);
    const ovArcs = overlay(["moves"], [azArc, azHead, altArc, altHead]);

    const texOpen = ringTexture(false);
    const texDone = ringTexture(true);
    const stopSprites = live.current.stops.map((s) => {
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: texOpen, transparent: true, depthTest: false, depthWrite: false }));
      sp.position.copy(pivot).addScaledVector(dir(s.alt, s.az), STOP_R);
      sp.scale.setScalar(0.13);
      sp.userData.stop = s.id;
      return sp;
    });
    const stopLines = live.current.stops.map((s) => polyline([pivot.clone().addScaledVector(dir(s.alt, s.az), 0.32), pivot.clone().addScaledVector(dir(s.alt, s.az), STOP_R - 0.075)], dashed(0.3, 0.04, 0.03)));
    scene.add(...stopSprites, ...stopLines);
    const ovStops = overlay(["moves"], [...stopSprites, ...stopLines]);

    const ray = polyline([new THREE.Vector3(0, 0, -0.05), new THREE.Vector3(0, 0, -40)], line(0.34));
    rig.altGroup.add(ray);
    overlay(["moves", "align", "ready"], [ray]);
    const targetGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 1, 0)]);
    targetGeo.setAttribute("lineDistance", new THREE.Float32BufferAttribute([0, 2.4], 1));
    const targetLine = new THREE.Line(targetGeo, dashed(0.7));
    targetLine.frustumCulled = false;
    scene.add(targetLine);
    overlay(["moves", "align"], [targetLine], () => !!getState().mount?.target);

    // Align: the stars synced on so far, as rings in the sky.
    const alignGroup = new THREE.Group();
    scene.add(alignGroup);
    const alignMat = new THREE.SpriteMaterial({ map: texDone, transparent: true, depthTest: false, depthWrite: false, toneMapped: false });
    const ovAlign = overlay(["align"], [alignGroup]);
    ovAlign.mats.push({ m: alignMat, base: 1 });
    const activeStar = new THREE.Sprite(new THREE.SpriteMaterial({ map: texOpen, depthTest: false, depthWrite: false }));
    activeStar.scale.setScalar(0.15);
    scene.add(activeStar);
    const ovActiveStar = overlay(["align"], [activeStar], () => !!live.current.alignmentStar);
    let alignKey = "";

    // ------------------------------------------------------------ the globe
    const globe = buildGlobe();
    const gcam = new THREE.PerspectiveCamera(35, 1, 0.001, 100);
    const gcontrols = new OrbitControls(gcam, canvas);
    gcontrols.enableDamping = true;
    gcontrols.enablePan = false;
    gcontrols.minDistance = 1.08;
    gcontrols.maxDistance = 4.2;
    gcontrols.zoomSpeed = 0.6;
    gcontrols.enabled = false;
    const faderMat = new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0, depthTest: false, depthWrite: false });
    const faderScene = new THREE.Scene();
    faderScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), faderMat));
    const faderCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    // ------------------------------------------------------------ name tags (HTML, projected each frame)
    const tags: Tag[] = [];
    const tag = (cls: string, pos: Tag["pos"], vis: Tag["vis"], globeTag = false, text = ""): Tag => {
      const el = document.createElement("div");
      el.className = `tour-tag ${cls}`;
      const span = document.createElement("span");
      span.textContent = text;
      el.appendChild(span);
      tagLayer.appendChild(el);
      const t = { el, pos, vis, globe: globeTag };
      tags.push(t);
      return t;
    };
    const setText = (t: Tag, s: string) => {
      const span = t.el.firstElementChild!;
      if (span.textContent !== s) span.textContent = s;
    };
    let fade = 0;
    const homeTag = tag("", () => homeEnd.clone().add(new THREE.Vector3(0, 0.06, 0)), () => ovLevel.v);
    tag("tt-dim", () => new THREE.Vector3(-0.68, baseY, 0.68), () => ovLevel.v, false, "Level plane");
    const stopTags = live.current.stops.map((s, i) => {
      const label = tag("tt-stop", () => stopSprites[i].position.clone().add(new THREE.Vector3(0, 0.1, 0)), () => ovStops.v);
      const button = document.createElement("button");
      button.type = "button";
      button.tabIndex = -1; // The same actions are keyboard accessible in the calibration card.
      button.disabled = true;
      button.textContent = s.label;
      button.onclick = () => chooseStop(s.id);
      label.el.replaceChildren(button);
      return { ...label, button };
    });
    const starTags = Array.from({ length: 8 }, (_, i) => tag("tt-dim tt-star", () => named[i]?.v ?? null, () => ovAlign.v * (named[i] && !live.current.alignmentStar ? 0.85 : 0)));
    const activeStarTag = tag("tt-active-star", () => activeStar.position, () => ovActiveStar.v);
    const alignTags: Tag[] = [];
    const siteTag = tag("tt-site", () => globe.labelPoint, () => {
      const toCam = gcam.position.clone().sub(globe.labelPoint);
      return toCam.dot(globe.labelPoint) > 0 ? fade : 0;
    }, true);
    siteTag.el.innerHTML = "<span><b></b><small></small></span>";

    // ------------------------------------------------------------ camera flights
    type Flight =
      | { kind: "ground"; from: Shot; to: Shot; dur: number; t0: number }
      | { kind: "toGlobe"; from: Shot; fade0: number; t0: number }
      | { kind: "toGround"; to: Shot; alt0: number; dir0: THREE.Vector3; fade0: number; t0: number }
      | { kind: "pan"; dir0: THREE.Vector3; alt0: number; t0: number };
    let flight: Flight | null = null;
    let cur = "";
    let globeAlt = ALT_HIGH;
    const globeDir = new THREE.Vector3(0, 0, 1);
    const siteDir = new THREE.Vector3(0, 0, 1);
    const clock = () => performance.now() / 1000;
    const shotOf = (s: string) => {
      const star = live.current.alignmentStar;
      if (s === "align" && star) {
        const sky = dir(star.alt, star.az);
        const shot = alignShot(sky.x, sky.z);
        return { ...shot, target: pivot.clone().addScaledVector(sky, 0.65).toArray() as Vec };
      }
      if (s !== "align" || !named.length) return SHOTS[s] ?? SHOTS.connect;
      // Face the brightest labelled star and its neighbours within 70° of azimuth.
      const flat = (v: THREE.Vector3) => new THREE.Vector3(v.x, 0, v.z).normalize();
      const lead = flat(named[0].v);
      const m = named.reduce((a, n) => (flat(n.v).dot(lead) > Math.cos(70 * DEG) ? a.add(flat(n.v)) : a), new THREE.Vector3());
      return alignShot(m.x, m.z);
    };
    const camShot = (): Shot => ({ pos: cam.position.toArray() as Vec, target: controls.target.toArray() as Vec });
    const setGround = (p: { pos: Vec; target: Vec }) => {
      cam.position.set(...p.pos);
      controls.target.set(...p.target);
      cam.lookAt(controls.target);
    };
    const slerpDir = (a: THREE.Vector3, b: THREE.Vector3, u: number) => a.clone().applyQuaternion(new THREE.Quaternion().slerp(new THREE.Quaternion().setFromUnitVectors(a, b), u));
    const settle = (shot: Shot) => {
      flight = null;
      fade = 0;
      setGround(shot);
      controls.maxPolarAngle = (shot.maxPolar ?? 0.53) * Math.PI;
      controls.autoRotateSpeed = shot.spin ?? 0;
      controls.autoRotate = !!shot.spin && !reduced;
      controls.enabled = true;
      controls.update();
    };
    const go = (s: string) => {
      const prev = cur;
      cur = s;
      const shot = shotOf(s);
      const t0 = clock();
      controls.enabled = false;
      controls.autoRotate = false;
      gcontrols.enabled = false;
      if (simNow() - starsAt > 120) void loadStars();
      if (shot === "globe") {
        globe.setSun(simNow());
        if (fade < 0.5 || flight?.kind === "toGround") flight = { kind: "toGlobe", from: camShot(), fade0: fade, t0 };
        else if (!flight) gcontrols.enabled = true;
      } else if (fade > 0.5 || flight?.kind === "toGlobe") {
        flight = { kind: "toGround", to: shot, alt0: globeAlt, dir0: globeDir.clone(), fade0: fade, t0 };
      } else {
        flight = { kind: "ground", from: camShot(), to: shot, dur: prev ? DUR.ground : DUR.intro, t0 };
      }
      dirty = true;
    };
    const stepFlight = (now: number) => {
      if (!flight) return;
      const t = (now - flight.t0) / speed;
      if (flight.kind === "ground") {
        setGround(orbitLerp(flight.from, flight.to, easeInOut(clamp01(t / flight.dur))));
        if (t >= flight.dur) settle(flight.to);
      } else if (flight.kind === "toGlobe") {
        const k = toGlobeAt(t, flight.fade0);
        setGround(orbitLerp(flight.from, TOP_DOWN, k.ground));
        fade = k.fade;
        globeAlt = k.alt;
        globeDir.copy(siteDir);
        if (t >= DUR.toGlobe) {
          flight = null;
          fade = 1;
          gcontrols.enabled = true;
        }
      } else if (flight.kind === "toGround") {
        const k = toGroundAt(t, flight.alt0, flight.fade0);
        globeDir.copy(slerpDir(flight.dir0, siteDir, k.turn));
        globeAlt = k.alt;
        fade = k.fade;
        setGround(orbitLerp(TOP_DOWN, flight.to, k.ground));
        if (t >= DUR.toGround) settle(flight.to);
      } else {
        const u = easeInOut(clamp01(t / 1.6));
        globeDir.copy(slerpDir(flight.dir0, siteDir, u));
        globeAlt = flight.alt0 * (1 + 0.45 * Math.sin(Math.PI * u));
        if (u >= 1) {
          flight = null;
          gcontrols.enabled = true;
        }
      }
      if (flight || fade > 0) {
        gcam.position.copy(globeDir).multiplyScalar(1 + globeAlt);
        gcam.lookAt(0, 0, 0);
      }
    };

    // ------------------------------------------------------------ sizing
    let pointScale = 800;
    const resize = () => {
      const w = wrap.clientWidth;
      const h = wrap.clientHeight;
      if (!w || !h) return;
      renderer.setSize(w, h, false);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      // On a wide screen the step's panel covers the right side: centre the picture in the free part on the left.
      const f = w > 900 ? 0.29 : 0.5;
      for (const c of [cam, gcam]) {
        c.aspect = w / Math.max(1, h);
        if (f !== 0.5) c.setViewOffset(w, h, (0.5 - f) * w, 0, w, h);
        else c.clearViewOffset();
        c.updateProjectionMatrix();
      }
      pointScale = (h * renderer.getPixelRatio()) / (2 * Math.tan((gcam.fov * DEG) / 2));
      dirty = true;
    };
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);

    // ------------------------------------------------------------ picking the range stops
    const ray3 = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    let hover: THREE.Sprite | null = null;
    const chooseStop = (id: string) => {
      if (!live.current.canPickStop || cur !== "moves" || flight) return;
      stopTags.forEach(({ button }) => { button.disabled = true; });
      live.current.onPickStop(id);
    };
    const pick = (e: PointerEvent): THREE.Sprite | null => {
      if (!live.current.canPickStop || cur !== "moves" || ovStops.v < 0.5 || flight) return null;
      const r = canvas.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray3.setFromCamera(ndc, cam);
      return (ray3.intersectObjects(stopSprites, false)[0]?.object as THREE.Sprite | undefined) ?? null;
    };
    let down: { x: number; y: number } | null = null;
    const onDown = (e: PointerEvent) => {
      if (e.isPrimary && e.button === 0) down = { x: e.clientX, y: e.clientY };
    };
    const onUp = (e: PointerEvent) => {
      if (e.isPrimary && down && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 6) {
        const hit = pick(e);
        if (hit) chooseStop(hit.userData.stop as string);
      }
      down = null;
    };
    const onCancel = () => { down = null; };
    const setHover = (hit: THREE.Sprite | null) => {
      if (hit === hover) return;
      hover?.scale.setScalar(0.13);
      hover = hit;
      hover?.scale.setScalar(0.16);
      canvas.style.cursor = hover ? "pointer" : "";
      dirty = true;
    };
    const onMove = (e: PointerEvent) => {
      if (!e.buttons) setHover(pick(e));
    };
    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointercancel", onCancel);
    canvas.addEventListener("pointermove", onMove);
    let interacting = 0; // until this time the camera is moved by hand (a drag, then its damping glide)
    const grab = () => {
      controls.autoRotate = false;
      interacting = Infinity;
    };
    const release = () => (interacting = clock() + 1.5);
    for (const c of [controls, gcontrols]) {
      c.addEventListener("start", grab);
      c.addEventListener("end", release);
    }

    // ------------------------------------------------------------ live state
    let dirty = true;
    let lastPose = "";
    let lastMarks = "";
    let activeStarKey = "";
    let estop = false;
    const tmp = new THREE.Vector3();
    const target = new THREE.Vector3();
    const update = () => {
      const st = getState();
      const m = st.mount;
      if (m) {
        const altAxis = m.driver.truth?.alt_axis ?? m.position.alt_axis;
        const azAxis = m.driver.truth?.az_axis ?? m.position.az_axis;
        const pose = [azAxis, altAxis, m.target?.alt, m.target?.az].map((v) => (v === undefined ? "-" : Math.round(v * 50))).join(",");
        if (pose !== lastPose) {
          lastPose = pose;
          rig.azGroup.rotation.y = -azAxis * DEG;
          rig.altGroup.rotation.x = altAxis * DEG;
          if (m.target) {
            target.copy(pivot).addScaledVector(dir(m.target.alt, m.target.az), 2.4);
            targetGeo.setFromPoints([pivot, target]);
          }
          dirty = true;
        }
        const e = m.mode === "emergency_stop";
        if (e !== estop) {
          estop = e;
          rim.color.set(e ? RED : 0xffffff);
          rim.intensity = e ? 3.2 : 0.7;
          key.intensity = e ? 1.3 : 2.1;
          swingLine.color.set(e ? RED : 0xffffff);
          swingFill.color.set(e ? RED : 0xffffff);
          swingRingMat.color.set(e ? RED : 0xffffff);
          setBase(ovSwing, swingLine, e ? 0.6 : 0.28);
          setBase(ovSwing, swingFill, e ? 0.08 : 0.035);
          wrap.classList.toggle("estop", e);
          dirty = true;
        }
        const pts = m.pointing_model.points;
        const ak = pts.map((p) => `${p.time}`).join(",");
        if (ak !== alignKey) {
          alignKey = ak;
          alignGroup.clear();
          alignTags.splice(0).forEach((t) => {
            t.el.remove();
            tags.splice(tags.indexOf(t), 1);
          });
          pts.forEach((p) => {
            const sp = new THREE.Sprite(alignMat);
            sp.position.copy(dir(p.sky_alt, p.sky_az).multiplyScalar(60));
            sp.scale.setScalar(2.6);
            sp.renderOrder = 5;
            alignGroup.add(sp);
            alignTags.push(tag("", () => sp.position.clone().add(new THREE.Vector3(0, 1.8, 0)), () => ovAlign.v, false, p.label));
          });
          dirty = true;
        }
      }
      if (!live.current.canPickStop) setHover(null);
      for (const { button, el } of stopTags) {
        const disabled = !live.current.canPickStop || !!flight || cur !== "moves" || Number(el.style.opacity) < 0.75;
        if (button.disabled !== disabled) button.disabled = disabled;
      }
      const star = live.current.alignmentStar;
      const starPos = star && m?.target?.id === star.id ? m.target : star;
      const starKey = star && starPos ? `${star.id}:${starPos.alt.toFixed(2)}:${starPos.az.toFixed(2)}` : "";
      if (starKey !== activeStarKey) {
        activeStarKey = starKey;
        if (star && starPos) {
          activeStar.position.copy(pivot).addScaledVector(dir(starPos.alt, starPos.az), 1.65);
          setText(activeStarTag, star.name);
        }
        dirty = true;
      }
      const k = live.current.marks;
      const mk = ["moved-alt", "moved-az", ...live.current.stops.map((s) => `stop-${s.id}`)].map((id) => (k[id] ? 1 : 0)).join("");
      if (mk !== lastMarks) {
        lastMarks = mk;
        const az = !!k["moved-az"];
        const alt = !!k["moved-alt"];
        setBase(ovArcs, azArcMat, az ? 1 : 0.5);
        setBase(ovArcs, azHeadMat, az ? 1 : 0.5);
        setBase(ovArcs, altArcMat, alt ? 1 : 0.5);
        setBase(ovArcs, altHeadMat, alt ? 1 : 0.5);
        live.current.stops.forEach((s, i) => {
          stopSprites[i].material.map = k[`stop-${s.id}`] ? texDone : texOpen;
          stopTags[i].el.classList.toggle("tt-done", !!k[`stop-${s.id}`]);
        });
        dirty = true;
      }
      setText(homeTag, getState().config?.capabilities.simulated ? "Home · level, north" : "North");
    };

    // ------------------------------------------------------------ frame loop
    let raf = 0;
    let renders = 0;
    let last = clock();
    let lastDraw = 0;
    let disposed = false;
    const draw = (now: number) => {
      renderer.clear();
      if (fade < 0.999) renderer.render(scene, cam);
      if (fade > 0.001) {
        faderMat.opacity = fade;
        renderer.render(faderScene, faderCam);
        renderer.clearDepth();
        globe.setFade(fade);
        gcam.near = Math.max(1e-4, globeAlt * 0.35);
        gcam.updateProjectionMatrix();
        globe.tick(now, gcam, pointScale, renderer.getPixelRatio());
        renderer.render(globe.scene, gcam);
      }
      const w = wrap.clientWidth;
      const h = wrap.clientHeight;
      for (const t of tags) {
        const p = t.pos();
        const v = p ? t.vis() * (t.globe ? 1 : 1 - fade) : 0;
        if (v < 0.02 || !p) {
          if (t.el.style.opacity !== "0") t.el.style.opacity = "0";
          continue;
        }
        tmp.copy(p).project(t.globe ? gcam : cam);
        if (tmp.z > 1 || tmp.z < -1 || !Number.isFinite(tmp.x)) {
          t.el.style.opacity = "0";
          continue;
        }
        t.el.style.opacity = v.toFixed(3);
        t.el.style.transform = `translate3d(${((tmp.x * 0.5 + 0.5) * w).toFixed(1)}px, ${((-tmp.y * 0.5 + 0.5) * h).toFixed(1)}px, 0)`;
      }
      wrap.dataset.renders = String(++renders);
      lastDraw = now;
    };
    const loop = () => {
      raf = requestAnimationFrame(loop);
      const now = clock();
      const dt = Math.min(0.1, now - last);
      last = now;
      update();
      stepFlight(now);
      let busy = dirty || !!flight;
      for (const ov of overlays) {
        const want = ov.steps.includes(cur) && (ov.when?.() ?? true) ? 1 : 0;
        if (ov.v !== want) {
          const nv = ov.v + (want - ov.v) * Math.min(1, dt * 5);
          ov.v = Math.abs(nv - want) < 0.004 ? want : nv;
          for (const { m, base } of ov.mats) m.opacity = base * ov.v;
          ov.objs.forEach((o) => (o.visible = ov.v > 0.003));
          busy = true;
        } else if (busy) for (const { m, base } of ov.mats) m.opacity = base * ov.v;
      }
      const handHeld = now < interacting;
      const moved = controls.enabled ? controls.update(dt) : false;
      if (gcontrols.enabled) {
        gcontrols.rotateSpeed = 0.15 + 0.6 * clamp01((gcam.position.length() - 1) / ALT_HIGH);
        if (gcontrols.update()) {
          globeAlt = gcam.position.length() - 1;
          globeDir.copy(gcam.position).normalize();
          busy = busy || handHeld;
        }
      }
      if (moved && handHeld) busy = true;
      // Slow ambient motion (the auto orbit, the pulse on the site) is drawn at 30 frames per second.
      const ambient = (moved && controls.autoRotate) || fade > 0.5;
      if (!busy && !(ambient && now - lastDraw >= 1 / 30)) return;
      dirty = false;
      draw(now);
    };

    // ------------------------------------------------------------ outside calls
    const setPayload = (shape: string) => {
      disposeTree(rig.holder, new Set(Object.values(M)));
      rig.holder.clear();
      const p = buildPayload(shape, M);
      enableShadows(p);
      rig.holder.add(p);
      // How far the payload reaches from the altitude axis, whatever way it points.
      rig.mount.updateWorldMatrix(true, true);
      const axis = rig.altGroup.getWorldPosition(new THREE.Vector3());
      let r = 0.25;
      p.traverse((c) => {
        if (!(c instanceof THREE.Mesh)) return;
        c.geometry.computeBoundingBox();
        const b = c.geometry.boundingBox!;
        for (let i = 0; i < 8; i++) {
          tmp.set(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z).applyMatrix4(c.matrixWorld);
          r = Math.max(r, tmp.distanceTo(axis));
        }
      });
      reach = r + 0.05;
      swing.scale.setScalar(reach);
      swingRing.scale.set(reach, 1, reach);
      swingRingMat.dashSize = 0.05 / reach;
      swingRingMat.gapSize = 0.035 / reach;
      dirty = true;
    };
    const setSite = (lat: number, lon: number, name: string) => {
      const d = geoToVec(lat, lon);
      const moved = siteDir.angleTo(d) > 1e-4;
      siteDir.copy(d);
      globe.setSite(lat, lon);
      siteTag.el.querySelector("b")!.textContent = name || "Your site";
      siteTag.el.querySelector("small")!.textContent = `${Math.abs(lat).toFixed(3)}° ${lat >= 0 ? "N" : "S"} · ${Math.abs(lon).toFixed(3)}° ${lon >= 0 ? "E" : "W"}`;
      if (moved && cur === "site" && !flight && fade > 0.5) {
        gcontrols.enabled = false;
        flight = { kind: "pan", dir0: globeDir.clone(), alt0: globeAlt, t0: clock() };
      } else if (!flight || flight.kind === "toGlobe") globeDir.copy(d);
      dirty = true;
    };
    api.current = { go, setSite, setPayload };
    resize();
    loop();
    return () => {
      disposed = true;
      api.current = null;
      cancelAnimationFrame(raf);
      ro.disconnect();
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointercancel", onCancel);
      canvas.removeEventListener("pointermove", onMove);
      controls.dispose();
      gcontrols.dispose();
      disposeTree(scene);
      stars.geometry.dispose();
      (stars.material as THREE.Material).dispose();
      [...stopSprites.map((s) => s.material), alignMat, faderMat].forEach((m) => m.dispose());
      texOpen.dispose();
      texDone.dispose();
      globe.dispose();
      envTex.dispose();
      pmrem.dispose();
      renderer.dispose();
      canvas.remove();
      tagLayer.replaceChildren();
    };
  }, []);

  useEffect(() => api.current?.setPayload(payloadShape), [payloadShape, failed]);
  useEffect(() => {
    if (site) api.current?.setSite(site.latitude, site.longitude, site.name);
  }, [site?.latitude, site?.longitude, site?.name, failed]);
  useEffect(() => api.current?.go(step), [step, focusStarId, failed]);

  if (failed)
    return (
      <div className="tour-stage">
        <Starfield className="tour-sky" />
      </div>
    );
  return (
    <div className="tour-stage" ref={wrapRef} data-step={step}>
      <div className="tour-tags" aria-hidden="true" />
    </div>
  );
}
