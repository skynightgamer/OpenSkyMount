import { useEffect, useRef, useState } from "react";
import { arcText, centringOffset, nextStarIndex, type AlignStar, type AlignSuggestion } from "../align";
import { command, getState, isController, simNow, useStore, type State } from "../store";
import { Icon } from "./Icon";
import { ManualPad } from "./Panels";

const POINTS = 3;

export function PreflightAlignment({
  motionBlock,
  onStar,
}: {
  motionBlock: (state: State) => string | null;
  onStar: (star: AlignStar | null) => void;
}) {
  const mount = useStore((s) => s.mount);
  const control = useStore(isController);
  const block = useStore(motionBlock);
  const simulated = useStore((s) => !!s.config?.capabilities.simulated);
  const warp = useStore((s) => !!s.config?.capabilities.supports_time_warp);
  const [plan, setPlan] = useState<AlignSuggestion | null>(null);
  const [pending, setPending] = useState<"search" | "slew" | "sync" | "stop" | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [savingPoint, setSavingPoint] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [fast, setFast] = useState(false);
  const lookup = useRef<AbortController | null>(null);
  const slewCanceled = useRef(false);

  const model = mount?.pointing_model;
  const points = model?.points ?? [];
  const stars = plan?.stars ?? [];
  const index = nextStarIndex(stars, points);
  const star = stars[index] ?? null;
  const target = star && mount?.target?.id === star.id ? mount.target : null;
  const reached = !!target && (mount?.mode === "tracking" || (
    (mount?.mode === "manual" || mount?.mode === "idle") && mount.tracking_error != null && mount.tracking_error < 0.5
  ));
  const centering = !!star && sent === star.id && reached;
  const slewing = pending === "slew" || (sent === star?.id && mount?.mode === "slewing");
  const complete = stars.length > 0 && !star;
  const movementEnabled = control && !block && !pending;
  const offset = centering ? centringOffset(mount?.driver.truth ?? null, target) : null;

  useEffect(() => {
    onStar(star);
    return () => onStar(null);
  }, [onStar, star]);
  useEffect(() => () => lookup.current?.abort(), []);
  useEffect(() => {
    if (savingPoint && points.some((point) => point.label === savingPoint)) setSavingPoint(null);
  }, [points, savingPoint]);

  const chooseStars = async (tonight = false) => {
    if (lookup.current) return;
    const search = new AbortController();
    lookup.current = search;
    setPending("search");
    setNotice(null);
    try {
      if (tonight) {
        const response = await fetch(`/api/tonight?t=${simNow()}&limit=1`, { signal: search.signal });
        if (!response.ok) throw new Error();
        const { window } = await response.json() as { window: { start: number } | null };
        if (search.signal.aborted) return;
        if (!window) {
          setNotice("No dark observing window is available here in the next 36 hours.");
          return;
        }
        const result = await command("set_clock", { time: Math.max(simNow(), window.start + 2700) }, true);
        if (!result.ok) throw new Error();
      }
      if (search.signal.aborted) return;
      const response = await fetch(`/api/align_stars?count=${POINTS}`, { signal: search.signal });
      if (!response.ok) throw new Error();
      const suggestion = await response.json() as AlignSuggestion;
      if (search.signal.aborted) return;
      setSent(null);
      setPlan(suggestion);
      if (!suggestion.stars.length) setNotice("No suitable stars are up. Try again after dark.");
    } catch {
      if (!search.signal.aborted) setNotice("Star suggestions are unavailable. Try again when the mount is connected.");
    } finally {
      lookup.current = null;
      if (!search.signal.aborted) setPending(null);
    }
  };

  const slew = async (star: AlignStar) => {
    const state = getState();
    if (!isController(state) || motionBlock(state) || state.mount?.mode === "slewing") return;
    slewCanceled.current = false;
    setPending("slew");
    setNotice(null);
    const result = await command("goto", { target: star.id, track: true }, true);
    if (slewCanceled.current) return;
    setPending(null);
    if (result.ok) setSent(star.id);
    else setNotice("The mount could not slew to this star. Check the mount status or choose stars again.");
  };

  const stop = async () => {
    slewCanceled.current = true;
    setSent(null);
    setPending("stop");
    const result = await command("stop", {}, true);
    setPending(null);
    setNotice(result.ok ? "Slew stopped. You can try this star again." : "Stop could not be sent. Check the mount connection.");
  };

  const sync = async (star: AlignStar) => {
    setPending("sync");
    setNotice(null);
    const result = await command("sync", { target: star.id }, true);
    setPending(null);
    if (result.ok) {
      setSavingPoint(star.name);
      setFast(false);
    } else {
      setNotice("This point could not be saved. Centre the star and try again.");
    }
  };

  return (
    <section className="tour-card tour-align" aria-label="Guided preflight alignment">
      {!star && !complete && (
        <>
          <div className="tour-card-head"><strong>Align with bright stars</strong></div>
          <p>Use three stars spread across the sky. At each one, slew the mount, centre the star, then save the point.</p>
          <div className="tour-actions">
            <button className="primary" disabled={!movementEnabled} onClick={() => void chooseStars()}>
              <Icon name="sparkle" /> {pending === "search" ? "Choosing stars…" : "Start alignment"}
            </button>
            {plan && !plan.dark && warp && <button disabled={!movementEnabled} onClick={() => void chooseStars(true)}>Jump to tonight</button>}
          </div>
        </>
      )}

      {star && (
        <>
          <div className="tour-card-head">
            <div className="tour-align-star">
              <small>Star {index + 1} of {stars.length}</small>
              <strong>{star.name}</strong>
            </div>
            <span className="tour-hint">{(target?.alt ?? star.alt).toFixed(0)}° alt · {(target?.az ?? star.az).toFixed(0)}° az</span>
          </div>
          {!plan?.dark && !sent && (
            <p className="tour-hint">
              The sky is still bright.{warp && <> <button className="linkish" disabled={!movementEnabled} onClick={() => void chooseStars(true)}>Jump to tonight</button></>}
            </p>
          )}
          {centering ? (
            <>
              <p>{simulated ? "Use the arrows to bring the star into the centre of the reticle." : "Use the arrows to centre the star in your eyepiece or camera."}</p>
              <div className="tour-center-controls">
                <div className="tour-center-view">
                  <div className="tour-reticle" aria-hidden="true">
                    {offset && <i style={{
                      left: `${Math.max(9, Math.min(91, 50 - offset.az * 7))}%`,
                      top: `${Math.max(9, Math.min(91, 50 + offset.alt * 7))}%`,
                    }} />}
                  </div>
                  {offset && <small className="tour-hint">{arcText(offset.total / 60)} from centre</small>}
                </div>
                <ManualPad enabled={movementEnabled && !savingPoint} speed={Math.min(fast ? 0.5 : 0.05, mount?.limits.max_rate ?? 0.5)} />
              </div>
              <div className="tour-actions">
                <button className="primary" disabled={!movementEnabled || !!savingPoint} onClick={() => void sync(star)}>
                  <Icon name="check" /> {pending === "sync" || savingPoint ? "Saving point…" : "Sync centred star"}
                </button>
                <button aria-pressed={fast} disabled={!movementEnabled || !!savingPoint} onClick={() => setFast(!fast)}>
                  {fast ? "Coarse speed" : "Fine speed"}
                </button>
              </div>
            </>
          ) : (
            <>
              <p role="status">{slewing ? "The mount is moving to the highlighted star." : "Slew to this star to begin centring."}</p>
              <div className="tour-actions">
                {slewing ? <button className="stop" onClick={() => void stop()}>Stop slew</button> : (
                  <button className="primary" disabled={!movementEnabled || mount?.mode === "slewing"} onClick={() => void slew(star)}>
                    <Icon name="target" /> Slew to star
                  </button>
                )}
                {!slewing && <button className="ghost" disabled={!movementEnabled} onClick={() => void chooseStars()}>Choose stars again</button>}
              </div>
            </>
          )}
        </>
      )}
      {complete && (
        <>
          <div className="tour-card-head">
            <strong>Alignment finished</strong>
            <span className="tour-status ok">{stars.length} {stars.length === 1 ? "star" : "stars"} synced</span>
          </div>
          <p>{points.length > 1 ? `Model fit ${arcText(model?.rms)} RMS.` : "Pointing offset saved."} Select Continue to view the preflight summary.</p>
        </>
      )}
      {notice && <p className="tour-note" role="status">{notice}</p>}
    </section>
  );
}
