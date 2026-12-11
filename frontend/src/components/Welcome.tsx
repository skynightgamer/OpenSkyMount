// The decorative starfield behind the login screen and the preflight check. (The first-run welcome screen it used to
// sit behind was replaced by the preflight check, D60.)
import { useEffect, useRef } from "react";

// ------------------------------------------------------------------ starfield
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * Decorative night sky (random stars, a soft Milky Way band, slow twinkle). Purely ornamental: it is not the real
 * sky, which the sky map shows. Static when the user prefers reduced motion.
 */
export function Starfield({ className = "" }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext("2d")!;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const rand = rng(20261112);
    const stars = Array.from({ length: 900 }, () => {
      const m = rand();
      return {
        x: rand(),
        y: rand(),
        r: 0.35 + 1.5 * m ** 6,
        a: 0.25 + 0.75 * m ** 2,
        hue: rand(),
        ph: rand() * 6.28,
        f: 0.6 + 1.8 * rand(),
      };
    });
    // A few extra stars concentrated along the band.
    for (let i = 0; i < 700; i++) {
      const t = rand();
      const off = (rand() + rand() + rand() - 1.5) * 0.12;
      stars.push({ x: t, y: 0.82 - 0.62 * t + off, r: 0.3 + 0.6 * rand() ** 4, a: 0.2 + 0.5 * rand(), hue: rand(), ph: rand() * 6.28, f: 1 });
    }
    let raf = 0;
    const draw = (tMs: number) => {
      const dpr = window.devicePixelRatio || 1;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const bg = ctx.createLinearGradient(0, 0, 0, h);
      bg.addColorStop(0, "#000000");
      bg.addColorStop(0.7, "#050506");
      bg.addColorStop(1, "#0e0e10");
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);
      // Milky Way band: a few blurred, low-alpha strokes along a diagonal.
      ctx.save();
      ctx.translate(0, h * 0.82);
      ctx.rotate(-Math.atan2(h * 0.62, w));
      const len = Math.hypot(w, h * 0.62);
      for (const [width, alpha] of [[h * 0.34, 0.035], [h * 0.18, 0.05], [h * 0.07, 0.05]] as const) {
        const g = ctx.createLinearGradient(0, -width / 2, 0, width / 2);
        g.addColorStop(0, "rgba(200,200,205,0)");
        g.addColorStop(0.5, `rgba(225,225,230,${alpha})`);
        g.addColorStop(1, "rgba(200,200,205,0)");
        ctx.fillStyle = g;
        ctx.fillRect(-20, -width / 2, len + 40, width);
      }
      ctx.restore();
      const t = tMs / 1000;
      ctx.globalCompositeOperation = "lighter";
      for (const s of stars) {
        const tw = reduced ? 1 : 0.8 + 0.2 * Math.sin(t * s.f + s.ph);
        const c = s.hue < 0.15 ? "255,240,225" : s.hue > 0.8 ? "225,232,255" : "245,245,247";
        ctx.fillStyle = `rgba(${c},${(s.a * tw).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(s.x * w, s.y * h, s.r, 0, Math.PI * 2);
        ctx.fill();
        if (s.r > 1.25) {
          ctx.fillStyle = `rgba(${c},${(0.12 * tw).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(s.x * w, s.y * h, s.r * 4, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.globalCompositeOperation = "source-over";
      // Horizon glow and a low hill line at the bottom.
      const hz = ctx.createLinearGradient(0, h * 0.78, 0, h);
      hz.addColorStop(0, "rgba(90,90,96,0)");
      hz.addColorStop(1, "rgba(120,120,128,0.16)");
      ctx.fillStyle = hz;
      ctx.fillRect(0, h * 0.78, w, h * 0.22);
      ctx.fillStyle = "#000000";
      ctx.beginPath();
      ctx.moveTo(0, h);
      for (let x = 0; x <= w; x += 6) {
        const u = x / w;
        ctx.lineTo(x, h - 26 - 14 * Math.sin(u * 7 + 1) - 8 * Math.sin(u * 19 + 0.3) - 4 * Math.sin(u * 47));
      }
      ctx.lineTo(w, h);
      ctx.fill();
      if (!reduced) raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);
  return <canvas ref={ref} className={`starfield ${className}`} aria-hidden="true" />;
}
