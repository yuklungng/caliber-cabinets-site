// Pictures for the shop screens: one per station and one per step, so a job can be followed without reading.
// 48 × 48, drawn with strokes, so they recolor with `color`.

const BROWN = '#78350f';

// Hand-drawn station icons (48 × 48, stroke only, so they recolor with `color`).
export function StationIcon({ station, size = 34, color = BROWN }) {
  const p = { fill: 'none', stroke: color, strokeWidth: 2.6, strokeLinecap: 'round', strokeLinejoin: 'round' };
  let body;
  switch (station) {
    case 'paperwork':
      body = (<>
        <rect x="11" y="9" width="26" height="33" rx="3" {...p} />
        <rect x="18" y="5" width="12" height="7" rx="2" {...p} />
        <path d="M17 21h14M17 28h14M17 35h8" {...p} />
      </>);
      break;
    case 'cut': {
      // Saw blade: a toothed ring around an arbor hole.
      const teeth = Array.from({ length: 12 }, (_, i) => {
        const a = (i / 12) * Math.PI * 2;
        const b = a + Math.PI / 12;
        return `${24 + 18 * Math.cos(a)},${24 + 18 * Math.sin(a)} ${24 + 13 * Math.cos(b)},${24 + 13 * Math.sin(b)}`;
      }).join(' ');
      body = (<>
        <polygon points={teeth} {...p} />
        <circle cx="24" cy="24" r="4" {...p} />
      </>);
      break;
    }
    case 'build':
      body = (<>
        <rect x="8" y="10" width="32" height="30" rx="2" {...p} />
        <path d="M24 10v30M8 40l-2 4M40 40l2 4" {...p} />
        <path d="M20 22v6M28 22v6" {...p} />
      </>);
      break;
    case 'finish':
      // Paint brush.
      body = (<>
        <path d="M30 6l8 8-12 12-8-8z" {...p} />
        <path d="M18 18l-4 4c-3 3-3 6-1 8l3 3c2 2 5 2 8-1l4-4" {...p} />
        <path d="M14 30c-4 2-6 6-6 12 6 0 10-2 12-6" {...p} />
      </>);
      break;
    case 'assemble':
      // Hinge: two leaves and a knuckle, with screw holes.
      body = (<>
        <rect x="6" y="12" width="16" height="24" rx="2" {...p} />
        <rect x="26" y="12" width="16" height="24" rx="2" {...p} />
        <rect x="21" y="10" width="6" height="28" rx="3" {...p} />
        <circle cx="14" cy="18" r="1.8" {...p} /><circle cx="14" cy="30" r="1.8" {...p} />
        <circle cx="34" cy="18" r="1.8" {...p} /><circle cx="34" cy="30" r="1.8" {...p} />
      </>);
      break;
    default:
      // Truck.
      body = (<>
        <rect x="4" y="13" width="25" height="20" rx="2" {...p} />
        <path d="M29 19h8l7 7v7H29z" {...p} />
        <circle cx="13" cy="36" r="4" {...p} fill="#fff" /><circle cx="36" cy="36" r="4" {...p} fill="#fff" />
      </>);
  }
  return <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true">{body}</svg>;
}

// One picture per step, by the step's name on the sheet (or in SHOP_ONLY_STEPS).
const STEP_ART = {
  'Paperwork In Shop': (p) => <><path d="M6 14h14l4 5h18v21H6z" {...p} /><path d="M14 27h20M14 33h12" {...p} /></>,
  'Materials Checked': (p) => <><path d="M5 17l19-8 19 8-19 8z" {...p} /><path d="M5 24l19 8 19-8M5 31l19 8 19-8" {...p} /></>,
  'Body Cut': (p) => <><rect x="5" y="27" width="38" height="12" rx="1" {...p} /><circle cx="24" cy="18" r="11" {...p} /><circle cx="24" cy="18" r="2.5" {...p} /><path d="M24 29v10" {...p} strokeDasharray="3 3" /></>,
  'Edge banded': (p) => <><rect x="6" y="16" width="26" height="24" rx="1" {...p} /><path d="M32 16v24" {...p} strokeWidth="6" /><path d="M32 16c0-8 10-8 10-1s-6 6-6 1" {...p} /></>,
  CNC: (p) => <><rect x="5" y="32" width="38" height="9" rx="1" {...p} /><path d="M17 6h14v11H17zM21 17h6v5l-3 6-3-6z" {...p} /><path d="M11 36.500h.1M37 36.500h.1" {...p} strokeWidth="4" /></>,
  'Frames Built': (p) => <><rect x="7" y="7" width="34" height="34" rx="1" {...p} /><rect x="14" y="14" width="20" height="8" {...p} /><rect x="14" y="27" width="20" height="8" {...p} /></>,
  'Boxes Built': (p) => <><path d="M24 5l17 8v22l-17 8-17-8V13z" {...p} /><path d="M7 13l17 8 17-8M24 21v22" {...p} /></>,
  'Doors Test Fitted': (p) => <><rect x="6" y="7" width="20" height="34" rx="1" {...p} /><path d="M26 7l15 5v24l-15 5z" {...p} /><path d="M36 22v5" {...p} /></>,
  'Crown and Fillers': (p) => <><path d="M5 10h38v5c-9 0-9 8-15 8H5z" {...p} /><path d="M12 23v19h8V23" {...p} /></>,
  'Doors and Drawers Sanded': (p) => <><rect x="9" y="17" width="30" height="13" rx="3" {...p} /><path d="M16 17c0-9 16-9 16 0M9 30h30v5H9z" {...p} /><path d="M6 42h.1M15 42h.1M24 42h.1M33 42h.1M42 42h.1" {...p} strokeWidth="3.500" /></>,
  'Sealer / Primer': (p) => <><path d="M10 18h28v22H10z" {...p} /><path d="M10 18c0-14 28-14 28 0" {...p} /><path d="M10 26h28" {...p} /><path d="M24 30v5" {...p} /></>,
  'Final Coat': (p) => <><path d="M18 16h18v8H26l-2 15h-7l3-15h-4z" {...p} /><path d="M24 16V9h7v7" {...p} /><path d="M10 14h.1M6 20h.1M10 26h.1M5 11h.1M5 28h.1" {...p} strokeWidth="3.500" /></>,
  'Doors Hinged': (p) => <><rect x="6" y="12" width="16" height="24" rx="2" {...p} /><rect x="26" y="12" width="16" height="24" rx="2" {...p} /><rect x="21" y="10" width="6" height="28" rx="3" {...p} /></>,
  'Hardware Installed': (p) => <><path d="M31 6a10 10 0 0 0-9 14L7 35l6 6 15-15a10 10 0 0 0 13-13l-6 6-6-2-2-6z" {...p} /></>,
  'Quality Check': (p) => <><circle cx="20" cy="20" r="13" {...p} /><path d="M30 30l12 12M14 20l5 5 8-9" {...p} /></>,
  'Subtop Cut': (p) => <><path d="M4 15h40v7H4z" {...p} /><path d="M9 22v19h30V22" {...p} /><path d="M24 22v19" {...p} /></>,
  Loaded: (p) => <><path d="M4 16h26v18H4zM30 21h7l7 7v6H30z" {...p} /><circle cx="12" cy="37" r="4" {...p} /><circle cx="36" cy="37" r="4" {...p} /><path d="M17 4v18M11 17l6 6 6-6" {...p} /></>,
  Delivered: (p) => <><path d="M24 44c10-12 15-18 15-25a15 15 0 0 0-30 0c0 7 5 13 15 25z" {...p} /><circle cx="24" cy="19" r="5" {...p} /></>,
  Installed: (p) => <><path d="M5 22L24 7l19 15M10 19v22h28V19" {...p} /><path d="M17 30l5 5 9-10" {...p} /></>,
  'Punch list done': (p) => <><rect x="9" y="8" width="30" height="35" rx="3" {...p} /><path d="M18 5h12v7H18zM15 21l3 3 5-5M28 22h6M15 32l3 3 5-5M28 33h6" {...p} /></>,
};

export function StepIcon({ step, station, size = 72, color = BROWN }) {
  const art = STEP_ART[step];
  if (!art) return <StationIcon station={station} size={size} color={color} />;
  return <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true">{art({ fill: 'none', stroke: color, strokeWidth: 2.6, strokeLinecap: 'round', strokeLinejoin: 'round' })}</svg>;
}

const FACT_ART = {
  truck: (p) => <><rect x="4" y="13" width="25" height="20" rx="2" {...p} /><path d="M29 19h8l7 7v7H29z" {...p} /><circle cx="13" cy="36" r="4" {...p} /><circle cx="36" cy="36" r="4" {...p} /></>,
  house: (p) => <><path d="M5 23L24 7l19 16M10 20v21h28V20M20 41V29h8v12" {...p} /></>,
  pin: (p) => <><path d="M24 44c10-12 15-18 15-25a15 15 0 0 0-30 0c0 7 5 13 15 25z" {...p} /><circle cx="24" cy="19" r="5" {...p} /></>,
  phone: (p) => <path d="M12 6l7 1 3 9-5 4c2 5 6 9 11 11l4-5 9 3 1 7c-1 4-4 6-8 6C20 40 8 28 6 14c0-4 2-7 6-8z" {...p} />,
  paint: (p) => <><path d="M24 5c9 11 14 17 14 24a14 14 0 0 1-28 0c0-7 5-13 14-24z" {...p} /></>,
  tape: (p) => <><circle cx="22" cy="24" r="16" {...p} /><circle cx="22" cy="24" r="6" {...p} /><path d="M22 40h22" {...p} /></>,
  door: (p) => <><rect x="11" y="5" width="26" height="38" rx="1" {...p} /><rect x="17" y="11" width="14" height="26" {...p} /></>,
  hardware: (p) => <><path d="M14 8h20v8H14zM20 16h8v22l-4 5-4-5zM20 22l8 3M20 28l8 3M20 34l8 3" {...p} /></>,
  lock: (p) => <><rect x="10" y="21" width="28" height="21" rx="3" {...p} /><path d="M16 21v-6a8 8 0 0 1 16 0v6M24 29v5" {...p} /></>,
  undo: (p) => <path d="M16 9L7 18l9 9M8 18h20a11 11 0 0 1 0 22H16" {...p} />,
  clock: (p) => <><circle cx="24" cy="24" r="18" {...p} /><path d="M24 13v11l8 5" {...p} /></>,
  back: (p) => <path d="M30 8L14 24l16 16" {...p} />,
};

export function FactIcon({ name, size = 32, color = BROWN }) {
  return <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true">{FACT_ART[name]({ fill: 'none', stroke: color, strokeWidth: 3.2, strokeLinecap: 'round', strokeLinejoin: 'round' })}</svg>;
}
