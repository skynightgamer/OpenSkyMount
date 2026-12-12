// The startup preflight (D60) guides the operator through the mount setup over a live 3D stage (D61).
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { fixedAngle, formatDateTime, zoneLabel } from "../format";
import PreflightScene from "../mount/PreflightScene";
import { type MountSnapshot, type State, canControl, command, getState, isController, requestControl, select, simNow, toast, useStore } from "../store";
import { Icon, Logo, type IconName } from "./Icon";
import { ManualPad } from "./Panels";
import { AlignmentTools } from "./Planner";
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
        <div className="pass-tear" aria-hidden="true" />
        <div className="pass-row">
          <span>
            <span className="pass-label">Control</span>
            <span className="pass-ctl">{ctl ? "This device drives the mount" : other ? `${other} drives the mount` : !allowed ? "View only (observer account)" : online && driver?.connected ? "Continue to take control" : "Waiting for the mount"}</span>
          </span>
          {allowed && other && online && driver?.connected && (
            <button onClick={() => confirm(`Take control from ${other}?`) && requestControl(true)}>
              Take over
            </button>
          )}
          {ctl && <Status ok>You</Status>}
        </div>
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
            <button className="primary" disabled={!ctl} onClick={() => command("reset")}>
              Reset E-STOP
            </button>
          </div>
        ) : simulated && !c.marks["estop-reset"] && <p>Try E-STOP in the header, then reset it here.</p>}
        {estopped && <NeedControl />}
      </div>
    </>
  );
}

// ------------------------------------------------------------------ 3. site and time
function StepSite() {
  const site = useStore((s) => s.config?.config.observer);
  const ctl = useStore((s) => isController(s));
  const clock = useStore((s) => s.clock);
  const received = useStore((s) => s.clockReceived);
  const zone = useStore((s) => s.prefs.timeZone);
  const warp = useStore((s) => !!s.config?.capabilities.supports_time_warp);
  const sunAlt = useSunAlt();
  const [draft, setDraft] = useState<NonNullable<typeof site> | null>(null);
  const [saving, setSaving] = useState(false);
  const skew = clockSkew(clock, received);
  const skewOk = skew != null && Math.abs(skew) < 2;
  return (
    <>
      <div className="tour-card">
        <div className="tour-card-head">
          <strong>{site?.name ?? "Waiting for location"}</strong>
          {site && !draft && <button onClick={() => setDraft(site)}>Edit location</button>}
        </div>
        {site && <p>{Math.abs(site.latitude).toFixed(3)}° {site.latitude >= 0 ? "N" : "S"} · {Math.abs(site.longitude).toFixed(3)}° {site.longitude >= 0 ? "E" : "W"} · {site.elevation_m} m</p>}
        {draft && (
          <form className="tour-location" onSubmit={async (e) => {
            e.preventDefault();
            setSaving(true);
            const result = await command("set_config", { observer: draft });
            setSaving(false);
            if (result.ok) setDraft(null);
          }}>
            <LocationPage obs={draft} setObs={(obs) => setDraft((current) => current && obs)} />
            <div className="tour-actions">
              <button type="submit" className="primary" disabled={!ctl || saving}>{saving ? "Saving…" : "Save location"}</button>
              <button type="button" disabled={saving} onClick={() => setDraft(null)}>Cancel</button>
            </div>
          </form>
        )}
      </div>
      <div className="tour-card">
        <div className="tour-card-head">
          <strong>{clock?.live ? "Observing time" : clock ? "Simulated time" : "Waiting for time"}</strong>
          {clock && <Status ok={skewOk}>{skew == null ? "Checking clock…" : skewOk ? "Clock in sync" : "Clock differs"}</Status>}
        </div>
        {clock && <p>{formatDateTime(clock.time, zone)} {zoneLabel(clock.time, zone)}{sunAlt == null ? "" : ` · ${sunAlt < -12 ? "Dark" : sunAlt < 0 ? "Twilight" : "Sun up"}`}</p>}
        {clock && !clock.live && warp && <div className="tour-actions"><button onClick={() => command("set_clock", { live: true })} disabled={!ctl}>Use live time</button></div>}
      </div>
      {skew != null && !skewOk && (
        <p className="tour-note warn">
          The server and this device differ by {Math.abs(skew).toFixed(0)} seconds. Check automatic time on the server computer.
        </p>
      )}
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
            await command("home");
            setRequesting(false);
          }}>
            <Icon name="compass" /> Home mount
          </button>
          <button className="stop" onClick={() => command("stop")}>
            Stop
          </button>
        </div>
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
  { id: "direction", label: "Direction" },
  { id: "range", label: "Cable range" },
  { id: "tracking", label: "Tracking" },
  { id: "backlash", label: "Backlash" },
] as const;
type Calibration = typeof CALIBRATION[number]["id"];

function StepMoves({
  c,
  active,
  onSelect,
  rangeTarget,
  requestingRange,
  onPickStop,
}: {
  c: Ctx;
  active: Calibration;
  onSelect: (id: Calibration) => void;
  rangeTarget: string | null;
  requestingRange: boolean;
  onPickStop: (id: string) => void;
}) {
  const m = useStore((s) => s.mount);
  const ctl = useStore(isController);
  const blocked = useStore(motionBlock);
  const simulated = useStore((s) => !!s.config?.capabilities.simulated);
  const origin = useRef<MountSnapshot["position"] | null>(null);
  const lookup = useRef<AbortController | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [trackingTarget, setTrackingTarget] = useState<string | null>(null);
  const mark = c.mark;
  const slewing = m?.mode === "slewing";
  const canMove = ctl && !blocked && !slewing && !requestingRange;
  const target = trackingTarget && m?.target?.id === trackingTarget ? m.target : null;
  const tracking = m?.mode === "tracking" && !!target;
  const directionSeen = c.marks["moved-alt"] && c.marks["moved-az"];
  const rangeCount = RANGE_STOPS.filter((s) => c.marks[`stop-${s.id}`]).length;
  const nextStop = RANGE_STOPS.find((s) => !c.marks[`stop-${s.id}`]);
  const activeStop = RANGE_STOPS.find((s) => s.id === rangeTarget);
  const movingToStop = activeStop && slewing && m.target?.kind === "altaz"
    && m.target.alt === activeStop.alt && azDiff(m.target.az, activeStop.az) < 0.01;
  const speed = Math.min(0.5, m?.limits.max_rate ?? 0.5);
  useEffect(() => {
    if (active !== "direction" || !m) {
      origin.current = null;
      return;
    }
    const position = m.position;
    if (m.mode !== "manual") {
      origin.current = position;
      return;
    }
    const start = origin.current ?? (origin.current = position);
    if (Math.abs(position.alt_axis - start.alt_axis) > 0.3) mark("moved-alt");
    if (azDiff(position.az_axis, start.az_axis) > 0.3) mark("moved-az");
  }, [active, m, mark]);
  useEffect(() => {
    if (tracking) mark("tracking-seen");
  }, [tracking, mark]);
  useEffect(() => {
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
    try {
      const now = simNow();
      const r = await fetch(`/api/tonight?t=${now}&kind=star&min_alt=30&limit=10`, { signal: search.signal });
      if (!r.ok) throw new Error("star lookup failed");
      const d = (await r.json()) as { targets: { id: string; name: string; above_from: number; above_until: number }[] };
      if (search.signal.aborted) return;
      const t = d.targets.find((x) => x.above_from <= now + 60 && x.above_until >= now + 600);
      if (!t) return toast("No bright star is high enough right now", "error");
      const state = getState();
      if (!isController(state) || motionBlock(state) || state.mount?.mode === "slewing") return;
      const result = await command("goto", { target: t.id, track: true });
      if (search.signal.aborted || !result.ok) return;
      select(t.id, true);
      setTrackingTarget(t.id);
    } catch {
      if (!search.signal.aborted) toast("Could not choose a tracking star", "error");
    } finally {
      lookup.current = null;
      if (!search.signal.aborted) setChoosing(false);
    }
  };

  return (
    <>
      <div className="tour-calibration-nav" role="group" aria-label="Calibration tests">
        {CALIBRATION.map(({ id, label }) => (
          <button key={id} className={id === active ? "sel" : ""} aria-pressed={id === active} onClick={() => onSelect(id)}>
            {label}
          </button>
        ))}
      </div>
      <section className="tour-card tour-calibration" aria-label={CALIBRATION.find((test) => test.id === active)?.label}>
        {active === "direction" && (
          <>
            <div className="tour-card-head">
              <strong>Check both axes</strong>
              <span className="tour-chips">
                <Status ok={!!c.marks["moved-alt"]}>Altitude</Status>
                <Status ok={!!c.marks["moved-az"]}>Azimuth</Status>
              </span>
            </div>
            <p>Hold <strong>↑</strong> to lift the tube. Hold <strong>→</strong> to turn it clockwise as viewed from above. Watch the mount as each axis moves.</p>
            <ManualPad enabled={canMove && !choosing} speed={speed} />
            <div className="tour-actions">
              {c.marks.direction ? <Status ok>Direction confirmed</Status> : (
                <button disabled={!directionSeen} onClick={() => { mark("direction"); onSelect("range"); }}>Both axes moved as expected</button>
              )}
            </div>
          </>
        )}
        {active === "range" && (
          <>
            <div className="tour-card-head">
              <strong>Watch the cable run</strong>
              <Status ok={rangeCount === RANGE_STOPS.length}>{rangeCount}/{RANGE_STOPS.length} reached</Status>
            </div>
            <p>Choose a position here or on the 3D view. Watch the cables and the tube while the mount moves.</p>
            <div className="tour-stops">
              {RANGE_STOPS.map((stop) => (
                <button key={stop.id} disabled={!canMove || choosing} className={stop === nextStop ? "primary" : ""} onClick={() => onPickStop(stop.id)}>
                  {c.marks[`stop-${stop.id}`] && <Icon name="check" size={14} />}
                  {stop.label}
                </button>
              ))}
            </div>
            {activeStop && (requestingRange || movingToStop) && (
              <span role="status" className="tour-hint">Moving to {activeStop.label}</span>
            )}
            {!nextStop && <div className="tour-actions"><button onClick={() => onSelect("tracking")}>Try tracking</button></div>}
          </>
        )}
        {active === "tracking" && (
          <>
            <div className="tour-card-head">
              <strong>Follow a bright star</strong>
              {target && (tracking || slewing) && <Status ok={tracking} busy={slewing}>{tracking ? "Tracking" : "Slewing…"}</Status>}
            </div>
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
            <strong>Check for gear slack</strong>
            <p>Hold an arrow until the view moves, then hold the opposite arrow. Watch for a pause before it moves again. Repeat on the other axis.</p>
            <ManualPad enabled={canMove && !choosing} speed={Math.min(speed, 0.05)} />
            {simulated && <p>You can adjust simulated backlash in Settings → Simulator.</p>}
          </>
        )}
        <div className="tour-actions">
          <button className="stop" onClick={() => {
            lookup.current?.abort();
            setChoosing(false);
            void command("stop");
          }}>Stop</button>
        </div>
      </section>
      {blocked && <p className="tour-note warn">{blocked}</p>}
      <NeedControl />
    </>
  );
}

// ------------------------------------------------------------------ 6. align
function StepAlign() {
  const model = useStore((s) => s.mount?.pointing_model);
  const ctl = useStore(isController);
  const blocked = useStore(motionBlock);
  const [speed, setSpeed] = useState(0.05);
  const n = model?.points.length ?? 0;
  const arc = (deg: number | null | undefined) => (deg == null ? "—" : deg < 1 / 60 ? `${(deg * 3600).toFixed(0)}″` : `${(deg * 60).toFixed(1)}′`);
  return (
    <>
      <AlignmentTools
        startLabel="Start alignment"
        motionBlocked={!!blocked}
        pad={
          <div className="tour-align-pad">
            <ManualPad enabled={ctl && !blocked} speed={speed} />
            <div className="seg" role="radiogroup" aria-label="Centring speed">
              {[0.05, 0.5].map((r) => (
                <button key={r} role="radio" aria-checked={speed === r} className={speed === r ? "sel" : ""} onClick={() => setSpeed(r)}>
                  {r}°/s
                </button>
              ))}
            </div>
          </div>
        }
      />
      <div className="tour-actions">
        <button className="stop" onClick={() => command("stop")}>
          Stop
        </button>
      </div>
      {n > 0 && (
        <div className="tour-stats three">
          <div>
            <small>Stars</small>
            <strong>{n}</strong>
          </div>
          <div>
            <small>RMS error</small>
            <strong>{n > 1 ? arc(model?.rms) : "—"}</strong>
          </div>
          <div>
            <small>Base tilt</small>
            <strong>{model && n >= model.tilt_min_points ? `${model.tilt.toFixed(2)}°` : "Not fitted"}</strong>
          </div>
        </div>
      )}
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
    body: () => <StepAlign />,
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
  const [calibration, setCalibration] = useState<Calibration>("direction");
  const [rangeTarget, setRangeTarget] = useState<string | null>(null);
  const [requestingRange, setRequestingRange] = useState(false);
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
  const pickStop = async (id: string) => {
    if (closing || requestingRange) return;
    setCalibration("range");
    const s = getState();
    if (!isController(s)) return toast(canControl(s) ? "Take control of the mount first" : "Your account is view only", "error");
    const blocked = motionBlock(s);
    if (blocked) return toast(blocked, "error");
    if (s.mount?.mode === "slewing") return toast("Wait for the current slew or press Stop", "error");
    setRangeTarget(id);
    setRequestingRange(true);
    const a = await command("goto", { target: id, track: false });
    setRequestingRange(false);
    if (a.ok) select(null);
    else setRangeTarget(null);
  };
  const advance = () => {
    if (def.id === "connect") {
      const s = getState();
      if (connected(s) && canControl(s) && s.control && !s.control.controller) requestControl(false);
    }
    setStep(step + 1);
  };
  const emergencyStop = async () => {
    const s = getState();
    const practise = def.id === "safety" && s.config?.capabilities.simulated && s.mount?.mode !== "emergency_stop";
    const result = await command("estop");
    if (practise && result.ok) mark("estop-practice");
  };
  const last = step === STEPS.length - 1;
  const reports = STEPS.map((s) => s.report(st, marks));
  const blocked = last ? motionBlock(st) ?? (isController(st) ? null : canControl(st) ? "Take control before commanding the mount." : "This account has view-only access.") : null;
  const title = blocked ? "Review preflight" : def.title;
  const progress = step / (STEPS.length - 1);
  return (
    <div className="tour" role="dialog" aria-modal="true" aria-labelledby="tour-title" data-state={closing ? "closing" : "open"} aria-hidden={closing || undefined}>
      <PreflightScene step={def.id} marks={marks} stops={RANGE_STOPS} onPickStop={(id) => void pickStop(id)} />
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
      <main className="tour-main" key={def.id}>
        <div className="tour-col">
          <section className="tour-copy">
            <h1 id="tour-title" ref={heading} tabIndex={-1}>
              {title}
            </h1>
          </section>
          <section className="tour-panel">
            {last ? <StepReady c={ctx} reports={reports} blocked={blocked} onJump={setStep} /> : def.body?.(ctx)}
            {def.id === "moves" && <StepMoves c={ctx} active={calibration} onSelect={setCalibration} rangeTarget={rangeTarget} requestingRange={requestingRange} onPickStop={(id) => void pickStop(id)} />}
          </section>
        </div>
      </main>
      <footer className="tour-foot">
        <button className="tour-back" onClick={() => setStep(step - 1)} disabled={step === 0}>
          <Icon name="left" /> Back
        </button>
        <div className="tour-ruler" aria-hidden="true">
          <div className="tour-ticks" />
          <div className="tour-pointer" style={{ left: `${progress * 100}%` }} />
        </div>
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
  );
}
