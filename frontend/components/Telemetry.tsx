import { localStamp, clockTime } from '../format';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';

/* Small SVG chart kit for the operations views. No chart library: every chart is a few paths,
   drawn in the page's own colours so light and dark themes stay consistent. */

type Num = number | null | undefined;

const finite = (v: Num): v is number => typeof v === 'number' && Number.isFinite(v);

export function fmtMs(v: Num): string {
  if (!finite(v)) return '–';
  if (v >= 10_000) return `${(v / 1000).toFixed(1)} s`;
  if (v >= 1000) return `${(v / 1000).toFixed(2)} s`;
  return `${Math.round(v)} ms`;
}

export function fmtRate(v: Num): string {
  if (!finite(v)) return '–';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 10_000) return `${Math.round(v / 1000)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  if (v >= 100) return Math.round(v).toString();
  if (v >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

export function fmtPct(v: Num, digits = 2): string {
  if (!finite(v)) return '–';
  const p = v * 100;
  if (p > 0 && p < 0.01) return '<0.01%';
  return `${p.toFixed(p >= 10 || p === 0 ? Math.min(digits, 1) : digits)}%`;
}

function path(values: Num[], w: number, h: number, max: number, min = 0, pad = 1): { line: string; area: string } {
  const n = values.length;
  if (!n) return { line: '', area: '' };
  const x = (i: number) => (n === 1 ? w / 2 : (i / (n - 1)) * w);
  const y = (v: number) => h - pad - ((v - min) / (max - min || 1)) * (h - pad * 2);
  let line = '';
  let area = '';
  let open = false;
  let firstX = 0;
  let lastX = 0;
  values.forEach((v, i) => {
    if (!finite(v)) {
      if (open) area += `L${lastX.toFixed(1)},${h}L${firstX.toFixed(1)},${h}Z`;
      open = false;
      return;
    }
    const px = x(i);
    const py = y(v);
    if (!open) {
      line += `M${px.toFixed(1)},${py.toFixed(1)}`;
      area += `M${px.toFixed(1)},${h}L${px.toFixed(1)},${py.toFixed(1)}`;
      firstX = px;
      open = true;
    } else {
      line += `L${px.toFixed(1)},${py.toFixed(1)}`;
      area += `L${px.toFixed(1)},${py.toFixed(1)}`;
    }
    lastX = px;
  });
  if (open) area += `L${lastX.toFixed(1)},${h}L${firstX.toFixed(1)},${h}Z`;
  return { line, area };
}

/** Area sparkline that fills its container. */
export function Spark({ values, color = 'var(--chart-1)', height = 28, max, min, fill = true, label }: { values: Num[]; color?: string; height?: number; max?: number; min?: number; fill?: boolean; label?: string }) {
  const id = useId().replace(/:/g, '');
  const w = 120;
  const nums = values.filter(finite);
  const hi = max ?? Math.max(...nums, 0.0001);
  const lo = min ?? 0;
  const { line, area } = path(values, w, height, hi, lo, 1.5);
  return (
    <svg className="spark" viewBox={`0 0 ${w} ${height}`} preserveAspectRatio="none" height={height} role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <defs>
        <linearGradient id={`g${id}`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor={color} stopOpacity="0.32" />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      {fill && <path d={area} fill={`url(#g${id})`} />}
      <path d={line} fill="none" stroke={color} strokeWidth="1.5" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}

export interface Series {
  name: string;
  color: string;
  values: Num[];
  dashed?: boolean;
  format?: (v: Num) => string;
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

/** Time-series line chart with gridlines, legend and a hover read-out (Grafana style). */
export function TimeChart({ onPick, series, times, height = 200, format = (v) => fmtRate(v), threshold, empty = 'No data in this window' }: { onPick: (i:number) => void; series: Series[]; times: string[]; height?: number; format?: (v: Num) => string; threshold?: { value: number; label: string }; empty?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const shown = series.filter((s) => !hidden.has(s.name));
  const all = shown.flatMap((s) => s.values.filter(finite));
  const max = niceMax(Math.max(...all, threshold?.value ?? 0, 0));
  const w = 600;
  const n = times.length;
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const xLabels = n > 1 ? [0, Math.floor((n - 1) / 3), Math.floor(((n - 1) * 2) / 3), n - 1] : [];
  const move = (e: React.PointerEvent) => {
    const r = ref.current?.getBoundingClientRect();
    if (!r || n < 2) return;
    setHover(Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left) / r.width) * (n - 1)))));
  };
  return (
    <div className="tchart">
      <div className="tchart-plot" style={{ height }}>
        <div className="tchart-y" aria-hidden>
          {ticks.map((t) => (
            <span key={t} style={{ bottom: `${t * 100}%` }}>
              {format(max * t)}
            </span>
          ))}
        </div>
        <div className="tchart-area drill" ref={ref} role="button" tabIndex={0} aria-label="Use arrows to choose a time and Enter to open."
          onKeyDown={e => {
            if (e.key === 'Enter' && n) onPick(hover ?? n-1);
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') setHover(Math.max(0, Math.min(n-1, (hover ?? n-1) + (e.key === 'ArrowLeft' ? -1 : 1))));
          }}
          onClick={e => {
            const r = e.currentTarget.getBoundingClientRect();
            if (n) onPick(Math.max(0, Math.min(n-1, Math.round((e.clientX-r.left)/r.width*(n-1)))));
          }} onPointerMove={move} onPointerLeave={() => setHover(null)}>
          {ticks.map((t) => (
            <i key={t} className="tchart-grid" style={{ bottom: `${t * 100}%` }} />
          ))}
          {!all.length && <div className="tchart-empty">{empty}</div>}
          <svg viewBox={`0 0 ${w} ${height}`} preserveAspectRatio="none" aria-hidden>
            {threshold && <line x1="0" x2={w} y1={height - (threshold.value / max) * height} y2={height - (threshold.value / max) * height} stroke="var(--warn)" strokeDasharray="4 4" strokeWidth="1" vectorEffect="non-scaling-stroke" />}
            {shown.map((s, k) => {
              const p = path(s.values, w, height, max, 0, 0);
              return (
                <g key={s.name}>
                  {k === 0 && !s.dashed && <path d={p.area} fill={s.color} opacity="0.09" />}
                  <path d={p.line} fill="none" stroke={s.color} strokeWidth="1.6" strokeDasharray={s.dashed ? '5 4' : undefined} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
                </g>
              );
            })}
          </svg>
          {hover != null && n > 1 && (
            <div className="tchart-cursor" style={{ left: `${(hover / (n - 1)) * 100}%` }}>
              {shown.map((s) =>
                finite(s.values[hover]) ? <b key={s.name} style={{ bottom: `${(Number(s.values[hover]) / max) * 100}%`, background: s.color }} /> : null,
              )}
              <div className={`tchart-tip ${hover > n * 0.6 ? 'left' : ''}`}>
                <div className="xs muted">{localStamp(times[hover])} · Select for checks</div>
                {shown.map((s) => (
                  <div key={s.name} className="tchart-tip-row">
                    <i style={{ background: s.color }} />
                    {s.name}
                    <strong>{(s.format ?? format)(s.values[hover])}</strong>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
      <div className="tchart-x" aria-hidden>
        {xLabels.map((i) => (
          <span key={i}>{clockTime(times[i])}</span>
        ))}
      </div>
      {series.length > 1 && (
        <div className="tchart-legend">
          {series.map((s) => {
            const vals = s.values.filter(finite);
            const last = [...s.values].reverse().find(finite);
            const mean = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
            return (
              <button key={s.name} type="button" data-tip={`${s.name}: average over the window (mean) and the most recent value (last). Select to ${hidden.has(s.name) ? 'show' : 'hide'} this line.`} aria-pressed={!hidden.has(s.name)} onClick={() => setHidden((h) => { const x = new Set(h); if (x.has(s.name)) x.delete(s.name); else x.add(s.name); return x; })}>
                <i style={{ background: s.color }} className={s.dashed ? 'dashed' : ''} />
                {s.name}
                <span className="muted">mean</span> {(s.format ?? format)(mean)}
                <span className="muted">last</span> {(s.format ?? format)(last)}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Stacked bars per time bucket. */
export function StackedBars({ onPick, times, stacks, height = 170, unit = 'checks' }: { onPick:(i:number, name?:string)=>void; times: string[]; stacks: { name: string; color: string; values: number[] }[]; height?: number; unit?: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const n = times.length;
  const totals = times.map((_, i) => stacks.reduce((s, k) => s + (k.values[i] ?? 0), 0));
  const max = niceMax(Math.max(...totals, 1));
  return (
    <div className="tchart">
      <div className="tchart-plot" style={{ height }}>
        <div className="tchart-y" aria-hidden>
          {[0, 0.5, 1].map((t) => (
            <span key={t} style={{ bottom: `${t * 100}%` }}>
              {Math.round(max * t)}
            </span>
          ))}
        </div>
        <div className="tchart-area bars" onPointerLeave={() => setHover(null)}>
          {[0, 0.5, 1].map((t) => (
            <i key={t} className="tchart-grid" style={{ bottom: `${t * 100}%` }} />
          ))}
          {times.map((t, i) => (
            <div key={t} className="sbar drill" onClick={() => onPick(i)} onPointerEnter={() => setHover(i)}>
              {stacks.map((s) =>
                s.values[i] ? <button type="button" key={s.name} aria-label={localStamp(t) + ' ' + s.name + ' ' + s.values[i]} onClick={e => {e.stopPropagation(); onPick(i,s.name);}} style={{ height: `${(s.values[i] / max) * 100}%`, background: s.color }} /> : null,
              )}
            </div>
          ))}
          {hover != null && (
            <div className="tchart-cursor nolines" style={{ left: `${((hover + 0.5) / n) * 100}%` }}>
              <div className={`tchart-tip ${hover > n * 0.6 ? 'left' : ''}`}>
                <div className="xs muted">{localStamp(times[hover])} · Select for checks</div>
                {stacks.map((s) => (
                  <div key={s.name} className="tchart-tip-row">
                    <i style={{ background: s.color }} />
                    {s.name}
                    <strong>{s.values[hover] ?? 0}</strong>
                  </div>
                ))}
                <div className="tchart-tip-row muted">
                  Total {unit}
                  <strong>{totals[hover]}</strong>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
      <div className="tchart-x" aria-hidden>
        {n > 1 && [0, Math.floor((n - 1) / 2), n - 1].map((i) => <span key={i}>{clockTime(times[i])}{i === n - 1 ? ' ' + localStamp(times[i]).slice(20) : ''}</span>)}
      </div>
      <div className="tchart-legend static">
        {stacks.map((s) => (
          <span key={s.name} data-tip={`${s.name}: total ${unit} in the window. Select a ${s.name} segment in the chart to list them.`}>
            <i style={{ background: s.color }} />
            {s.name} <strong>{s.values.reduce((a, b) => a + b, 0)}</strong>
          </span>
        ))}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ 3D API map

export interface Tower {
  id: string;
  label: string;
  sub: string;
  row: string;
  group: 'internal' | 'external';
  /** 0..1 */
  height: number;
  color: string;
  alert: boolean;
  muted: boolean;
  tip: ReactNode;
}

interface Face {
  key: string;
  d: string;
  fill: string;
  depth: number;
  tower: Tower;
  top?: boolean;
}

const rowColor: Record<string, string> = { critical: 'var(--imp-critical)', high: 'var(--imp-high)', medium: 'var(--imp-medium)', low: 'var(--imp-low)', unassigned: 'var(--muted)' };

/**
 * Isometric 3D bar map. Rows are importance bands, each split into internal and external lanes;
 * bar height is the chosen metric and colour is health. Drag to turn it; it turns slowly on its own
 * when left alone (not for people who ask the system for reduced motion).
 */
export function ApiMap3D({ towers, rows, onSelect, selected, height = 400 }: { towers: Tower[]; rows: string[]; onSelect: (id: string) => void; selected?: string | null; height?: number }) {
  const [angle, setAngle] = useState(-38);
  const [tilt, setTilt] = useState(34);
  const [hover, setHover] = useState<{ t: Tower; x: number; y: number } | null>(null);
  const [paused, setPaused] = useState(false);
  const drag = useRef<{ x: number; y: number; a: number; t: number; moved: boolean } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const shown = useRef<Record<string, number>>({});
  const [, frame] = useState(0);

  const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  // Animation: eases bar heights toward their targets and turns the map slowly while idle.
  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    let acc = 0;
    const step = (now: number) => {
      const dt = Math.min(64, now - last);
      last = now;
      acc += dt;
      let moving = false;
      for (const t of towers) {
        const cur = shown.current[t.id] ?? 0;
        const next = cur + (t.height - cur) * Math.min(1, dt / 220);
        if (Math.abs(next - t.height) > 0.002) moving = true;
        shown.current[t.id] = Math.abs(next - t.height) > 0.002 ? next : t.height;
      }
      const spin = !reduce && !paused && !drag.current && !hover;
      if (spin) setAngle((a) => a + dt * 0.006);
      if ((moving || spin) && acc >= 33) {
        acc = 0;
        frame((f) => f + 1);
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [towers, paused, hover, reduce]);

  const layout = useMemo(() => {
    const presentRows = rows.filter((r) => towers.some((t) => t.row === r));
    const lanes: { row: string; group: 'internal' | 'external'; items: Tower[] }[] = [];
    for (const r of presentRows) {
      for (const g of ['internal', 'external'] as const) {
        const items = towers.filter((t) => t.row === r && t.group === g);
        if (items.length) lanes.push({ row: r, group: g, items });
      }
    }
    const cols = Math.max(4, ...lanes.map((l) => l.items.length));
    const pos = new Map<string, { x: number; y: number }>();
    const laneY: { y: number; row: string; group: string; first: boolean }[] = [];
    let y = 0;
    let prevRow = '';
    for (const l of lanes) {
      if (prevRow && prevRow !== l.row) y += 0.7;
      laneY.push({ y, row: l.row, group: l.group, first: prevRow !== l.row });
      l.items.forEach((t, i) => pos.set(t.id, { x: i, y }));
      prevRow = l.row;
      y += 1;
    }
    return { pos, laneY, cols, depth: Math.max(1, y) };
  }, [towers, rows]);

  const W = 900;
  const H = height;
  const a = (angle * Math.PI) / 180;
  const el = (tilt * Math.PI) / 180;
  const cx = (layout.cols - 1) / 2;
  const cy = (layout.depth - 1) / 2;
  const span = Math.max(layout.cols, layout.depth);
  const unit = Math.min(W / (span * 1.25 + 1), (H * 0.62) / (span * Math.sin(el) * 1.15 + 1.4));
  const maxH = H * 0.42;
  const project = (x: number, y: number, z: number) => {
    const dx = x - cx;
    const dy = y - cy;
    const rx = dx * Math.cos(a) - dy * Math.sin(a);
    const ry = dx * Math.sin(a) + dy * Math.cos(a);
    return { x: W / 2 + rx * unit, y: H * 0.6 + ry * unit * Math.sin(el) - z * Math.cos(el), depth: ry };
  };
  const pt = (p: { x: number; y: number }) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`;

  const faces: Face[] = [];
  const s = 0.34; // half footprint
  for (const t of towers) {
    const p = layout.pos.get(t.id);
    if (!p) continue;
    const h = Math.max(0.035, shown.current[t.id] ?? 0) * maxH;
    const c = [
      [p.x - s, p.y - s],
      [p.x + s, p.y - s],
      [p.x + s, p.y + s],
      [p.x - s, p.y + s],
    ];
    const base = c.map(([x, y]) => project(x, y, 0));
    const top = c.map(([x, y]) => project(x, y, h));
    const centre = project(p.x, p.y, 0).depth;
    const sides: [number, number, [number, number]][] = [
      [0, 1, [0, -1]],
      [1, 2, [1, 0]],
      [2, 3, [0, 1]],
      [3, 0, [-1, 0]],
    ];
    for (const [i, j, [nx, ny]] of sides) {
      const facing = nx * Math.sin(a) + ny * Math.cos(a);
      if (facing <= 0) continue;
      const light = nx * Math.cos(a) - ny * Math.sin(a);
      const shade = Math.round(52 + light * 14);
      faces.push({ key: `${t.id}-${i}`, d: `M${pt(base[i])}L${pt(base[j])}L${pt(top[j])}L${pt(top[i])}Z`, fill: `color-mix(in srgb, ${t.color} ${shade}%, #000)`, depth: centre + facing * 0.01, tower: t });
    }
    faces.push({ key: `${t.id}-top`, d: `M${top.map(pt).join('L')}Z`, fill: `color-mix(in srgb, ${t.color} 88%, #fff)`, depth: centre + 0.02, tower: t, top: true });
  }
  faces.sort((x, y) => x.depth - y.depth);

  const plates = layout.laneY.map((l) => {
    const c = [
      [-0.55, l.y - 0.5],
      [layout.cols - 0.45, l.y - 0.5],
      [layout.cols - 0.45, l.y + 0.5],
      [-0.55, l.y + 0.5],
    ].map(([x, y]) => project(x, y, 0));
    const lab = project(-0.75, l.y, 0);
    return { ...l, d: `M${c.map(pt).join('L')}Z`, lab };
  });

  const onDown = (e: React.PointerEvent) => {
    drag.current = { x: e.clientX, y: e.clientY, a: angle, t: tilt, moved: false };
    (e.target as Element).setPointerCapture?.(e.pointerId);
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (d) {
      const dx = e.clientX - d.x;
      const dy = e.clientY - d.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
      setAngle(d.a + dx * 0.4);
      setTilt(Math.max(14, Math.min(62, d.t + dy * 0.25)));
    }
  };
  const onUp = () => {
    setTimeout(() => (drag.current = null), 0);
  };
  const tipFor = (t: Tower, e: React.PointerEvent) => {
    const r = box.current?.getBoundingClientRect();
    if (!r) return;
    setHover({ t, x: e.clientX - r.left, y: e.clientY - r.top });
  };

  return (
    <div className="map3d" ref={box} style={{ height }}>
      <svg viewBox={`0 0 ${W} ${H}`} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} role="img" aria-label={`3D map of ${towers.length} APIs by importance and scope`}>
        {plates.map((p) => (
          <g key={`${p.row}-${p.group}`}>
            <path d={p.d} className={`plate ${p.group}`} style={{ stroke: p.first ? rowColor[p.row] : undefined }} />
          </g>
        ))}
        {faces.map((f) => (
          <path
            key={f.key}
            d={f.d}
            className={`face ${f.top ? 'top' : ''} ${f.tower.alert ? 'alert' : ''} ${f.tower.muted ? 'muted' : ''} ${selected === f.tower.id ? 'selected' : ''}`}
            style={{ fill: f.fill }}
            onPointerEnter={(e) => tipFor(f.tower, e)}
            onPointerMove={(e) => tipFor(f.tower, e)}
            onPointerLeave={() => setHover(null)}
            onClick={() => !drag.current?.moved && onSelect(f.tower.id)}
          />
        ))}
        {plates
          .filter((p) => p.first)
          .map((p) => (
            <text key={`l-${p.row}`} x={p.lab.x} y={p.lab.y} className="map-label" textAnchor="end" style={{ fill: rowColor[p.row] }}>
              {p.row.toUpperCase()}
            </text>
          ))}
      </svg>
      <div className="map3d-controls">
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPaused((p) => !p)} aria-pressed={paused} data-tip={paused || reduce ? 'Start rotating the map slowly.' : 'Stop the rotation so you can read the towers.'}>
          {paused || reduce ? 'Turn' : 'Hold'}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setAngle(-38); setTilt(34); }} data-tip="Return to the default angle after dragging.">
          Reset view
        </button>
      </div>
      {hover && (
        <div className="map3d-tip" style={{ left: Math.min(hover.x + 14, (box.current?.clientWidth ?? 600) - 250), top: Math.max(8, hover.y - 10) }}>
          {hover.t.tip}
        </div>
      )}
      {!towers.length && <div className="tchart-empty">No APIs match the filter</div>}
    </div>
  );
}

/** Honeycomb: one hexagon per API, grouped by importance. */
export function Honeycomb({ towers, rows, onSelect }: { towers: Tower[]; rows: string[]; onSelect: (id: string) => void }) {
  const [hover, setHover] = useState<string | null>(null);
  return (
    <div className="hive">
      {rows
        .filter((r) => towers.some((t) => t.row === r))
        .map((r) => (
          <div key={r} className="hive-row">
            <div className="hive-label" style={{ color: rowColor[r] }}>
              {r}
              <span>{towers.filter((t) => t.row === r).length}</span>
            </div>
            <div className="hive-cells">
              {towers
                .filter((t) => t.row === r)
                .map((t) => (
                  <button key={t.id} type="button" className={`hex ${t.alert ? 'alert' : ''} ${t.muted ? 'muted' : ''}`} style={{ ['--c' as string]: t.color }} onClick={() => onSelect(t.id)} onPointerEnter={() => setHover(t.id)} onPointerLeave={() => setHover(null)} aria-label={`${t.label}: ${t.sub}`}>
                    <span className="hex-in">
                      <span className="hex-name">{t.label}</span>
                      <span className="hex-sub">{t.group === 'internal' ? 'INT' : 'EXT'}</span>
                    </span>
                    {hover === t.id && <span className="hex-tip">{t.tip}</span>}
                  </button>
                ))}
            </div>
          </div>
        ))}
    </div>
  );
}
