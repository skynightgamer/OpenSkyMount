// The startup preflight (D60) guides the operator through the mount setup over a live 3D stage (D61).
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { AlignStar } from "../align";
import { fixedAngle, formatDateTime, zoneLabel } from "../format";
import PreflightScene from "../mount/PreflightScene";
import { type MountSnapshot, type State, canControl, command, getState, isController, requestControl, select, simNow, useStore } from "../store";
import { Icon, Logo, type IconName } from "./Icon";
import { ManualPad } from "./Panels";
import { PreflightAlignment } from "./PreflightAlignment";
import { LocationPage, type SettingsTab } from "./Settings";

const TOUR_KEY = "osm-tour"; // "off": do not open at startup

/** True unless this device turned the startup tour off. */
export function tourAtStartup(): boolean {
  try {
    return localStorage.getItem(TOUR_KEY) !== "off";
  } catch {
    return true;
  }
}

export function setTourAtStartup(on: boolean): void {
  try {
    localStorage.setItem(TOUR_KEY, on ? "on" : "off");
  } catch {
    /* per-device preference only */
  }
}

/** Fixed horizon positions for the range and cable test (well above any payload's lower limit). */
export const RANGE_STOPS: { id: string; label: string; alt: number; az: number }[] = [
  { id: "altaz:30,90", label: "East, 30° up", alt: 30, az: 90 },
  { id: "altaz:45,180", label: "South, 45° up", alt: 45, az: 180 },
  { id: "altaz:30,270", label: "West, 30° up", alt: 30, az: 270 },
];

/** Smallest angle between two azimuths, in degrees. */
export function azDiff(a: number, b: number): number {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return Math.min(d, 360 - d);
}

/** True when the mount has arrived at (and stopped on) a fixed horizon position. The server normalises the target id
 * ("altaz:30.0000,90.0000"), so the stop is recognised by its fixed position rather than by its id. */
export function arrivedAt(m: MountSnapshot | null, stop: { alt: number; az: number }): boolean {
  const t = m?.target;
  if (m?.mode !== "idle" || m.driver.alt_moving || m.driver.az_moving || t?.kind !== "altaz") return false;
  const near = (alt: number, az: number) => Math.abs(alt - stop.alt) < 1 && azDiff(az, stop.az) < 1;
  return near(t.alt, t.az) && near(m.position.alt, m.position.az);
}

interface Ctx {
  marks: Record<string, boolean>;
  mark: (id: string) => void;
  openSettings: (t: SettingsTab) => void;
  openGuide: () => void;
}

type StepReport = { label: string; tone?: "ok" | "warn" };

interface StepDef {
  id: string;
  stage: string;
  title: string;
  icon: IconName;
  report: (s: State, marks: Ctx["marks"]) => StepReport;
  body?: (c: Ctx) => ReactNode;
}

const LATCHED = ["emergency_stop", "fault", "disconnected"];

function Guideline({ icon, children, hint }: { icon: IconName; children: ReactNode; hint: ReactNode }) {
  return (
    <li>
      <Icon name={icon} size={16} />
      <div><strong>{children}</strong><small>{hint}</small></div>
    </li>
  );
}

function Status({ ok, children, busy = false }: { ok: boolean; busy?: boolean; children: ReactNode }) {
  return <span className={`tour-status${ok ? " ok" : busy ? " busy" : ""}`}>{children}</span>;
}

function connected(s: State): boolean {
  return s.connection === "open" && !!s.mount?.driver.connected;
}

function homing(m: MountSnapshot | null): boolean {
  return m?.mode === "homing" || !!m?.driver.homing;
}

function motionBlock(s: State): string | null {
  if (!connected(s) || s.mount?.mode === "disconnected") return "Connect the mount to enable motion.";
  if (s.mount?.mode === "emergency_stop" || s.mount?.driver.estop) return "E-STOP is active. Open Safety to reset it.";
  if (s.mount?.mode === "fault" || s.mount?.driver.faults.length) return "The mount reports a fault. Review it in the workspace.";
  if (homing(s.mount)) return "Wait for the mount to finish homing.";
  return null;
}

function clockSkew(clock: State["clock"], received: number): number | null {
  return clock ? clock.wall + (performance.now() / 1000 - received) - Date.now() / 1000 : null;
}

function NeedControl() {
  const ctl = useStore((s) => isController(s));
  const allowed = useStore((s) => canControl(s));
  const online = useStore(connected);
  const control = useStore((s) => s.control);
  const other = control?.controller ? control.controller_name ?? "another client" : null;
  if (ctl) return null;
  if (!allowed) return <p className="tour-note">Your account is view only. You can read along; an operator has to make the moves.</p>;
  if (!online) return null;
  return (
    <p className="tour-note">
      These buttons need control of the mount.{" "}
      <button className="linkish" onClick={() => (other ? confirm(`Take control from ${other}?`) && requestControl(true) : requestControl(false))}>
        {other ? `Take over from ${other}` : "Take control"}
      </button>
    </p>
  );
}

function useSunAlt(): number | null {
  const epoch = useStore((s) => s.clock?.epoch);
  const site = useStore((s) => s.config?.config.observer);
  const [alt, setAlt] = useState<number | null>(null);
  useEffect(() => {
    let stop = false;
    fetch(`/api/object?id=sun&t=${simNow()}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((o: { alt?: number } | null) => !stop && typeof o?.alt === "number" && setAlt(o.alt))
      .catch(() => {});
    return () => {
      stop = true;
    };
  }, [epoch, site]);
  return alt;
}

// ------------------------------------------------------------------ 1. connect
const DRIVERS: { kind: string; name: string; text: string; cmd?: string }[] = [
  { kind: "simulated", name: "Built-in simulator", text: "No hardware: a physics model of an alt-az mount.", cmd: "python -m openskymount.server" },
  { kind: "protocol", name: "OSM/1 controller (ESP32)", text: "Our own firmware protocol, over the network or USB.", cmd: "--driver tcp://<host>:<port>   or   --driver serial:///dev/ttyUSB0@115200" },
  { kind: "lx200", name: "OnStepX (experimental)", text: "LX200 commands to OnStepX in alt-az mode.", cmd: "--driver onstep://<host>:9999" },
];

function StepConnect(c: Ctx) {
  const conn = useStore((s) => s.connection);
  const latency = useStore((s) => s.latencyMs);
  const caps = useStore((s) => s.config?.capabilities);
  const driver = useStore((s) => s.mount?.driver);
  const ctl = useStore((s) => isController(s));
  const allowed = useStore((s) => canControl(s));
  const control = useStore((s) => s.control);
  const other = control?.controller && !ctl ? control.controller_name ?? "another client" : null;
  const online = conn === "open";
  return (
    <>
      <div className="pass">
        <div className="pass-row">
          <span className="pass-label">Mount</span>
          <Status ok={online && !!driver?.connected} busy={!online}>
            {!online ? (conn === "connecting" ? "Connecting…" : "Offline") : driver?.connected ? "Connected" : "Not responding"}
          </Status>
        </div>
        <strong className="pass-title">{caps?.name ?? "…"}</strong>
        <span className="pass-sub">{caps?.simulated ? "Simulated mount: real hardware behaviour is not verified" : caps?.kind === "lx200" ? "OnStepX over LX200 (experimental)" : "Hardware controller"}</span>
        <dl className="pass-grid">
          <div>
            <dt>Link</dt>
            <dd>{online ? (latency != null ? `${latency.toFixed(0)} ms` : "Online") : "—"}</dd>
          </div>
          <div>
            <dt>Encoders</dt>
            <dd>{caps ? (caps.has_axis_encoders ? "Yes" : "No") : "—"}</dd>
          </div>
          <div>
            <dt>Homed</dt>
            <dd>{driver ? (driver.homed ? "Yes" : "No") : "—"}</dd>
          </div>
          <div>
            <dt>Firmware</dt>
            <dd>{caps?.firmware ?? "—"}</dd>
          </div>
        </dl>
        {/* Continue takes free control by itself, so this only shows when there is something to say or do. */}
        {(other || !allowed) && (
          <>
            <div className="pass-tear" aria-hidden="true" />
            <div className="pass-row">
              <span>
                <span className="pass-label">Control</span>
                <span className="pass-ctl">{other ? `${other} drives the mount` : "View only (observer account)"}</span>
              </span>
              {allowed && online && driver?.connected && (
                <button onClick={() => confirm(`Take control from ${other}?`) && requestControl(true)}>
                  Take over
                </button>
              )}
            </div>
          </>
        )}
      </div>
      <details className="tour-more">
        <summary>Connect a different mount</summary>
        <p>The driver is chosen when the server starts. Stop it and start it again with one of these:</p>
        <ul className="tour-drivers">
          {DRIVERS.map((d) => (
            <li key={d.kind} className={caps?.kind === d.kind ? "cur" : ""}>
              <strong>
                {d.name}
                {caps?.kind === d.kind && <em>In use</em>}
              </strong>
              <small>{d.text}</small>
              {d.cmd && <code>{d.cmd}</code>}
            </li>
          ))}
          <li>
            <strong>Planetarium programs (ASCOM Alpaca)</strong>
            <small>N.I.N.A., Stellarium and others can drive this mount as an Alpaca telescope.</small>
            <button className="linkish" onClick={() => c.openSettings("connections")}>
              Show the connection details
            </button>
          </li>
        </ul>
      </details>
    </>
  );
}

// ------------------------------------------------------------------ 2. safety
function StepSafety(c: Ctx) {
  const mode = useStore((s) => s.mount?.mode);
  const estopped = useStore((s) => s.mount?.mode === "emergency_stop" || !!s.mount?.driver.estop);
  const ctl = useStore((s) => isController(s));
  const simulated = useStore((s) => !!s.config?.capabilities.simulated);
  const [resetNotice, setResetNotice] = useState<string | null>(null);
  const practice = c.marks["estop-practice"];
  const stopped = c.marks["estop-seen"];
  const mark = c.mark;
  useEffect(() => {
    mark("safety-seen");
    if (practice && estopped) mark("estop-seen");
    if (stopped && !estopped && mode && !LATCHED.includes(mode)) mark("estop-reset");
  }, [estopped, mode, practice, stopped, mark]);
  return (
    <>
      <ul className="tour-guidelines tour-card">
        <Guideline icon="shield" hint="Keep people and objects clear of the tube, tripod and pier.">Clear the swing area</Guideline>
        <Guideline icon="plug" hint="Leave enough slack for the mount's full range of motion.">Check the cable slack</Guideline>
        {!simulated && (
          <Guideline icon="remote" hint="Keep the mount's hardware stop or power switch within reach.">Locate the hardware stop</Guideline>
        )}
      </ul>
      <div className="tour-card">
        <div className="tour-card-head">
          <strong>{simulated ? "Practise stopping" : "Stopping the mount"}</strong>
          {estopped ? <Status ok={false}>E-STOP active</Status> : c.marks["estop-reset"] && <Status ok>Practised</Status>}
        </div>
        <p>Use <strong>Stop</strong> to end a normal slew or tracking. <strong>E-STOP</strong> blocks motion until the operator resets it.</p>
        {estopped ? (
          <div className="tour-actions">
            <button className="primary" disabled={!ctl} onClick={async () => {
              const result = await command("reset", {}, true);
              setResetNotice(result.ok ? null : "E-STOP is still active. Check the mount connection and try again.");
            }}>
              Reset E-STOP
            </button>
          </div>
        ) : simulated && !c.marks["estop-reset"] && <p>Try E-STOP in the header, then reset it here.</p>}
        {estopped && resetNotice && <p className="tour-note" role="status">{resetNotice}</p>}
        {estopped && <NeedControl />}
      </div>
    </>
  );
}

// ------------------------------------------------------------------ 3. site and time
function StepSite() {
  const site = useStore((s) => s.config?.config.observer);
  const ctl = useStore(isController);
  const clock = useStore((s) => s.clock);
  const received = useStore((s) => s.clockReceived);
  const zone = useStore((s) => s.prefs.timeZone);
  const warp = useStore((s) => !!s.config?.capabilities.supports_time_warp);
  const sunAlt = useSunAlt();
  const [draft, setDraft] = useState<NonNullable<typeof site> | null>(null);
  const [busy, setBusy] = useState<"locating" | "saving" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const skew = clockSkew(clock, received);
  const skewOk = skew != null && Math.abs(skew) < 2;

  const save = async (obs: NonNullable<typeof site>) => {
    setBusy("saving");
    const result = await command("set_config", { observer: obs }, true);
    setBusy(null);
    if (result.ok) setDraft(null);
    setNotice(result.ok ? null : "Location could not be saved. Check the coordinates and try again.");
  };

  const locate = () => {
    if (!site || !ctl) return;
    if (!navigator.geolocation) {
      setNotice("Location sharing is unavailable here. Enter coordinates to set your site.");
      return;
    }
    setNotice(null);
    setBusy("locating");
    navigator.geolocation.getCurrentPosition(
      (p) => void save({
        ...site,
        latitude: +p.coords.latitude.toFixed(4),
        longitude: +p.coords.longitude.toFixed(4),
        elevation_m: Math.round(p.coords.altitude ?? site.elevation_m),
        name: "My location",
      }),
      () => {
        setBusy(null);
        setNotice("Location sharing is unavailable. You can enter coordinates instead.");
      },
      { timeout: 15000 },
    );
  };

  return (
    <>
      <div className="tour-stats">
        <div>
          <small>Latitude</small>
          <strong>{site ? `${Math.abs(site.latitude).toFixed(3)}° ${site.latitude >= 0 ? "N" : "S"}` : "…"}</strong>
        </div>
        <div>
          <small>Longitude</small>
          <strong>{site ? `${Math.abs(site.longitude).toFixed(3)}° ${site.longitude >= 0 ? "E" : "W"}` : "…"}</strong>
        </div>
        <div>
          <small>Server clock</small>
          <strong>{skew == null ? "…" : skewOk ? "In sync" : `${skew > 0 ? "+" : "−"}${Math.abs(skew).toFixed(0)} s`}</strong>
        </div>
        <div>
          <small>Sun</small>
          <strong>{sunAlt == null ? "…" : sunAlt < -12 ? "Dark" : sunAlt < 0 ? "Twilight" : "Up"}</strong>
        </div>
      </div>
      <div className="tour-site-meta">
        {site && <p className="tour-site-name"><Icon name="pin" /> <span><strong>{site.name}</strong> · {site.elevation_m} m above sea level</span></p>}
        {clock && <p><time dateTime={new Date(clock.time * 1000).toISOString()}>{formatDateTime(clock.time, zone, false)} {zoneLabel(clock.time, zone)}</time>{!clock.live && " · Simulated time"}</p>}
      </div>
      {skew != null && !skewOk && (
        <p className="tour-note warn">The server and this device differ by {Math.abs(skew).toFixed(0)} seconds. Check automatic time on the server computer.</p>
      )}
      {draft ? (
        <form className="tour-card tour-location" onSubmit={(e) => { e.preventDefault(); void save(draft); }}>
          <LocationPage obs={draft} setObs={setDraft} showGeolocation={false} hints={false} />
          <div className="tour-actions">
            <button type="submit" className="primary" disabled={!ctl || !!busy}>{busy === "saving" ? "Saving…" : "Save location"}</button>
            <button type="button" disabled={!!busy} onClick={() => { setDraft(null); setNotice(null); }}>Cancel</button>
          </div>
        </form>
      ) : (
        <div className="tour-actions tour-site-actions">
          <button className="primary" onClick={locate} disabled={!site || !ctl || !!busy}>
            {busy === "locating" ? "Locating…" : busy === "saving" ? "Saving…" : "Use this device's location"}
          </button>
          {site && <button disabled={!!busy} onClick={() => { setNotice(null); setDraft(site); }}>Enter coordinates…</button>}
          {clock && !clock.live && warp && <button disabled={!ctl} onClick={async () => {
            const result = await command("set_clock", { live: true }, true);
            setNotice(result.ok ? null : "Live time is unavailable. Try again when the mount is connected.");
          }}>Use live time</button>}
        </div>
      )}
      {notice && <p className="tour-note" role="status">{notice}</p>}
      {!ctl && (draft || (clock && !clock.live && warp)) && <NeedControl />}
    </>
  );
}

// ------------------------------------------------------------------ 4. level and home
function StepLevel() {
  const m = useStore((s) => s.mount);
  const ctl = useStore(isController);
  const blocked = useStore(motionBlock);
  const simulated = useStore((s) => !!s.config?.capabilities.simulated);
  const [requesting, setRequesting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const active = requesting || homing(m);
  const homed = !!m?.driver.connected && m.driver.homed && !active;
  return (
    <>
      <div className="tour-card">
        <div className="tour-card-head">
          <strong>Home position</strong>
          <span role="status"><Status ok={homed} busy={active}>{active ? "Homing…" : homed ? "Homed" : "Not homed"}</Status></span>
        </div>
        <div className="tour-readout">
          <div>
            <small>Altitude</small>
            <strong className="num">{m ? `${m.position.alt.toFixed(1)}°` : "—"}</strong>
          </div>
          <div>
            <small>Azimuth</small>
            <strong className="num">{m ? `${m.position.az.toFixed(1)}°` : "—"}</strong>
          </div>
        </div>
        <p>{simulated ? "Send both simulated axes to their home position." : "Level and secure the mount before homing. Both axes may move."}</p>
        <div className="tour-actions">
          <button className="primary" disabled={!ctl || !!blocked || active || m?.mode === "slewing"} onClick={async () => {
            setRequesting(true);
            setNotice(null);
            const result = await command("home", {}, true);
            setRequesting(false);
            if (!result.ok) setNotice("The mount could not start homing. Check its status and try again.");
          }}>
            <Icon name="compass" /> Home mount
          </button>
          <button className="stop" onClick={async () => {
            const result = await command("stop", {}, true);
            setNotice(result.ok ? null : "Stop could not be sent. Check the mount connection.");
          }}>
            Stop
          </button>
        </div>
        {notice && <p className="tour-note" role="status">{notice}</p>}
      </div>
      {blocked && !active && <p className="tour-note warn">{blocked}</p>}
      <ul className="tour-guidelines tour-card">
        <Guideline icon="compass" hint="Use a bubble level on the base.">Level the base</Guideline>
        <Guideline icon="target" hint="Balance the payload around the altitude axis.">Balance the payload</Guideline>
        <Guideline icon="check" hint="Check clamps and clutches before moving.">Secure the mount</Guideline>
      </ul>
      <NeedControl />
    </>
  );
}

// ------------------------------------------------------------------ 5. calibration moves
const CALIBRATION = [
  { id: "direction", title: "Check both axes" },
  { id: "range", title: "Watch the cable run" },
  { id: "tracking", title: "Follow a bright star" },
  { id: "backlash", title: "Check for gear slack" },
] as const;

function StepMoves({
  c,
  index,
  onNext,
  nextStop,
  rangeTarget,
  requestingRange,
  rangeNotice,
  onPickStop,
}: {
  c: Ctx;
  index: number;
  onNext: () => void;
  nextStop: typeof RANGE_STOPS[number] | undefined;
  rangeTarget: string | null;
  requestingRange: boolean;
  rangeNotice: string | null;
  onPickStop: (id: string) => void;
}) {
  const m = useStore((s) => s.mount);
  const ctl = useStore(isController);
  const blocked = useStore(motionBlock);
  const simulated = useStore((s) => !!s.config?.capabilities.simulated);
  const { id: active, title } = CALIBRATION[index];
  const heading = useRef<HTMLHeadingElement>(null);
  const previous = useRef(index);
  const origin = useRef<MountSnapshot["position"] | null>(null);
  const lookup = useRef<AbortController | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [trackingTarget, setTrackingTarget] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mark = c.mark;
  const slewing = m?.mode === "slewing";
  const canMove = ctl && !blocked && !slewing && !requestingRange;
  const canStop = choosing || requestingRange || slewing || m?.mode === "tracking";
  const target = trackingTarget && m?.target?.id === trackingTarget ? m.target : null;
  const tracking = m?.mode === "tracking" && !!target;
  const directionSeen = c.marks["moved-alt"] && c.marks["moved-az"];
  const rangeCount = RANGE_STOPS.filter((s) => c.marks[`stop-${s.id}`]).length;
  const activeStop = RANGE_STOPS.find((s) => s.id === rangeTarget);
  const movingToStop = activeStop && slewing && m.target?.kind === "altaz"
    && m.target.alt === activeStop.alt && azDiff(m.target.az, activeStop.az) < 0.01;
  const speed = Math.min(0.5, m?.limits.max_rate ?? 0.5);
  useEffect(() => {
    if (previous.current !== index) heading.current?.focus();
    previous.current = index;
  }, [index]);
  useEffect(() => {
    if (active !== "direction" || !m) {
      origin.current = null;
      return;
    }
    const position = m.position;
    if (m.mode !== "manual") {
      origin.current = position;
      if (m.mode === "idle" && directionSeen) mark("direction-ready");
      return;
    }
    const start = origin.current ?? (origin.current = position);
    if (Math.abs(position.alt_axis - start.alt_axis) > 0.3) mark("moved-alt");
    if (azDiff(position.az_axis, start.az_axis) > 0.3) mark("moved-az");
  }, [active, m, mark, directionSeen]);
  useEffect(() => {
    if (tracking) mark("tracking-seen");
  }, [tracking, mark]);
  useEffect(() => {
    setNotice(null);
    if (active !== "tracking") {
      lookup.current?.abort();
      setChoosing(false);
    }
  }, [active]);
  useEffect(() => () => lookup.current?.abort(), []);

  const trackStar = async () => {
    if (lookup.current) return;
    const search = new AbortController();
    lookup.current = search;
    setChoosing(true);
    setNotice(null);
    try {
      const now = simNow();
      const r = await fetch(`/api/tonight?t=${now}&kind=star&min_alt=30&limit=10`, { signal: search.signal });
      if (!r.ok) throw new Error("star lookup failed");
      const d = (await r.json()) as { targets: { id: string; name: string; above_from: number; above_until: number }[] };
      if (search.signal.aborted) return;
      const t = d.targets.find((x) => x.above_from <= now + 60 && x.above_until >= now + 600);
      if (!t) return setNotice("No bright star is high enough for this test right now.");
      const state = getState();
      if (!isController(state) || motionBlock(state) || state.mount?.mode === "slewing") return;
      const result = await command("goto", { target: t.id, track: true }, true);
      if (search.signal.aborted) return;
      if (!result.ok) return setNotice("The mount could not slew to the tracking star. Check the mount status and try again.");
      select(t.id, true);
      setTrackingTarget(t.id);
    } catch {
      if (!search.signal.aborted) setNotice("Tracking stars are unavailable. Try again when the mount is connected.");
    } finally {
      lookup.current = null;
      if (!search.signal.aborted) setChoosing(false);
    }
  };

  return (
    <>
      <section className="tour-card tour-calibration" aria-labelledby="tour-calibration-title">
        <div className="tour-card-head">
          <div className="tour-calibration-step">
            <small>Check {index + 1} of {CALIBRATION.length}</small>
            <h2 id="tour-calibration-title" ref={heading} tabIndex={-1}>{title}</h2>
          </div>
          {active === "direction" && <span className="tour-chips">
            <Status ok={!!c.marks["moved-alt"]}>Altitude</Status>
            <Status ok={!!c.marks["moved-az"]}>Azimuth</Status>
          </span>}
          {active === "range" && <Status ok={!nextStop}>{rangeCount}/{RANGE_STOPS.length} reached</Status>}
          {active === "tracking" && target && (tracking || slewing) && <Status ok={tracking} busy={slewing}>{tracking ? "Tracking" : "Slewing…"}</Status>}
        </div>
        {active === "direction" && (
          <>
            <p>Hold <strong>↑</strong> to lift the tube. Hold <strong>→</strong> to turn it clockwise as viewed from above. Watch the mount as each axis moves.</p>
            {ctl && !blocked && <ManualPad enabled={canMove && !choosing} speed={speed} />}
            {(c.marks["direction-ready"] || c.marks.direction) && (
              <div className="tour-actions">
                {c.marks.direction ? <Status ok>Direction confirmed</Status> : (
                  <button className="primary" onClick={() => { mark("direction"); onNext(); }}>Both axes moved as expected</button>
                )}
              </div>
            )}
          </>
        )}
        {active === "range" && (
          <>
            <p>{nextStop ? "Watch the cables and tube as the mount slews to each stop." : "All range stops reached. Continue to the tracking check."}</p>
            {nextStop && <div className="tour-actions">
              <button className="primary" disabled={!canMove || choosing} onClick={() => onPickStop(nextStop.id)}>
                <Icon name="target" /> {nextStop.label}
              </button>
            </div>}
            {activeStop && (requestingRange || movingToStop) && (
              <span role="status" className="tour-hint">Moving to {activeStop.label}</span>
            )}
          </>
        )}
        {active === "tracking" && (
          <>
            <p>Watch the pointing error after the slew. It should stay small and steady while the mount tracks.</p>
            <div className="tour-actions">
              <button className="primary" disabled={!canMove || choosing} onClick={() => void trackStar()}>
                <Icon name="target" /> {choosing ? "Choosing a star…" : "Track a bright star"}
              </button>
              {target && (tracking || slewing) && (
                <span className="tour-hint">
                  {target.name}{tracking && m?.tracking_error != null ? ` · error ${fixedAngle(m.tracking_error).trim()}` : ""}
                </span>
              )}
            </div>
          </>
        )}
        {active === "backlash" && (
          <>
            <p>Hold an arrow until the view moves, then hold the opposite arrow. Watch for a pause before it moves again. Repeat on the other axis.</p>
            {ctl && !blocked && <ManualPad enabled={canMove && !choosing} speed={Math.min(speed, 0.05)} />}
            {simulated && <p>You can adjust simulated backlash in Settings → Simulator.</p>}
          </>
        )}
        {canStop && <div className="tour-actions">
          <button className="stop" onClick={async () => {
            lookup.current?.abort();
            setChoosing(false);
            const result = await command("stop", {}, true);
            setNotice(result.ok ? null : "Stop could not be sent. Check the mount connection.");
          }}>Stop</button>
        </div>}
        {active === "range" && rangeNotice && <p className="tour-note" role="status">{rangeNotice}</p>}
        {notice && <p className="tour-note" role="status">{notice}</p>}
      </section>
      {blocked && <p className="tour-note warn">{blocked}</p>}
      <NeedControl />
    </>
  );
}

// ------------------------------------------------------------------ 7. ready
function StepReady({ c, reports, blocked, onJump }: { c: Ctx; reports: StepReport[]; blocked: string | null; onJump: (i: number) => void }) {
  const simulated = useStore((s) => !!s.config?.capabilities.simulated);
  const info = useStore((s) => s.authInfo);
  const [atStartup, setAtStartup] = useState(tourAtStartup);
  return (
    <>
      {blocked && <p className="tour-note warn" role="status">{blocked}</p>}
      <ul className="tour-manifest">
        {STEPS.slice(0, -1).map((s, i) => {
          const { label, tone } = reports[i];
          const ok = tone === "ok";
          return (
            <li key={s.id}>
              <button onClick={() => onJump(i)}>
                <span className={`tour-mf-icon${ok ? " ok" : ""}`}>
                  <Icon name={ok ? "check" : s.icon} size={14} />
                </span>
                <span className="tour-mf-name">{s.stage}</span>
                <span className={`tour-mf-state${tone === "warn" ? " warn" : ""}`}>{label}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {info?.mode === "open" && info.setup_allowed && (
        <p className="tour-note">
          Sign-in is off. Before opening OpenSkyMount to your network, create an admin account from the account menu so only
          people you invite can move the mount.
        </p>
      )}
      <label className="tour-toggle">
        <input
          type="checkbox"
          role="switch"
          className="switch"
          checked={atStartup}
          onChange={() => {
            setTourAtStartup(!atStartup);
            setAtStartup(!atStartup);
          }}
        />
        <span>
          Show this check every time OpenSkyMount opens
          <small>You can always run it again from the account menu.</small>
        </span>
      </label>
      {simulated && (
        <button className="linkish" onClick={c.openGuide}>
          New to the simulator? Open the guided tour of its features
        </button>
      )}
    </>
  );
}

const STEPS: StepDef[] = [
  {
    id: "connect",
    stage: "Connect",
    title: "Connect your telescope",
    icon: "plug",
    report: (s) => {
      if (!connected(s)) return { label: "Mount offline", tone: "warn" };
      if (!canControl(s)) return { label: "View only" };
      if (isController(s)) return { label: "In control", tone: "ok" };
      return { label: s.control?.controller ? "Other operator" : "Control available" };
    },
    body: (c) => <StepConnect {...c} />,
  },
  {
    id: "safety",
    stage: "Safety",
    title: "Know how to stop",
    icon: "shield",
    report: (s, marks) => {
      if (s.mount?.mode === "emergency_stop" || s.mount?.driver.estop) return { label: "E-STOP active", tone: "warn" };
      if (marks["estop-reset"]) return { label: "Stop practised", tone: "ok" };
      return { label: marks["safety-seen"] ? "Guidance shown" : "Pending" };
    },
    body: (c) => <StepSafety {...c} />,
  },
  {
    id: "site",
    stage: "Site & time",
    title: "Check where and when",
    icon: "pin",
    report: (s) => {
      const skew = clockSkew(s.clock, s.clockReceived);
      if (skew == null || !s.config?.config.observer || s.connection !== "open") return { label: "Pending" };
      if (Math.abs(skew) >= 2) return { label: "Clock differs", tone: "warn" };
      return s.clock?.live ? { label: "Site set · clock in sync", tone: "ok" } : { label: "Simulated time" };
    },
    body: () => <StepSite />,
  },
  {
    id: "level",
    stage: "Level & home",
    title: "Level the base, then home",
    icon: "compass",
    report: (s) => {
      if (!connected(s)) return { label: "Pending" };
      if (homing(s.mount)) return { label: "Homing…" };
      return s.mount?.driver.homed ? { label: "Homed", tone: "ok" } : { label: "Home pending" };
    },
    body: () => <StepLevel />,
  },
  {
    id: "moves",
    stage: "Test moves",
    title: "Calibration moves",
    icon: "remote",
    report: (_, marks) => {
      const count = RANGE_STOPS.filter((s) => marks[`stop-${s.id}`]).length;
      if (marks.direction && count === RANGE_STOPS.length) return { label: "Direction & range checked", tone: "ok" };
      if (count) return { label: `${marks.direction ? "Direction checked · " : ""}${count}/${RANGE_STOPS.length} range stops` };
      if (marks.direction) return { label: "Direction checked" };
      return { label: marks["tracking-seen"] ? "Tracking observed" : "Pending" };
    },
  },
  {
    id: "align",
    stage: "Align",
    title: "Align on the stars",
    icon: "sparkle",
    report: (s) => {
      const count = s.mount?.pointing_model.points.length ?? 0;
      if (!count) return { label: "Pending" };
      return { label: `${count} alignment ${count === 1 ? "point" : "points"}`, tone: "ok" };
    },
  },
  {
    id: "ready",
    stage: "Ready",
    title: "Clear for observing",
    icon: "check",
    report: () => ({ label: "" }),
  },
];

export function Preflight({
  closing,
  onClose,
  onOpenSettings,
  onGuide,
}: {
  closing: boolean;
  onClose: () => void;
  onOpenSettings: (t: SettingsTab) => void;
  onGuide: () => void;
}) {
  const [step, setStep] = useState(0);
  const [marks, setMarks] = useState<Record<string, boolean>>({});
  const [calibration, setCalibration] = useState(0);
  const [rangeTarget, setRangeTarget] = useState<string | null>(null);
  const [requestingRange, setRequestingRange] = useState(false);
  const [rangeNotice, setRangeNotice] = useState<string | null>(null);
  const [alignmentStar, setAlignmentStar] = useState<AlignStar | null>(null);
  const [stopNotice, setStopNotice] = useState<string | null>(null);
  const rangePending = useRef(false);
  const st = useStore((s) => s);
  const primary = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const first = useRef(true);
  useEffect(() => {
    if (closing) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [closing, onClose]);
  useEffect(() => {
    // Focus the main button when the tour opens; on later steps move focus to the new heading (screen readers).
    if (first.current) primary.current?.focus();
    else heading.current?.focus();
    first.current = false;
  }, [step]);
  const mark = useCallback((id: string) => setMarks((m) => (m[id] ? m : { ...m, [id]: true })), []);
  useEffect(() => {
    if (!rangeTarget || requestingRange) return;
    const stop = RANGE_STOPS.find((stop) => stop.id === rangeTarget);
    if (connected(st) && stop && arrivedAt(st.mount, stop)) {
      mark(`stop-${rangeTarget}`);
      setRangeTarget(null);
    }
  }, [st, rangeTarget, requestingRange, mark]);
  const ctx: Ctx = {
    marks,
    mark,
    openSettings: (t) => {
      onClose();
      onOpenSettings(t);
    },
    openGuide: () => {
      onClose();
      onGuide();
    },
  };
  const def = STEPS[step];
  const rangeVisible = def.id === "moves" && CALIBRATION[calibration].id === "range";
  const nextStop = RANGE_STOPS.find((stop) => !marks[`stop-${stop.id}`]);
  const canPickStop = !closing && rangeVisible && !requestingRange && isController(st)
    && !motionBlock(st) && st.mount?.mode !== "slewing";
  const pickStop = async (id: string) => {
    const state = getState();
    if (!canPickStop || id !== nextStop?.id || rangePending.current || !isController(state) || motionBlock(state) || state.mount?.mode === "slewing") return;
    rangePending.current = true;
    setRangeNotice(null);
    setRangeTarget(id);
    setRequestingRange(true);
    const result = await command("goto", { target: id, track: false }, true);
    rangePending.current = false;
    setRequestingRange(false);
    if (result.ok) {
      select(null);
    } else {
      setRangeTarget(null);
      setRangeNotice(/sun|solar/i.test(result.message ?? "")
        ? "This route is too close to the Sun. Choose another stop."
        : "The mount could not reach that position. Choose another stop or check the connection.");
    }
  };
  const advance = () => {
    if (def.id === "moves" && calibration < CALIBRATION.length - 1) {
      setCalibration(calibration + 1);
      return;
    }
    if (def.id === "connect") {
      const s = getState();
      if (connected(s) && canControl(s) && s.control && !s.control.controller) requestControl(false);
    }
    setStep(step + 1);
  };
  const back = () => {
    if (def.id === "moves" && calibration > 0) setCalibration(calibration - 1);
    else setStep(step - 1);
  };
  const emergencyStop = async () => {
    const s = getState();
    const practise = def.id === "safety" && s.config?.capabilities.simulated && s.mount?.mode !== "emergency_stop";
    const result = await command("estop", {}, true);
    setStopNotice(result.ok ? null : "E-STOP could not be sent. Check the mount connection.");
    if (practise && result.ok) mark("estop-practice");
  };
  const last = step === STEPS.length - 1;
  const reports = STEPS.map((s) => s.report(st, marks));
  const blocked = last ? motionBlock(st) ?? (isController(st) ? null : canControl(st) ? "Take control before commanding the mount." : "This account has view-only access.") : null;
  const title = blocked ? "Review preflight" : def.title;
  return (
    <div className="tour" data-step={def.id} role="dialog" aria-modal="true" aria-labelledby="tour-title" data-state={closing ? "closing" : "open"} aria-hidden={closing || undefined}>
      <PreflightScene step={def.id} marks={marks} stops={RANGE_STOPS} showRangeStops={rangeVisible} activeRangeStop={canPickStop ? nextStop?.id : undefined}
        onPickStop={(id) => void pickStop(id)} alignmentStar={alignmentStar} />
      <header className="tour-top">
        <div className="tour-brand">
          <Logo size={24} />
          <span>Preflight check</span>
        </div>
        <ol className="tour-stages" aria-label="Steps">
          {STEPS.map((s, i) => {
            const ok = reports[i].tone === "ok";
            return (
              <li key={s.id} className={`${i === step ? "cur" : ""}${ok ? " done" : ""}${i < step ? " past" : ""}`}>
                <button onClick={() => setStep(i)} aria-current={i === step ? "step" : undefined} aria-label={`Step ${i + 1}: ${s.stage}${ok ? " (checked)" : ""}`}>
                  <span className="tour-dot" aria-hidden="true">
                    {ok ? <Icon name="check" size={10} /> : null}
                  </span>
                  <span className="tour-stage-name">{s.stage}</span>
                </button>
              </li>
            );
          })}
        </ol>
        <div className="tour-header-actions">
          <button className="estop" onClick={() => void emergencyStop()}>E-STOP</button>
          <button className="ghost" onClick={onClose} aria-label="Exit preflight" title="Exit preflight">Exit</button>
        </div>
      </header>
      <div className="tour-work">
        <main className="tour-main" key={def.id}>
          <div className="tour-col">
            <section className="tour-copy">
              <h1 id="tour-title" ref={heading} tabIndex={-1}>
                {title}
              </h1>
            </section>
            <section className="tour-panel">
              {stopNotice && <p className="tour-note warn" role="status">{stopNotice}</p>}
              {last ? <StepReady c={ctx} reports={reports} blocked={blocked} onJump={setStep} /> : def.body?.(ctx)}
              {def.id === "moves" && <StepMoves c={ctx} index={calibration} onNext={advance} nextStop={nextStop}
                rangeTarget={rangeTarget} requestingRange={requestingRange} rangeNotice={rangeNotice} onPickStop={(id) => void pickStop(id)} />}
              {def.id === "align" && (
                <>
                  <PreflightAlignment motionBlock={motionBlock} onStar={setAlignmentStar} />
                  {motionBlock(st) && <p className="tour-note warn">{motionBlock(st)}</p>}
                  <NeedControl />
                </>
              )}
            </section>
          </div>
        </main>
        <footer className="tour-foot">
          <button className="tour-back" onClick={back} disabled={step === 0}>
            <Icon name="left" /> Back
          </button>
          {last ? (
            <button ref={primary} className="primary big" onClick={onClose}>
              {blocked ? "Open workspace" : "Start observing"}
            </button>
          ) : (
            <button ref={primary} className="primary big" onClick={advance}>
              Continue <Icon name="right" />
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
