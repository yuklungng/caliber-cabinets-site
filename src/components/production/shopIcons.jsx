// Pictures for the shop screens: one per station and one per step, so a job can be followed without reading.
// Full-color drawings on a 96 × 96 grid with a dark outline, so they hold up at 34px and at 300px. Wood stays wood
// until the Finish station; from there on the cabinets are painted, which tells the story of the job by itself.
// Blue ticks belong to the screen ("done"), so no picture uses one except the finished punch list.

const BROWN = '#78350f';
const INK = '#33241a';
const WOOD = '#e8b36b';
const WOOD_L = '#f8dcae';
const WOOD_D = '#c4823a';
const HOLE = '#6b3f19';
const STEEL = '#b9c4d0';
const STEEL_L = '#e8edf2';
const DARK = '#3b4656';
const ORANGE = '#f97316';
const YELLOW = '#fbc531';
const RED = '#d92d20';
const PAINT = '#74b9ca';
const PAINT_L = '#a9d8e2';
const PAINT_D = '#3f8a9c';
const BLUE = '#2f6fde';

const bare = { stroke: 'none' };

/** Points of a toothed saw blade. */
const blade = (cx, cy, r, n) => Array.from({ length: n }, (_, i) => {
  const a = (i / n) * Math.PI * 2;
  const b = a + (Math.PI / n) * 1.5;
  const at = (ang, rad) => `${(cx + rad * Math.cos(ang)).toFixed(1)},${(cy + rad * Math.sin(ang)).toFixed(1)}`;
  return `${at(a, r)} ${at(b, r * 0.82)}`;
}).join(' ');

/* Parts used in more than one picture. */
const clipboard = <>
  <rect x="15" y="13" width="66" height="77" rx="7" fill={WOOD_D} />
  <rect x="23" y="22" width="50" height="60" rx="2" fill="#fff" />
  <rect x="35" y="6" width="26" height="15" rx="5" fill={STEEL} />
</>;
const sprayGun = (paint) => <>
  <path d="M22 76q-3 13-16 11" fill="none" strokeWidth="5" />
  <path d="M42 45q2 12-8 15" fill="none" />
  <path d="M20 42h17l-4 36H18z" fill={DARK} />
  <rect x="24" y="6" width="26" height="20" rx="4" fill={paint} />
  <path d="M33 26h8v5h-8z" fill={STEEL} />
  <rect x="12" y="30" width="44" height="15" rx="6" fill={STEEL} />
  <rect x="55" y="32" width="9" height="11" rx="2" fill={ORANGE} />
</>;
const truck = <>
  <path d="M59 34h15q4 0 6 4l10 15v19H59z" fill={BLUE} />
  <path d="M66 41h8l7 12H66z" fill="#dff1ff" />
  <rect x="4" y="18" width="55" height="54" rx="3" fill="#fff" />
  <path d="M6 58h51v12H6z" fill={BROWN} {...bare} />
  <circle cx="23" cy="74" r="10" fill={DARK} /><circle cx="23" cy="74" r="3" fill="#fff" {...bare} />
  <circle cx="74" cy="74" r="10" fill={DARK} /><circle cx="74" cy="74" r="3" fill="#fff" {...bare} />
</>;
const frame = (fill) => <>
  <path fillRule="evenodd" fill={fill} d="M8 8h80v80H8zM21 21v15h54V21zM21 48v27h21V48zM54 48v27h21V48z" />
  <path d="M8 21h13M75 21h13M8 75h13M75 75h13" fill="none" strokeWidth="2" />
</>;
const crown = (fill, body) => <>
  <path d="M17 42h54v48H17z" fill={body} stroke="#9a8b7c" /><path d="M44 42v48M37 62v8M51 62v8" stroke="#9a8b7c" />
  <path d="M3 7h90v11q-13 1-15 12-1 9-9 10H27q-8-1-9-10Q16 19 3 18z" fill={fill} /><path d="M8 18h80M19 30h58" strokeWidth="2.5" />
  <path d="M77 47h13v43H77z" fill={fill} />
</>;
const slash = <><path d="M11 85L85 11" stroke="#fff" strokeWidth="20" /><path d="M11 85L85 11" strokeWidth="11" /></>;
const paintedDoor = <><path d="M46 14h42v70H46z" fill={PAINT_L} /><path d="M56 24h22v50H56z" fill={PAINT} strokeWidth="2.5" /></>;
const coat = (n) => <>
  <circle cx="19" cy="77" r="16" fill={INK} stroke="#fff" strokeWidth="3" />
  <path d={n === 1 ? 'M14 72l6-5v20' : 'M13 73q0-6 6-6t6 6q0 4-12 13h13'} fill="none" stroke="#fff" strokeWidth="5" />
</>;

const NO_FRAMES = <>{frame('#dcd7d0')}{slash}</>;
const NO_CROWN = <>{crown('#dcd7d0', '#f5f3f0')}{slash}</>;

const STATION_ART = {
  // A clipboard with the cabinet drawing, and a pencil.
  paperwork: <>
    {clipboard}
    <path d="M31 32h34v24H31z" fill="#d5e6ff" stroke={BLUE} />
    <path d="M48 32v24M43 42v5M53 42v5" stroke={BLUE} />
    <path d="M31 65h20M31 73h14" stroke="#8b95a5" strokeWidth="4" />
    <g transform="rotate(38 74 66)"><path d="M68 40h12v36l-6 12-6-12z" fill={YELLOW} /><path d="M68 40h12v8H68z" fill="#f08a8a" /><path d="M68 76h12l-6 12z" fill={WOOD_L} /></g>
  </>,
  // A big blade through a panel.
  cut: <>
    <polygon points={blade(48, 42, 39, 16)} fill={STEEL} />
    <circle cx="48" cy="42" r="22" fill={STEEL_L} strokeWidth="2" /><circle cx="48" cy="42" r="6" fill={ORANGE} />
    <path d="M3 54h90v30H3z" fill={WOOD} />
    <path d="M12 64h22M16 74h17M62 64h20M62 74h14" stroke={WOOD_D} />
    <path d="M44 54h8v30h-8z" fill={INK} {...bare} />
  </>,
  // A bare wood cabinet and a hammer.
  build: <>
    <path d="M14 80h60v8H14z" fill={INK} />
    <rect x="8" y="10" width="72" height="70" rx="2" fill={WOOD_D} />
    <rect x="14" y="16" width="28" height="58" fill={WOOD_L} /><rect x="46" y="16" width="28" height="58" fill={WOOD_L} />
    <rect x="21" y="23" width="14" height="44" fill={WOOD} strokeWidth="2" /><rect x="53" y="23" width="14" height="44" fill={WOOD} strokeWidth="2" />
    <g transform="rotate(-32 70 64)"><rect x="66" y="52" width="9" height="40" rx="4" fill={RED} /><path d="M54 38h30v14H54q-6-7 0-14z" fill={STEEL} /></g>
  </>,
  // A spray gun and its cloud of paint.
  finish: <>
    <path d="M66 37L93 12v52z" fill={PAINT_L} {...bare} />
    <path d="M74 37h.1M83 28h.1M83 46h.1M90 37h.1M90 21h.1M90 54h.1" stroke={PAINT_D} strokeWidth="6" />
    {sprayGun(PAINT)}
  </>,
  // The painted cabinet, one door open, and a screwdriver.
  assemble: <>
    <path d="M14 80h56v8H14z" fill={INK} />
    <rect x="8" y="10" width="68" height="70" rx="2" fill={PAINT_D} />
    <rect x="15" y="17" width="26" height="56" fill={PAINT_L} /><rect x="21" y="24" width="14" height="42" fill={PAINT} strokeWidth="2" />
    <path d="M45 17h24v56H45z" fill="#2b3f49" /><path d="M46 45h22" stroke={PAINT_L} strokeWidth="4" />
    <path d="M69 17l22-8v72l-22-8z" fill={PAINT_L} />
    <g transform="rotate(40 48 62)"><path d="M45 34h6v26h-6z" fill={STEEL_L} /><rect x="40" y="58" width="16" height="32" rx="7" fill={YELLOW} /><path d="M48 66v16" strokeWidth="2" /></g>
  </>,
  out: truck,
};

// One picture per step, by the step's name on the sheet (or in SHOP_ONLY_STEPS).
const STEP_ART = {
  // The yellow job folder with the drawings in it.
  'Paperwork In Shop': <>
    <path d="M8 24q0-5 5-5h20l8 9h42q5 0 5 5v50H8z" fill="#d99a1c" />
    <g transform="rotate(-6 48 40)"><rect x="22" y="8" width="54" height="56" rx="2" fill="#fff" /><path d="M31 18h36v18H31zM49 18v18" fill="#d5e6ff" stroke={BLUE} /></g>
    <path d="M10 46h82q2 0 2 2l-7 38q-1 3-4 3H11q-3 0-3-3z" fill={YELLOW} />
  </>,
  // Plywood sheets lying on the storage rack.
  'Materials Checked': <>
    {[43, 83].map((y) => <g key={y}>
      {[0, 1, 2].map((i) => <rect key={i} x={12 + i * 3} y={y - 9 - i * 9} width={72 - i * 5} height="9" fill={i === 1 ? WOOD_L : WOOD} />)}
      <path d={`M4 ${y}h88v8H4z`} fill={ORANGE} />
    </g>)}
    <path d="M3 5h8v87H3zM85 5h8v87h-8z" fill="#2f7d5b" />
  </>,
  // The wall saw: a sheet standing on the slatted frame, the saw head riding down its post.
  'Body Cut': <>
    <path d="M14 82v9M82 82v9" strokeWidth="6" />
    <rect x="4" y="12" width="88" height="70" rx="3" fill={STEEL_L} />
    <path d="M6 22h84M6 32h84" stroke="#8b98a8" />
    <path d="M10 34h76v44H10z" fill={WOOD} />
    <path d="M18 46h10M18 58h10M70 46h10M70 58h9" stroke={WOOD_D} />
    <path d="M45 34h6v44h-6z" fill={INK} {...bare} />
    <rect x="41" y="3" width="14" height="30" rx="2" fill={STEEL} />
    <polygon points={blade(48, 56, 19, 12)} fill="#fff" />
    <rect x="30" y="25" width="36" height="25" rx="6" fill={ORANGE} /><path d="M39 37h18" strokeWidth="5" />
  </>,
  // White tape coming off its coil onto the edge of a panel.
  'Edge banded': <>
    <path d="M4 36l12-9h42l-12 9z" fill={WOOD_L} /><path d="M4 36h42v54H4z" fill={WOOD} />
    <path d="M12 50h22M12 62h16M12 74h22" stroke={WOOD_D} />
    <path d="M46 36l12-9v53l-12 10z" fill="#fff" />
    <circle cx="72" cy="25" r="21" fill="#fff" strokeWidth="4" /><circle cx="72" cy="25" r="14" fill="none" strokeWidth="1.8" /><circle cx="72" cy="25" r="8" fill={WOOD_D} />
    <path d="M51 27v32" stroke="#fff" strokeWidth="9" strokeLinecap="butt" /><path d="M46 36V28q0-14 10-20M56 57V34" fill="none" />
    <circle cx="69" cy="64" r="10" fill={ORANGE} /><circle cx="69" cy="64" r="2.5" fill={INK} {...bare} />
  </>,
  // The drill head of the CNC over a panel with its rows of holes.
  CNC: <>
    <path d="M4 5h88v20H4z" fill="#fff" /><path d="M6 18h84v6H6z" fill={ORANGE} {...bare} />
    <path d="M14 62h68l11 28H3z" fill={WOOD} />
    <path d="M22 70h.1M34 70h.1M62 70h.1M74 70h.1M17 81h.1M32 81h.1M64 81h.1M79 81h.1" strokeWidth="6.5" />
    <rect x="30" y="12" width="36" height="28" rx="4" fill={DARK} /><path d="M38 21h20" stroke={ORANGE} strokeWidth="5" />
    <path d="M38 40h20l-4 11H42z" fill={STEEL} /><path d="M43 51h10v19l-5 8-5-8z" fill={STEEL_L} /><path d="M43 60l10-4M43 68l10-4" strokeWidth="2" />
  </>,
  // The front frame alone: you can see through it.
  'Frames Built': frame(WOOD),
  'Face Frames N/A': NO_FRAMES,
  // An open box with a shelf, no doors.
  'Boxes Built': <>
    <path d="M5 26L27 9h64L69 26z" fill={WOOD_L} /><path d="M69 26L91 9v60L69 90z" fill={WOOD_D} />
    <path d="M5 26h64v64H5z" fill={WOOD} /><path d="M13 34h48v48H13z" fill={HOLE} />
    <path d="M13 34l9 8v31l-9 9z" fill="#9b622c" strokeWidth="2" /><path d="M13 55h48v7H13z" fill={WOOD_L} />
  </>,
  // The bare cabinet with its drawer pulled out and a door swung open.
  'Doors Test Fitted': <>
    <path d="M28 82h54v7H28z" fill={INK} /><path d="M24 8h64v74H24z" fill={WOOD_D} />
    <path d="M30 34h26v42H30z" fill={HOLE} /><path d="M31 55h24" stroke={WOOD_L} strokeWidth="4" />
    <path d="M58 36h25v41H58z" fill={WOOD_L} /><path d="M64 43h13v27H64z" fill={WOOD} strokeWidth="2" />
    <path d="M30 34L6 40v52l24-16z" fill={WOOD_L} /><path d="M24 44l-12 3v33l12-7z" fill={WOOD} strokeWidth="2" />
    <path d="M19 12h74v19H19z" fill={WOOD_L} /><path d="M47 21.5h18" strokeWidth="5" />
  </>,
  // Crown on top and a filler strip at the side, in strong color on a faint cabinet.
  'Crown and Fillers': crown('#e07b26', '#f4eadb'),
  'Crown and Fillers N/A': NO_CROWN,
  // The round sander working on a door, dust flying.
  'Doors and Drawers Sanded': <>
    <path d="M16 58h64l13 32H3z" fill={WOOD_L} /><path d="M25 66h46l7 16H18z" fill={WOOD} strokeWidth="2" />
    <path d="M66 36h10q14 0 14 13v6H66z" fill={STEEL} />
    <path d="M27 60V44q0-17 21-17t21 17v16z" fill={YELLOW} /><rect x="31" y="11" width="34" height="19" rx="9" fill={DARK} />
    <rect x="21" y="58" width="54" height="10" rx="4" fill={DARK} />
    <path d="M12 60h.1M6 50h.1M14 46h.1M7 37h.1M17 34h.1" stroke={WOOD_D} strokeWidth="7" />
  </>,
  // First coat: a wood door turning white under the gun.
  'Sealer / Primer': <>
    <path d="M52 5h40v86H52z" fill={WOOD} /><path d="M53 6h38v51q-7 6-13 0t-12 2-13-3z" fill="#fff" {...bare} />
    <path d="M61 15h22v66H61z" fill="none" strokeWidth="2.5" /><path d="M52 5h40v86H52z" fill="none" />
    <path d="M42 27l25-17v36z" fill="#fff" stroke="#8b98a8" strokeWidth="1.5" /><path d="M52 27h.1M60 21h.1M60 34h.1" stroke="#8b98a8" strokeWidth="4" />
    <g transform="translate(-2 3) scale(.68)" strokeWidth="4.2">{sprayGun('#fff')}</g>
    {coat(1)}
  </>,
  // Second coat: a shining door hanging on the drying rack.
  'Final Coat': <>
    <path d="M9 12v79M87 12v79" strokeWidth="8" /><path d="M9 12v79M87 12v79" stroke="#fff" strokeWidth="3" />
    <rect x="3" y="5" width="90" height="10" rx="3" fill="#fff" /><path d="M34 15v9M66 15v9" strokeWidth="4" />
    <path d="M21 24h58v64H21z" fill={PAINT} /><path d="M32 35h36v42H32z" fill={PAINT_D} strokeWidth="2.5" />
    <path d="M40 60l20-23M48 68l16-18" stroke="#fff" strokeWidth="5" />
    {coat(2)}
  </>,
  // A painted door going onto its cabinet, hinges ready.
  'Doors Hinged': <>
    <path d="M10 84h36v7H10z" fill={INK} /><path d="M4 10h46v74H4z" fill={PAINT_D} /><path d="M11 17h32v60H11z" fill="#2b3f49" /><path d="M12 47h30" stroke={PAINT_L} strokeWidth="4" />
    <g transform="translate(5 0)">{paintedDoor}<path d="M42 24h12v9H42zM42 65h12v9H42z" fill={YELLOW} /></g>
    <path d="M78 41H50V30L28 49l22 19V57h28z" fill={ORANGE} />
  </>,
  // A drawer front with its handle, on the drawer.
  'Hardware Installed': <>
    <path d="M6 42L28 16h64L70 42z" fill={WOOD_L} /><path d="M19 38L34 21h47L66 38z" fill={HOLE} strokeWidth="2.5" />
    <path d="M70 42l22-26v32L70 82z" fill={WOOD} /><path d="M70 60l22-29v11L70 73z" fill={STEEL_L} /><path d="M76 60h.1M86 46h.1" strokeWidth="4.5" />
    <path d="M3 42h67v47H3z" fill={PAINT_L} /><path d="M11 50h51v31H11z" fill={PAINT} strokeWidth="2.5" />
    <path d="M22 60v9M51 60v9" strokeWidth="6" /><rect x="15" y="62" width="43" height="10" rx="5" fill={YELLOW} />
  </>,
  // The finished cabinet, looked over: an orange tick, since blue means "done" on these screens.
  'Quality Check': <>
    <path d="M12 82h52v7H12z" fill={INK} /><path d="M5 8h66v74H5z" fill={PAINT_D} />
    <path d="M11 32h25v44H11zM40 32h25v44H40z" fill={PAINT_L} /><path d="M11 14h54v14H11z" fill={PAINT_L} /><path d="M32 21h12M31 50v9M45 50v9" strokeWidth="4" />
    <circle cx="67" cy="60" r="26" fill="#fff" strokeWidth="4" /><path d="M54 60l10 11 17-21" fill="none" stroke={ORANGE} strokeWidth="10" />
  </>,
  // The plywood top coming down onto the base cabinet.
  'Subtop Cut': <>
    <path d="M18 85h60v7H18z" fill={INK} /><path d="M12 56h72v29H12z" fill={PAINT} /><path d="M48 56v29M42 66v8M54 66v8" />
    <path d="M2 20L18 5h76L80 20z" fill={WOOD_L} /><path d="M2 20h78v10H2z" fill={WOOD} /><path d="M80 20L94 5v10L80 30z" fill={WOOD_D} />
    {[24, 60].map((x) => <path key={x} d={`M${x} 33h8v8h7L${x + 4} 54 ${x - 7} 41h7z`} fill={ORANGE} />)}
  </>,
  // The back of the truck, open, a cabinet going up the ramp.
  Loaded: <>
    <path d="M17 72h12v12H17zM67 72h12v12H67z" fill={DARK} />
    <rect x="9" y="4" width="78" height="66" rx="3" fill="#fff" /><path d="M17 12h62v52H17z" fill="#27313d" />
    <path d="M8 66h80v9H8z" fill={STEEL} /><path d="M15 70.5h.1M81 70.5h.1" stroke={RED} strokeWidth="7" />
    <path d="M28 72h40l12 20H16z" fill={STEEL_L} /><path d="M24 80h48M20 87h56" strokeWidth="2" />
    <path d="M28 28h40v44H28z" fill={PAINT} /><path d="M33 33h13v34H33zM50 33h13v34H50z" fill={PAINT_L} strokeWidth="2.5" />
    <circle cx="35" cy="76" r="5" fill={ORANGE} /><circle cx="61" cy="76" r="5" fill={ORANGE} />
  </>,
  // The truck in front of the client's house.
  Delivered: <>
    <path d="M36 36h50v48H36z" fill="#fff3d6" /><path d="M29 39L61 7l32 32z" fill={RED} />
    <path d="M66 52h13v32H66z" fill={WOOD_D} /><path d="M46 43h13v11H46z" fill="#bfe3ff" />
    <g transform="translate(0 41) scale(.62)" strokeWidth="4.6">{truck}</g><path d="M3 93h90" />
  </>,
  // The kitchen in place: uppers, hood, stove, counter.
  Installed: <>
    <path d="M3 4h90v84H3z" fill="#fff3d6" />
    <path d="M3 4h29v31H3zM64 4h29v31H64z" fill={PAINT} /><path d="M17.5 4v31M78.5 4v31" strokeWidth="2.5" />
    <path d="M41 4h14v12l8 13H33l8-13z" fill={STEEL} />
    <path d="M3 57h90v31H3z" fill={PAINT} /><path d="M17.5 57v31M78.5 57v31" strokeWidth="2.5" />
    <path d="M33 53h30v35H33z" fill={DARK} /><path d="M39 67h18v13H39z" fill={ORANGE} />
    <path d="M1 49h94v9H1z" fill="#fff" /><path d="M75 49V39h9v4" fill="none" strokeWidth="4" /><path d="M39 47h18" strokeWidth="5" />
  </>,
  // The list with every line crossed off.
  'Punch list done': <>
    {clipboard}
    {[33, 50, 67].map((y) => <g key={y}><path d={`M30 ${y}l5 6 9-11`} fill="none" stroke="#1d4ed8" strokeWidth="6" /><path d={`M51 ${y + 1}h15`} stroke="#8b95a5" strokeWidth="5" /></g>)}
  </>,
};

// Full-color pictures that are not a step, asked for through FactIcon.
const EXTRA_ART = {
  noFrames: NO_FRAMES,
  noCrown: NO_CROWN,
  sink: <>
    <path d="M44 50V22q0-14 14-14t14 12v6" fill="none" strokeWidth="14" /><path d="M44 50V22q0-14 14-14t14 12v6" fill="none" stroke={STEEL} strokeWidth="8" />
    <path d="M72 34v.1M72 43v.1" stroke={BLUE} strokeWidth="6" />
    <path d="M10 54h76l-6 32q-1 4-5 4H21q-4 0-5-4z" fill={STEEL_L} /><path d="M4 48h88v10H4z" fill={STEEL} /><path d="M42 74h12" strokeWidth="5" />
  </>,
  microwave: <>
    <path d="M14 78h10v6H14zM72 78h10v6H72z" fill={INK} /><rect x="3" y="18" width="90" height="60" rx="6" fill={STEEL} />
    <rect x="11" y="26" width="52" height="44" rx="3" fill={DARK} /><path d="M20 58l16-20M32 60l12-15" stroke="#dff1ff" strokeWidth="4" />
    <rect x="70" y="27" width="16" height="10" fill="#9be7b0" /><path d="M74 47h.1M82 47h.1M74 56h.1M82 56h.1M74 65h.1M82 65h.1" strokeWidth="6" />
  </>,
  cabinets: <>
    {[[4, 6], [50, 6], [27, 48]].map(([x, y]) => <g key={x}><path d={`M${x} ${y}h42v42H${x}z`} fill={PAINT_D} /><path d={`M${x + 5} ${y + 5}h14v32H${x + 5}zM${x + 23} ${y + 5}h14v32H${x + 23}z`} fill={PAINT_L} strokeWidth="2.5" /></g>)}
  </>,
  // Two lengths of crown, the same shape as on top of the cabinet in the crown step.
  crown: <>
    {[8, 52].map((y) => <g key={y}><path d={`M3 ${y}h90v11q-13 1-15 12-1 11-9 12H27q-8-1-9-12-2-11-15-12z`} fill="#e07b26" /><path d={`M8 ${y + 11}h80M19 ${y + 24}h58`} strokeWidth="2.5" /></g>)}
  </>,
};

function Picture({ size, children }) {
  return (
    <svg className="shop-pic" width={size} height={size} viewBox="0 0 96 96" aria-hidden="true" stroke={INK} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
      {children}
    </svg>
  );
}

// One-color station pictures (48 × 48, strokes only) for small sizes and tinted places.
const STATION_LINES = {
  paperwork: <><rect x="11" y="9" width="26" height="33" rx="3" /><rect x="18" y="5" width="12" height="7" rx="2" /><path d="M17 21h14M17 28h14M17 35h8" /></>,
  cut: <><polygon points={blade(24, 24, 20, 12)} /><circle cx="24" cy="24" r="4" /></>,
  build: <><rect x="8" y="10" width="32" height="30" rx="2" /><path d="M24 10v30M8 40l-2 4M40 40l2 4M20 22v6M28 22v6" /></>,
  finish: <><rect x="6" y="15" width="22" height="9" rx="3" /><path d="M10 24h9l-2 18H9zM13 15V6h11v9M28 19.5h4M38 11h.1M38 20h.1M38 29h.1M44 15h.1M44 25h.1" /></>,
  assemble: <><rect x="6" y="12" width="16" height="24" rx="2" /><rect x="26" y="12" width="16" height="24" rx="2" /><rect x="21" y="10" width="6" height="28" rx="3" /><path d="M14 18h.1M14 30h.1M34 18h.1M34 30h.1" /></>,
  out: <><rect x="4" y="13" width="25" height="20" rx="2" /><path d="M29 19h8l7 7v7H29z" /><circle cx="13" cy="36" r="4" fill="#fff" /><circle cx="36" cy="36" r="4" fill="#fff" /></>,
};

/** A station's picture in full color, or its one-color line version when a `color` is given. */
export function StationIcon({ station, size = 34, color }) {
  if (!color) return <Picture size={size}>{STATION_ART[station] ?? STATION_ART.out}</Picture>;
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" fill="none" stroke={color} strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
      {STATION_LINES[station] ?? STATION_LINES.out}
    </svg>
  );
}

/** A step's picture. A step without one (or asked for in one `color`) shows its station's. */
export function StepIcon({ step, station, size = 72, color }) {
  const art = STEP_ART[step];
  if (!art || color) return <StationIcon station={station} size={size} color={color} />;
  return <Picture size={size}>{art}</Picture>;
}

// Small signs in one color, with a light tint of it inside.
const calendar = <><rect x="5" y="9" width="38" height="35" rx="4" /><path d="M5 19h38" /><path d="M15 4v9M33 4v9" /></>;
const FACT_ART = {
  truck: <><rect x="4" y="11" width="25" height="23" rx="2" /><path d="M29 18h8l7 8v8H29z" /><circle cx="13" cy="37" r="4.5" /><circle cx="36" cy="37" r="4.5" /></>,
  house: <><path d="M10 20v22h28V20" /><path d="M4 23L24 6l20 17" /><path d="M20 42V29h8v13" /></>,
  pin: <><path d="M24 45c10-12 15-18 15-25a15 15 0 0 0-30 0c0 7 5 13 15 25z" /><circle cx="24" cy="19" r="5" /></>,
  phone: <path d="M12 6l7 1 3 9-5 4c2 5 6 9 11 11l4-5 9 3 1 7c-1 4-4 6-8 6C20 40 8 28 6 14c0-4 2-7 6-8z" />,
  // A plain paint can. Never the job's actual color: a guess from the name would be believed.
  paint: <><path d="M8 17C8 0 40 0 40 17" fill="none" /><path d="M8 17v22c0 3 7 5 16 5s16-2 16-5V17" /><ellipse cx="24" cy="17" rx="16" ry="5" /><path d="M31 21v9a3 3 0 0 0 6 0V20" fillOpacity="1" /></>,
  tape: <><circle cx="22" cy="23" r="18" /><circle cx="22" cy="23" r="7" /><path d="M22 41h23" fill="none" /></>,
  // Sheet goods, one on the other.
  materials: <><path d="M4 34l20-9 20 9-20 9z" /><path d="M4 25l20-9 20 9-20 9z" /><path d="M4 16l20-9 20 9-20 9z" fill="#fff" fillOpacity="1" /></>,
  door: <><rect x="9" y="4" width="30" height="40" rx="1" /><rect x="16" y="11" width="16" height="26" /></>,
  hardware: <><path d="M4 9h40v14H4zM4 27h40v14H4z" /><path d="M17 16h14M17 34h14" strokeWidth="5" /></>,
  lock: <><rect x="9" y="21" width="30" height="22" rx="4" /><path d="M15 21v-7a9 9 0 0 1 18 0v7" fill="none" /><path d="M24 29v6" /></>,
  undo: <path d="M16 8L6 18l10 10M7 18h21a11 11 0 0 1 0 22H16" fill="none" />,
  retry: <path d="M41 24a17 17 0 1 1-5-12M37 3v10H27" fill="none" />,
  clock: <><circle cx="24" cy="24" r="19" /><path d="M24 12v12l8 6" fill="none" /></>,
  hourglass: <><path d="M12 5c0 12 9 13 9 19s-9 7-9 19h24c0-12-9-13-9-19s9-7 9-19z" /><path d="M15 41c1-7 9-6 9-11 0 5 8 4 9 11z" fillOpacity="1" /><path d="M8 5h32M8 43h32" strokeWidth="5" /></>,
  calendar: <>{calendar}<path d="M14 27h.1M24 27h.1M34 27h.1M14 36h.1M24 36h.1" strokeWidth="5" /></>,
  calendarAsk: <>{calendar}<path d="M19 27q0-4 5-4t5 4q0 3-5 5M24 38h.1" fill="none" /></>,
  flag: <><path d="M10 4v41" /><path d="M10 6h30l-7 10 7 10H10z" /><path d="M10 6h10v10H10zM20 16h10v10H20z" fillOpacity="1" /></>,
  // Loaded carts piling up behind one another.
  jam: <><path d="M3 22h13v14H3zM17 15h13v21H17zM31 5h14v31H31z" /><path d="M31 15h14M31 25h14M17 25h13" /><path d="M9 42h.1M23 42h.1M38 42h.1" strokeWidth="8" /></>,
  wifiOff: <><path d="M4 19q20-17 40 0M12 28q12-10 24 0" fill="none" /><path d="M24 38h.1" strokeWidth="8" /><path d="M8 42L40 6" /></>,
  back: <path d="M30 8L14 24l16 16" fill="none" />,
  hand: <path d="M17 27V9a4 4 0 0 1 8 0v13l11 3q5 2 4 7l-2 12H20L9 31q-1-5 4-4z" />,
  check: <path d="M8 26l11 11 21-26" fill="none" strokeWidth="8" />,
  close: <path d="M11 11l26 26M37 11L11 37" fill="none" strokeWidth="7" />,
  minus: <path d="M9 24h30" strokeWidth="9" />,
  next: <><circle cx="24" cy="24" r="20" /><path d="M13 24h20M24 14l10 10-10 10" fill="none" strokeWidth="5" /></>,
};

/** A small sign: one-color line signs in `color`, or one of the full-color extras (sink, microwave, noFrames, …). */
export function FactIcon({ name, size = 32, color = BROWN }) {
  if (EXTRA_ART[name]) return <Picture size={size}>{EXTRA_ART[name]}</Picture>;
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" style={{ color }} fill="currentColor" fillOpacity=".14" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round">
      {FACT_ART[name]}
    </svg>
  );
}

// How soon a job leaves, told by outline as well as color: a stop sign, a ringing alarm, an hourglass, a thumb up, a
// round tick (finished in time), a clipboard (punch list), a calendar with "!" (doubtful date) or "?" (no date).
const page = <><path d="M6 10h36v34H6z" fill="#fff" /><path d="M6 19h36M15 5v9M33 5v9" /></>;
const SIGNAL_ART = {
  late: <><path d="M15 3h18l12 12v18L33 45H15L3 33V15z" fill="#fff" /><path d="M24 12v15M24 36h.1" stroke="#1f1613" strokeWidth="6.5" /></>,
  now: <><path d="M4 14l9-9M44 14l-9-9M12 40l-4 5M36 40l4 5" strokeWidth="5" /><circle cx="24" cy="26" r="17" fill="#fff" /><path d="M24 15v11l7 5" /></>,
  soon: <><path d="M12 5c0 12 9 13 9 19s-9 7-9 19h24c0-12-9-13-9-19s9-7 9-19z" fill="#fff" /><path d="M15 41c1-7 9-6 9-11 0 5 8 4 9 11z" fill="currentColor" /><path d="M8 5h32M8 43h32" strokeWidth="5" /></>,
  ok: <><path d="M4 22h9v21H4z" fill="currentColor" /><path d="M13 23l9-18q7 0 6 8l-1 6h12q5 1 4 6l-3 14q-1 4-5 4H13z" fill="#fff" /></>,
  ready: <><circle cx="24" cy="24" r="21" fill="#fff" /><path d="M13 25l8 9 14-18" stroke="#1d4ed8" strokeWidth="7" /></>,
  punch: <><rect x="8" y="8" width="32" height="37" rx="4" fill="#fff" /><rect x="17" y="3" width="14" height="9" rx="2" fill="#fff" /><path d="M15 21h.1M23 21h10M15 29h.1M23 29h10M15 37h.1M23 37h10" strokeWidth="4" /></>,
  old: <>{page}<path d="M24 24v8M24 38.5h.1" strokeWidth="5" /></>,
  none: <>{page}<path d="M19 27q0-4 5-4t5 4q0 3-5 5M24 39h.1" /></>,
};

export function SignalIcon({ level, size = 44 }) {
  return (
    <svg className="st-signal" width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="3.6" strokeLinecap="round" strokeLinejoin="round">
      {SIGNAL_ART[level] ?? SIGNAL_ART.none}
    </svg>
  );
}
