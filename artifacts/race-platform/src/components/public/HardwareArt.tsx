import { ChevronDown, ChevronRight } from "lucide-react";

/**
 * Pictures of the timing hardware for the public /hardware and /organizers
 * pages. The owner supplied the images (2026-12-08). Each is a 4:3 WebP in
 * race-platform/public/hardware-images/: `<key>.webp` (1152 × 864) for the large
 * pictures and `<key>-sm.webp` (480 × 360) for the step strip. To change a
 * picture, replace both files with the same names. (Not public/hardware/: a
 * folder named like the /hardware page makes the server redirect the page.)
 */
export type HardwareKey = "transponder" | "loop" | "reader" | "desktop" | "live";

const src = (key: HardwareKey, small = false) => `${import.meta.env.BASE_URL}hardware-images/${key}${small ? "-sm" : ""}.webp`;

/** A hardware picture at 4:3, on a white panel (the images have white backgrounds). */
export function HardwareImage({ k, alt }: { k: HardwareKey; alt: string }) {
  return (
    <div className="w-full aspect-[4/3] rounded-[12px] bg-white border-2 border-[#ECECEC] overflow-hidden">
      <img
        src={src(k)}
        srcSet={`${src(k, true)} 480w, ${src(k)} 1152w`}
        sizes="(min-width: 768px) 50vw, 100vw"
        alt={alt}
        width={1152}
        height={864}
        loading="lazy"
        decoding="async"
        className="w-full h-full object-contain"
      />
    </div>
  );
}

/** The five parts, in the order a lap travels through them. */
export const FLOW_STEPS: readonly { key: HardwareKey; title: string; text: string }[] = [
  { key: "transponder", title: "RM TrackR on the bike", text: "An active transponder with its own number for each rider." },
  { key: "loop", title: "Loop at the finish line", text: "A cable under the dirt detects every pass." },
  { key: "reader", title: "RM TrackR Reader", text: "Records the exact time of each crossing." },
  { key: "desktop", title: "RM Roost desktop app", text: "Runs race day on a laptop at the track, with or without internet." },
  { key: "live", title: "Live results", text: "Laps and positions on phones and the website." },
];

/** transponder → loop → reader → RM Roost desktop app → live results, with arrows (down on phones, across on wide screens). */
export function HardwareFlow({ compact = false }: { compact?: boolean }) {
  return (
    <ol className="flex flex-col lg:flex-row items-stretch gap-2 lg:gap-0" aria-label="How a lap gets from the bike to live results">
      {FLOW_STEPS.map(({ key, title, text }, i) => (
        <li key={key} className="contents">
          <div className="flex-1 flex lg:flex-col items-center gap-4 lg:gap-2 rounded-[12px] bg-white border-2 border-[#ECECEC] p-3 lg:p-4 lg:text-center">
            <img
              src={src(key, true)}
              alt=""
              width={480}
              height={360}
              loading="lazy"
              decoding="async"
              className={`${compact ? "w-20 lg:w-28" : "w-28 lg:w-36"} h-auto aspect-[4/3] object-contain shrink-0`}
            />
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
