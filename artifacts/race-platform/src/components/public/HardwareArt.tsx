import { ChevronDown, ChevronRight } from "lucide-react";

/**
 * Simple drawings of the timing hardware for the public /hardware and
 * /organizers pages, in the brand colours (charcoal #242424, red #B30000).
 * They're diagrams, not product photos: no real product or brand is drawn.
 */

// Flat style (ui-ux-pro-max "flat-design"): solid fills, no shadows or
// gradients, a small palette, 2–3px detail strokes, rounded joins.
// Red is reserved for the timing signal (transponder, waves, loop, its
// cable, the upload to RM Roost, "live"), so it teaches the system at a glance
// (Impeccable critique, 2026-12-08).
const INK = "#242424";
const DARK = "#3A3A3A";
const RED = "#B30000";
const GREY = "#8C8C8C";
const STEEL = "#BDBDBD";
const LIGHT = "#E2E2E2";
const DIRT = "#D8CCBC";

type ArtProps = { className?: string; title?: string };

function Svg({ children, className, title }: ArtProps & { children: React.ReactNode }) {
  return (
    <svg viewBox="0 0 160 120" className={className} role={title ? "img" : undefined} aria-hidden={title ? undefined : true} aria-label={title}>
      {children}
    </svg>
  );
}

/** Radio waves from (x, y), pointing along `angle` degrees (0 = right, 90 = down). */
function Waves({ x, y, angle = 0, color = RED }: { x: number; y: number; angle?: number; color?: string }) {
  return (
    <g fill="none" stroke={color} strokeWidth={2.5} strokeLinecap="round" transform={`rotate(${angle} ${x} ${y})`}>
      {[6, 11, 16].map((r, i) => (
        <path key={r} d={`M ${x + r * 0.6} ${y - r * 0.8} A ${r} ${r} 0 0 1 ${x + r * 0.6} ${y + r * 0.8}`} opacity={1 - i * 0.2} />
      ))}
    </g>
  );
}

/**
 * The RM TrackR Reader, drawn at 92 × 70 from (0, 0): display, status lights,
 * loop inputs and a network port along the bottom. Shared by ReaderArt and
 * the small reader in LoopArt so they're the same box.
 */
function ReaderGlyph({ transform }: { transform?: string }) {
  return (
    <g transform={transform}>
      <rect x={0} y={0} width={92} height={70} rx={8} fill={INK} />
      <rect x={0} y={0} width={92} height={12} rx={6} fill={DARK} />
      <rect x={8} y={20} width={46} height={12} rx={2} fill={DARK} />
      <rect x={12} y={25} width={26} height={3} rx={1.5} fill="#fff" />
      <circle cx={68} cy={26} r={4} fill={RED} />
      <circle cx={80} cy={26} r={4} fill="#fff" />
      <circle cx={68} cy={38} r={4} fill={GREY} />
      <circle cx={80} cy={38} r={4} fill={GREY} />
      {[14, 28, 42, 56].map(x => <rect key={x} x={x - 4} y={54} width={8} height={8} rx={1.5} fill={STEEL} />)}
      <rect x={72} y={54} width={12} height={8} rx={1.5} fill={STEEL} />
    </g>
  );
}

/** A motocross bike facing right, with the RM TrackR active transponder (red) on the lower fork leg. */
export function BikeArt(p: ArtProps) {
  const wheel = (cx: number) => (
    <g>
      <circle cx={cx} cy={90} r={21} fill="none" stroke={INK} strokeWidth={7} />
      <circle cx={cx} cy={90} r={25} fill="none" stroke={INK} strokeWidth={3} strokeDasharray="3 3.5" />
      <circle cx={cx} cy={90} r={13} fill="none" stroke={STEEL} strokeWidth={2} />
      <circle cx={cx} cy={90} r={3.5} fill={GREY} />
    </g>
  );
  return (
    <Svg {...p}>
      <path d="M6 117 H154" stroke={GREY} strokeWidth={2} strokeLinecap="round" />
      {wheel(36)}
      {wheel(128)}
      {/* swingarm + rear shock */}
      <path d="M36 90 L74 74" stroke={INK} strokeWidth={6} strokeLinecap="round" />
      <path d="M62 50 L68 72" stroke={GREY} strokeWidth={4} strokeLinecap="round" />
      <path d="M63 56 L69 55 M64 61 L70 60 M65 66 L71 65" stroke={INK} strokeWidth={2} strokeLinecap="round" />
      {/* engine */}
      <path d="M72 62 L98 58 L102 80 L80 86 L72 78 Z" fill={GREY} />
      <path d="M86 58 L98 56 L100 68 L88 70 Z" fill={STEEL} />
      <path d="M78 70 h14 M78 75 h16" stroke={INK} strokeWidth={1.5} opacity={0.5} />
      {/* frame */}
      <path d="M108 42 L100 84 M108 42 L76 52" stroke={INK} strokeWidth={4} strokeLinecap="round" strokeLinejoin="round" />
      {/* exhaust: one header curve back to a short muffler by the rear fender */}
      <path d="M98 60 Q104 50 90 50 L58 54" fill="none" stroke={STEEL} strokeWidth={4} strokeLinecap="round" />
      <path d="M30 52 L58 54 L58 61 L32 60 Z" fill={STEEL} />
      {/* rear fender + side panel */}
      <path d="M14 46 L58 42 L70 58 L50 60 L40 52 Z" fill={INK} />
      {/* seat (long and flat) */}
      <path d="M48 43 L94 40" stroke={INK} strokeWidth={8} strokeLinecap="round" />
      {/* radiator shroud + tank: white with a charcoal edge, so red stays for the transponder */}
      <path d="M84 42 L110 36 L116 50 L104 62 L90 60 Z" fill="#fff" stroke={INK} strokeWidth={2} strokeLinejoin="round" />
      {/* fork: upside-down, fat upper tubes, thin lower legs */}
      <path d="M110 34 L120 66" stroke={INK} strokeWidth={8} strokeLinecap="round" />
      <path d="M120 66 L128 90" stroke={STEEL} strokeWidth={5} strokeLinecap="round" />
      {/* front fender (high) + number plate + bars */}
      <path d="M114 60 Q134 52 156 62 L152 66 Q134 60 116 66 Z" fill={INK} />
      <path d="M110 32 L124 37 L121 52 L109 46 Z" fill="#fff" stroke={INK} strokeWidth={2} strokeLinejoin="round" />
      <path d="M98 26 L118 23" stroke={INK} strokeWidth={4} strokeLinecap="round" />
      <path d="M108 26 L110 34" stroke={INK} strokeWidth={4} strokeLinecap="round" />
      {/* RM TrackR active transponder on the lower fork leg, signalling down to the loop */}
      <rect x={117} y={64} width={11} height={18} rx={3} fill={RED} stroke="#fff" strokeWidth={1.5} transform="rotate(-18 122.5 73)" />
      <Waves x={128} y={84} angle={70} />
    </Svg>
  );
}

/**
 * Top: looking down at the finish line. The loop is a cable laid across the
 * full width of the track with a lead to the reader beside it. Bottom: the
 * same spot cut away, showing the cable just under the dirt as a tyre rolls over.
 */
export function LoopArt(p: ArtProps) {
  return (
    <Svg {...p}>
      {/* track, edged with course-marker stakes */}
      <rect x={0} y={26} width={160} height={42} fill={DIRT} />
      {Array.from({ length: 10 }, (_, i) => (
        <g key={i} fill={INK}>
          <circle cx={8 + i * 16} cy={23} r={1.8} />
          <circle cx={8 + i * 16} cy={71} r={1.8} />
        </g>
      ))}
      {/* direction of travel */}
      <path d="M14 47 H36 M30 41 L36 47 L30 53" fill="none" stroke={INK} strokeWidth={3.5} strokeLinecap="round" strokeLinejoin="round" />
      {/* finish line checkers */}
      {Array.from({ length: 12 }, (_, i) => (
        <g key={i}>
          <rect x={86} y={26 + i * 3.5} width={4} height={3.5} fill={i % 2 ? INK : "#fff"} />
          <rect x={90} y={26 + i * 3.5} width={4} height={3.5} fill={i % 2 ? "#fff" : INK} />
        </g>
      ))}
      {/* the loop */}
      <rect x={78} y={28} width={24} height={38} rx={3} fill="none" stroke={RED} strokeWidth={3} strokeDasharray="6 4" />
      {/* lead cable to the reader */}
      <path d="M102 31 Q126 31 126 20" fill="none" stroke={RED} strokeWidth={3} strokeLinecap="round" />
      <ReaderGlyph transform="translate(112 0) scale(0.3)" />
      {/* a transponder approaching the line */}
      <rect x={48} y={42} width={8} height={11} rx={2} fill={RED} stroke="#fff" strokeWidth={1.5} />
      <Waves x={57} y={47.5} angle={0} />

      {/* cut-away: cable just under the dirt */}
      <rect x={0} y={102} width={160} height={18} fill={DIRT} />
      <path d="M0 102 H160" stroke={INK} strokeWidth={2} />
      <circle cx={79.5} cy={109} r={3} fill={RED} />
      <circle cx={100.5} cy={109} r={3} fill={RED} />
      <circle cx={90} cy={90} r={11} fill="none" stroke={INK} strokeWidth={5} />
      <circle cx={90} cy={90} r={2.5} fill={GREY} />
      <Waves x={90} y={93} angle={90} />
    </Svg>
  );
}

/** The RM TrackR Reader beside the track: loop cable in, network cable out, powered by a battery. */
export function ReaderArt(p: ArtProps) {
  return (
    <Svg {...p}>
      <ReaderGlyph transform="translate(30 10) scale(0.92)" />
      {/* loop cable in (from the first loop input) */}
      <path d="M43 67 V104 Q43 110 37 110 H4" fill="none" stroke={RED} strokeWidth={3} strokeLinecap="round" />
      {/* network cable out to the laptop */}
      <path d="M102 67 V96 Q102 102 108 102 H156" fill="none" stroke={GREY} strokeWidth={3} strokeLinecap="round" />
      {/* battery + power lead */}
      <path d="M72 74 V88" stroke={GREY} strokeWidth={3} strokeLinecap="round" />
      <rect x={58} y={88} width={30} height={24} rx={3} fill={INK} />
      <rect x={63} y={85} width={6} height={4} rx={1} fill={STEEL} />
      <rect x={77} y={85} width={6} height={4} rx={1} fill={STEEL} />
      <path d="M66 100 h6 M69 97 v6 M78 100 h6" stroke="#fff" strokeWidth={1.8} strokeLinecap="round" />
    </Svg>
  );
}

/** A laptop running RM Connect: crossings come in by cable and go up to RM Roost. */
export function LaptopArt(p: ArtProps) {
  return (
    <Svg {...p}>
      {/* cloud (RM Roost) */}
      <g fill={STEEL}>
        <circle cx={112} cy={22} r={10} />
        <circle cx={126} cy={16} r={13} />
        <circle cx={140} cy={24} r={9} />
        <rect x={102} y={22} width={46} height={11} rx={5.5} />
      </g>
      <path d="M124 52 V36 M118 42 L124 36 L130 42" fill="none" stroke={RED} strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" />
      {/* laptop */}
      <rect x={34} y={42} width={80} height={52} rx={4} fill={INK} />
      <rect x={39} y={47} width={70} height={42} rx={2} fill="#fff" />
      <rect x={39} y={47} width={70} height={8} fill={DARK} />
      {[0, 1, 2].map(i => (
        <g key={i}>
          <circle cx={46} cy={63 + i * 9} r={2.5} fill={i === 0 ? RED : GREY} />
          <rect x={52} y={61 + i * 9} width={46 - i * 8} height={4} rx={2} fill={LIGHT} />
        </g>
      ))}
      <path d="M24 94 H124 L130 102 H18 Z" fill={DARK} />
      {/* network cable from the reader, into a port on the side */}
      <path d="M2 98 H17" stroke={GREY} strokeWidth={3} strokeLinecap="round" />
      <rect x={17} y={95.5} width={6} height={5} rx={1} fill={STEEL} />
    </Svg>
  );
}

/** A phone showing the live running order. */
export function PhoneArt(p: ArtProps) {
  return (
    <Svg {...p}>
      <rect x={50} y={6} width={60} height={108} rx={10} fill={INK} />
      <rect x={55} y={14} width={50} height={92} rx={5} fill="#fff" />
      <rect x={55} y={14} width={50} height={14} rx={5} fill={DARK} />
      <rect x={55} y={22} width={50} height={6} fill={DARK} />
      {/* live dot */}
      <circle cx={63} cy={21} r={5} fill="none" stroke={RED} strokeWidth={1.5} opacity={0.6} />
      <circle cx={63} cy={21} r={2.8} fill={RED} />
      <rect x={71} y={19.5} width={22} height={3} rx={1.5} fill="#fff" opacity={0.85} />
      {[0, 1, 2, 3, 4].map(i => (
        <g key={i}>
          <rect x={59} y={34 + i * 14} width={9} height={9} rx={2} fill={INK} />
          <text x={63.5} y={41 + i * 14} fontSize={7} fontFamily="Barlow, sans-serif" fontWeight={700} fill="#fff" textAnchor="middle">{i + 1}</text>
          <rect x={72} y={36 + i * 14} width={26 - (i % 3) * 4} height={4} rx={2} fill={LIGHT} />
        </g>
      ))}
    </Svg>
  );
}

/** The five parts, in order, for the flow diagram. */
export const FLOW_STEPS = [
  { key: "bike", Art: BikeArt, title: "RM TrackR on the bike", text: "An active transponder with its own number for each rider." },
  { key: "loop", Art: LoopArt, title: "Loop at the finish line", text: "A cable under the dirt detects every pass." },
  { key: "reader", Art: ReaderArt, title: "RM TrackR Reader", text: "Records the exact time of each crossing." },
  { key: "connect", Art: LaptopArt, title: "RM Connect", text: "A laptop at the track sends crossings to RM Roost." },
  { key: "live", Art: PhoneArt, title: "Live results", text: "Laps and positions on phones and the website." },
] as const;

/** bike → loop → reader → RM Connect → live results, with arrows (down on phones, across on wide screens). */
export function HardwareFlow({ compact = false }: { compact?: boolean }) {
  return (
    <ol className="flex flex-col lg:flex-row items-stretch gap-2 lg:gap-0" aria-label="How a lap gets from the bike to live results">
      {FLOW_STEPS.map(({ key, Art, title, text }, i) => (
        <li key={key} className="contents">
          <div className="flex-1 flex lg:flex-col items-center gap-4 lg:gap-2 rounded-[12px] bg-white border-2 border-[#ECECEC] p-3 lg:p-4 lg:text-center">
            <Art className={compact ? "w-20 h-16 lg:w-24 lg:h-20 shrink-0" : "w-24 h-20 lg:w-32 lg:h-24 shrink-0"} />
            <div>
              <div className="font-heading font-bold uppercase text-[13px] tracking-[1.5px] text-primary">Step {i + 1}</div>
              <div className="font-heading font-bold uppercase text-[16px] text-[#242424] leading-tight">{title}</div>
              {!compact && <p className="text-sm text-[#555] mt-1 [text-wrap:pretty]">{text}</p>}
            </div>
          </div>
          {i < FLOW_STEPS.length - 1 && (
            <div aria-hidden className="flex items-center justify-center text-primary lg:px-1">
              <ChevronDown className="lg:hidden" size={22} strokeWidth={3} />
              <ChevronRight className="hidden lg:block" size={22} strokeWidth={3} />
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}

/**
 * PHOTO SLOT: where a real hardware photo goes. Until the owner supplies one,
 * the drawing shows as a finished panel (data-photo-slot marks it in the DOM).
 * To add a photo, put the file in race-platform/public/hardware/ and set its
 * path in HARDWARE_PHOTOS (pages/public/Hardware.tsx).
 */
export function PhotoSlot({ src, alt, Art }: { src: string | null; alt: string; Art: (p: ArtProps) => React.ReactElement }) {
  if (src) {
    return <img src={src} alt={alt} loading="lazy" className="w-full aspect-[4/3] object-cover rounded-[12px] bg-[#F2F2F2]" />;
  }
  return (
    <div className="w-full aspect-[4/3] rounded-[12px] bg-[#F2F2F2] flex items-center justify-center" data-photo-slot={alt}>
      <Art className="w-3/4 h-3/4" title={alt} />
    </div>
  );
}
