// Startup tour ("Preflight", D60): a full-screen, step-by-step check that runs every time the app opens (it can be
// turned off on its last page), over a live 3D stage of the mount whose camera follows the steps (D61, PreflightScene). Connect the telescope, practise the stops, check site and time, level and home, try a
// few slow calibration moves, then align on stars. Each step reads the live state where it can (link, control, E-STOP,
// homed, axis motion, alignment points), so the ticks follow what really happened; the physical checks (level,
// balance, cables) are the person's own ticks, because software cannot see them.
import { type ReactNode, useEffect, useRef, useState } from "react";
import { fixedAngle } from "../format";
import PreflightScene from "../mount/PreflightScene";
import { type MountSnapshot, canControl, command, getState, isController, requestControl, select, simNow, toast, useStore } from "../store";
import { Icon, Logo, type IconName } from "./Icon";
import { ManualPad } from "./Panels";
import type { SettingsTab } from "./Settings";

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
  if (!m || m.mode === "slewing" || t?.kind !== "altaz") return false;
  const near = (alt: number, az: number) => Math.abs(alt - stop.alt) < 1 && azDiff(az, stop.az) < 1;
  return near(t.alt, t.az) && near(m.position.alt, m.position.az);
}

interface Ctx {
  /** Mark a check by id (physical checks the person ticks, or events seen during this tour). */
  marks: Record<string, boolean>;
  mark: (id: string, on?: boolean) => void;
  openSettings: (t: SettingsTab) => void;
  close: () => void;
  openGuide: () => void;
  openAlignment: () => void;
}

interface StepDef {
  id: string;
  stage: string;
  title: string;
  lead: string;
  icon: IconName;
  done: (s: ReturnType<typeof getState>, marks: Record<string, boolean>) => boolean;
  body: (c: Ctx) => ReactNode;
}

const LATCHED = ["emergency_stop", "fault", "disconnected"];

// ------------------------------------------------------------------ small parts
function Check({ id, c, children, hint }: { id: string; c: Ctx; children: ReactNode; hint?: ReactNode }) {
  const on = !!c.marks[id];
  return (
    <li className={`tour-check${on ? " on" : ""}`}>
      <label>
        <input type="checkbox" checked={on} onChange={() => c.mark(id, !on)} />
        <span className="tour-box" aria-hidden="true">
          {on && <Icon name="check" size={13} />}
        </span>
        <span>
          {children}
          {hint && <small>{hint}</small>}
        </span>
      </label>
    </li>
  );
}

function Status({ ok, children, busy = false }: { ok: boolean; busy?: boolean; children: ReactNode }) {
  return <span className={`tour-status${ok ? " ok" : busy ? " busy" : ""}`}>{children}</span>;
}

function NeedControl() {
  const ctl = useStore((s) => isController(s));
  const allowed = useStore((s) => canControl(s));
  const other = useStore((s) => (s.control?.controller && !isController(s) ? s.control.controller_name : null));
  if (ctl) return null;
  if (!allowed) return <p className="tour-note">Your account is view only. You can read along; an operator has to make the moves.</p>;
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
  }, [epoch]);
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
  const other = control?.controller && !ctl ? control.controller_name : null;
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
            <span className="pass-ctl">{ctl ? "This device drives the mount" : other ? `${other} drives the mount` : allowed ? "Nobody is driving" : "View only (observer account)"}</span>
          </span>
          {allowed && !ctl && (
            <button className="primary" onClick={() => (other ? confirm(`Take control from ${other}?`) && requestControl(true) : requestControl(false))}>
              {other ? "Take over" : "Take control"}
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
  const ctl = useStore((s) => isController(s));
  const simulated = useStore((s) => !!s.config?.capabilities.simulated);
  const az = useStore((s) => s.mount?.limits);
  const estopped = mode === "emergency_stop";
  useEffect(() => {
    if (estopped) c.mark("estop-pressed");
    else if (c.marks["estop-pressed"] && mode && !LATCHED.includes(mode)) c.mark("estop-reset");
  }, [estopped, mode]);
  return (
    <>
      <ul className="tour-checks">
        <Check id="clear" c={c} hint="People, walls, the tripod legs and the pier.">
          Nothing is within reach of the tube's swing
        </Check>
        <Check id="cables" c={c} hint={az ? `Azimuth may turn ${az.az_min.toFixed(0)}° to +${az.az_max.toFixed(0)}° from north before it must unwind.` : undefined}>
          Cables hang loose, with slack for more than a full turn
        </Check>
        {!simulated && (
          <Check id="power" c={c} hint="Software E-STOP needs a working link; a hardware switch does not.">
            The power switch or a hardware stop is within reach
          </Check>
        )}
      </ul>
      <div className="tour-card">
        <div className="tour-card-head">
          <strong>Practise E-STOP</strong>
          <Status ok={!!c.marks["estop-reset"]}>{c.marks["estop-reset"] ? "Practised" : estopped ? "Stopped" : "Not yet"}</Status>
        </div>
        <p>
          E-STOP halts both axes at once from any phone or computer, even without control, and blocks motion until the
          driving device presses Reset. <strong>Stop</strong> brakes smoothly and ends GoTo and tracking.
        </p>
        <div className="tour-actions">
          {estopped ? (
            <button className="primary" disabled={!ctl} onClick={() => command("reset")}>
              Reset
            </button>
          ) : (
            <button className="estop tour-estop" onClick={() => command("estop")}>
              E-STOP
            </button>
          )}
          <span className="tour-hint">{estopped ? (ctl ? "Motion is blocked. Press Reset to release it." : "Motion is blocked until the driving device presses Reset.") : "Press it now: nothing is moving."}</span>
        </div>
      </div>
    </>
  );
}

// ------------------------------------------------------------------ 3. site and time
function StepSite(c: Ctx) {
  const site = useStore((s) => s.config?.config.observer);
  const ctl = useStore((s) => isController(s));
  const clock = useStore((s) => s.clock);
  const received = useStore((s) => s.clockReceived);
  const sunAlt = useSunAlt();
  const [busy, setBusy] = useState(false);
  // Server wall clock minus this device's clock (the link delay adds a little).
  const skew = clock ? clock.wall + (performance.now() / 1000 - received) - Date.now() / 1000 : null;
  const skewOk = skew != null && Math.abs(skew) < 2;
  const useMine = () => {
    if (!navigator.geolocation) return toast("This browser cannot share its location", "error");
    setBusy(true);
    navigator.geolocation.getCurrentPosition(
      async (p) => {
        const r = await command("set_config", {
          observer: { latitude: +p.coords.latitude.toFixed(4), longitude: +p.coords.longitude.toFixed(4), elevation_m: Math.round(p.coords.altitude ?? site?.elevation_m ?? 0), name: "My location" },
        });
        setBusy(false);
        if (r.ok) toast("Location saved");
      },
      (e) => {
        setBusy(false);
        toast(`Location unavailable: ${e.message}`, "error");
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
      <p className="tour-fact">
        <Icon name="pin" /> {site ? `${site.name} · ${site.elevation_m} m above sea level` : "…"}
      </p>
      {skew != null && !skewOk && (
        <p className="tour-note warn">
          The server's clock and this device's clock differ by {Math.abs(skew).toFixed(0)} s. One minute of clock error moves the
          sky by up to 15′: set the server computer's time automatically (NTP).
        </p>
      )}
      {clock && !clock.live && <p className="tour-note">The simulator clock is not live (it runs at {clock.rate}× from a chosen time). Use the Time section to go back to live time.</p>}
      <div className="tour-actions">
        <button className="primary" onClick={useMine} disabled={!ctl || busy}>
          {busy ? "Locating…" : "Use this device's location"}
        </button>
        <button onClick={() => c.openSettings("location")}>Enter coordinates…</button>
      </div>
      <ul className="tour-checks">
        <Check id="site-ok" c={c}>
          Location and time look right
        </Check>
      </ul>
      <NeedControl />
    </>
  );
}

// ------------------------------------------------------------------ 4. level and home
function StepLevel(c: Ctx) {
  const m = useStore((s) => s.mount);
  const ctl = useStore((s) => isController(s));
  const simulated = useStore((s) => !!s.config?.capabilities.simulated);
  const homing = m?.mode === "homing" || !!m?.driver.homing;
  const latched = LATCHED.includes(m?.mode ?? "disconnected");
  return (
    <>
      <ul className="tour-checks">
        <Check id="level" c={c} hint="A tilted base puts errors all over the sky. A three-star alignment can correct a small tilt later.">
          The base is level (check with a bubble level)
        </Check>
        <Check id="balance" c={c} hint="With the clutch loose, the tube should stay where you leave it.">
          The payload is balanced on the altitude axis
        </Check>
        <Check id="clamps" c={c}>
          Clamps and clutches are tight
        </Check>
      </ul>
      <div className="tour-card">
        <div className="tour-card-head">
          <strong>Home position</strong>
          <Status ok={!!m?.driver.homed && !homing} busy={homing}>
            {homing ? "Homing…" : m?.driver.homed ? "Homed" : "Not homed"}
          </Status>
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
        <p>
          {simulated
            ? "The simulator's home is altitude 0°, azimuth 0°: tube level, pointing north. It starts there; press Home to watch it drive back."
            : "Home drives each axis to its home switch and resets the step counters, so the mount knows where its axes are."}
        </p>
        <div className="tour-actions">
          <button className="primary" disabled={!ctl || latched || homing} onClick={() => command("home")}>
            <Icon name="compass" /> Home the mount
          </button>
          <button className="stop" onClick={() => command("stop")}>
            Stop
          </button>
        </div>
      </div>
      <NeedControl />
    </>
  );
}

// ------------------------------------------------------------------ 5. calibration moves
function StepMoves(c: Ctx) {
  const m = useStore((s) => s.mount);
  const ctl = useStore((s) => isController(s));
  const maxRate = useStore((s) => s.mount?.limits.max_rate ?? 5);
  const latched = LATCHED.includes(m?.mode ?? "disconnected");
  const origin = useRef<{ alt: number; az: number } | null>(null);
  const [busy, setBusy] = useState(false);
  // Axis motion seen during this step (by the manual pad or anything else).
  useEffect(() => {
    if (!m) return;
    if (!origin.current) origin.current = { alt: m.position.alt, az: m.position.az };
    if (Math.abs(m.position.alt - origin.current.alt) > 0.3) c.mark("moved-alt");
    if (azDiff(m.position.az, origin.current.az) > 0.3) c.mark("moved-az");
    for (const stop of RANGE_STOPS) if (arrivedAt(m, stop)) c.mark(`stop-${stop.id}`);
  }, [m]);
  const goStop = async (id: string) => {
    const a = await command("goto", { target: id, track: false });
    if (a.ok) select(null);
  };
  const trackStar = async () => {
    setBusy(true);
    try {
      const now = simNow();
      const r = await fetch(`/api/tonight?t=${now}&kind=star&min_alt=30&limit=10`);
      const d = (await r.json()) as { targets: { id: string; name: string; above_from: number; above_until: number }[] };
      const t = d.targets.find((x) => x.above_from <= now + 60 && x.above_until >= now + 600);
      if (!t) return toast("No bright star is high enough right now", "error");
      select(t.id, true);
      const a = await command("goto", { target: t.id, track: true });
      if (a.ok) toast(`Slewing to ${t.name}, then tracking`);
    } catch {
      toast("Could not reach the server", "error");
    } finally {
      setBusy(false);
    }
  };
  const speed = Math.min(0.5, maxRate);
  return (
    <>
      <ol className="tour-legs">
        <li>
          <div className="tour-leg-head">
            <strong>Direction check</strong>
            <span className="tour-chips">
              <Status ok={!!c.marks["moved-alt"]}>Alt</Status>
              <Status ok={!!c.marks["moved-az"]}>Az</Status>
            </span>
          </div>
          <p>
            Hold <strong>▲</strong>: the tube should rise. Hold <strong>▶</strong>: it should turn clockwise seen from above (north
            toward east). If an axis goes the wrong way, stop and reverse that motor's direction in the controller.
          </p>
          <ManualPad enabled={ctl && !latched} speed={speed} />
          <ul className="tour-checks">
            <Check id="direction" c={c}>
              Both axes moved the right way
            </Check>
          </ul>
        </li>
        <li>
          <div className="tour-leg-head">
            <strong>Range and cable run</strong>
            <span className="tour-chips">{RANGE_STOPS.filter((s) => c.marks[`stop-${s.id}`]).length}/{RANGE_STOPS.length}</span>
          </div>
          <p>Send the mount around the sky and watch the cables and the tube's clearance at each stop. Press Stop if anything snags.</p>
          <div className="tour-stops">
            {RANGE_STOPS.map((s) => (
              <button key={s.id} disabled={!ctl || latched} className={c.marks[`stop-${s.id}`] ? "sel" : ""} onClick={() => void goStop(s.id)}>
                {c.marks[`stop-${s.id}`] && <Icon name="check" size={14} />}
                {s.label}
              </button>
            ))}
            <button disabled={!ctl || latched} onClick={() => command("home")}>
              Home
            </button>
            <button className="stop" onClick={() => command("stop")}>
              Stop
            </button>
          </div>
        </li>
        <li>
          <div className="tour-leg-head">
            <strong>Backlash</strong>
          </div>
          <p>
            At the slowest speed, nudge one axis one way and then back. The pause before the view moves again is the gear slack.
            Measure it once per axis and enter it as the backlash value (Settings → Simulator; the same values are used as the
            compensation).
          </p>
          <ul className="tour-checks">
            <Check id="backlash" c={c}>
              Backlash measured, or not needed yet
            </Check>
          </ul>
        </li>
        <li>
          <div className="tour-leg-head">
            <strong>Tracking test</strong>
            <Status ok={m?.mode === "tracking"}>{m?.mode === "tracking" ? "Tracking" : "Not tracking"}</Status>
          </div>
          <p>Send the mount to a bright star and let it track for a minute. The pointing error in the status line should stay small and steady.</p>
          <div className="tour-actions">
            <button disabled={!ctl || latched || busy} onClick={() => void trackStar()}>
              <Icon name="target" /> {busy ? "Choosing a star…" : "Track a bright star"}
            </button>
            {m?.mode === "tracking" && m.target && (
              <span className="tour-hint">
                {m.target.name}
                {m.tracking_error != null ? ` · error ${fixedAngle(m.tracking_error).trim()}` : ""}
              </span>
            )}
          </div>
        </li>
      </ol>
      <NeedControl />
    </>
  );
}

// ------------------------------------------------------------------ 6. align
function StepAlign(c: Ctx) {
  const model = useStore((s) => s.mount?.pointing_model);
  const n = model?.points.length ?? 0;
  const arc = (deg: number | null | undefined) => (deg == null ? "—" : deg < 1 / 60 ? `${(deg * 3600).toFixed(0)}″` : `${(deg * 60).toFixed(1)}′`);
  return (
    <>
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
          <strong>{model && n >= model.tilt_min_points ? `${model.tilt.toFixed(2)}°` : "not fitted"}</strong>
        </div>
      </div>
      <ol className="tour-steps-list">
        <li>
          <strong>One star</strong> fixes the zero offset of both axes.
        </li>
        <li>
          <strong>Three or more</strong>, spread around the horizon, also fit the base tilt.
        </li>
        <li>
          For each star: GoTo, centre it with the pad at a slow speed, press <strong>Sync</strong>.
        </li>
      </ol>
      <div className="tour-actions">
        <button className="primary" onClick={c.openAlignment}>
          <Icon name="sparkle" /> {n === 0 ? "Start star alignment" : "Open alignment"}
        </button>
        <span className="tour-hint">Opens the guided alignment, which picks bright stars far apart for you.</span>
      </div>
    </>
  );
}

// ------------------------------------------------------------------ 7. ready
function StepReady({ c, steps, onJump }: { c: Ctx; steps: StepDef[]; onJump: (i: number) => void }) {
  const st = useStore((s) => s);
  const simulated = useStore((s) => !!s.config?.capabilities.simulated);
  const info = useStore((s) => s.authInfo);
  const [atStartup, setAtStartup] = useState(tourAtStartup);
  return (
    <>
      <ul className="tour-manifest">
        {steps.slice(0, -1).map((s, i) => {
          const ok = s.done(st, c.marks);
          return (
            <li key={s.id}>
              <button onClick={() => onJump(i)}>
                <span className={`tour-mf-icon${ok ? " ok" : ""}`}>
                  <Icon name={ok ? "check" : s.icon} size={14} />
                </span>
                <span className="tour-mf-name">{s.stage}</span>
                <span className="tour-mf-state">{ok ? "Checked" : "Skipped"}</span>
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
    lead: "OpenSkyMount drives the mount through the computer that runs its server. Check the link, then take control on this device.",
    icon: "plug",
    done: (s) => s.connection === "open" && !!s.mount?.driver.connected && (isController(s) || !canControl(s)),
    body: (c) => <StepConnect {...c} />,
  },
  {
    id: "safety",
    stage: "Safety",
    title: "Know how to stop",
    lead: "Before the first move: clear the space around the telescope, give the cables slack and practise the stop button once.",
    icon: "shield",
    done: (_, k) => !!k["estop-reset"] && !!k.clear && !!k.cables,
    body: (c) => <StepSafety {...c} />,
  },
  {
    id: "site",
    stage: "Site & time",
    title: "Check where and when",
    lead: "Every star position depends on your location and the clock. A wrong site or a clock that is a minute off puts GoTo off by a lot.",
    icon: "pin",
    done: (_, k) => !!k["site-ok"],
    body: (c) => <StepSite {...c} />,
  },
  {
    id: "level",
    stage: "Level & home",
    title: "Level the base, then home",
    lead: "An alt-az mount assumes its base is level and that it knows where its axes start. Set it up, then send it home.",
    icon: "compass",
    done: (s, k) => !!k.level && !!s.mount?.driver.homed && s.mount.mode !== "homing",
    body: (c) => <StepLevel {...c} />,
  },
  {
    id: "moves",
    stage: "Test moves",
    title: "Calibration moves",
    lead: "A few short, slow moves confirm the wiring, the limits and the cable run before you trust GoTo with the whole sky.",
    icon: "remote",
    done: (_, k) => !!k["moved-alt"] && !!k["moved-az"] && !!k.direction && RANGE_STOPS.filter((s) => k[`stop-${s.id}`]).length >= 2,
    body: (c) => <StepMoves {...c} />,
  },
  {
    id: "align",
    stage: "Align",
    title: "Align on the stars",
    lead: "Home tells the mount where its axes are; alignment tells it where the sky is. Centre a bright star, press Sync, repeat.",
    icon: "sparkle",
    done: (s) => (s.mount?.pointing_model.points.length ?? 0) > 0,
    body: (c) => <StepAlign {...c} />,
  },
  {
    id: "ready",
    stage: "Ready",
    title: "Clear for observing",
    lead: "Here is what this check covered. Anything you skipped can wait; run the check again from the account menu at any time.",
    icon: "check",
    done: () => true,
    body: () => null,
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
  const mark = (id: string, on = true) => setMarks((m) => (!!m[id] === on ? m : { ...m, [id]: on }));
  const ctx: Ctx = {
    marks,
    mark,
    openSettings: (t) => {
      onClose();
      onOpenSettings(t);
    },
    close: onClose,
    openGuide: () => {
      onClose();
      onGuide();
    },
    openAlignment: () => {
      onClose();
      // Open the Alignment section in the control column and bring it into view.
      window.setTimeout(() => {
        const d = document.querySelector<HTMLDetailsElement>("details.alignment");
        if (!d) return;
        d.open = true;
        d.dispatchEvent(new Event("toggle"));
        d.scrollIntoView({ block: "start", behavior: "smooth" });
        d.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
      }, 60);
    },
  };
  // A range stop ring clicked in the 3D stage (Test moves).
  const pickStop = async (id: string) => {
    const s = getState();
    if (!isController(s)) return toast(canControl(s) ? "Take control of the mount first" : "Your account is view only", "error");
    if (LATCHED.includes(s.mount?.mode ?? "disconnected")) return toast("The mount is stopped: reset it first", "error");
    const a = await command("goto", { target: id, track: false });
    if (a.ok) select(null);
  };
  const def = STEPS[step];
  const last = step === STEPS.length - 1;
  const done = def.done(st, marks);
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
            const ok = s.done(st, marks) && i < STEPS.length - 1;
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
        <button className="ghost tour-skip" onClick={onClose}>
          Skip
        </button>
      </header>
      <main className="tour-main" key={def.id}>
        <div className="tour-col">
          <section className="tour-copy">
            <h1 id="tour-title" ref={heading} tabIndex={-1}>
              {def.title}
            </h1>
            <p className="tour-lead">{def.lead}</p>
          </section>
          <section className="tour-panel">{last ? <StepReady c={ctx} steps={STEPS} onJump={setStep} /> : def.body(ctx)}</section>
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
            Start observing
          </button>
        ) : (
          <button ref={primary} className={`big${done ? " primary" : ""}`} onClick={() => setStep(step + 1)}>
            {done ? "Continue" : "Skip for now"} <Icon name="right" />
          </button>
        )}
      </footer>
    </div>
  );
}
