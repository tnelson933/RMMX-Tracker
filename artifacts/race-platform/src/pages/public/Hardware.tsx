import { Link } from "wouter";
import { ChevronRight, CloudOff, Download, Monitor, Smartphone, Wifi } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  BikeArt, HardwareFlow, LaptopArt, LoopArt, PhoneArt, PhotoSlot, ReaderArt,
} from "@/components/public/HardwareArt";

/**
 * /hardware: how RM Roost timing hardware works, in plain words. RM TrackR is
 * the hardware this page is about; RFID stickers get one line at the end. Wording stays
 * vendor-neutral (no third-party timing brands).
 */

// PHOTO SLOTS: when the owner supplies real hardware photos, put them in
// race-platform/public/hardware/ and set the paths here (e.g. "/hardware/transponder.jpg").
// Until then each slot shows the drawing as a finished panel.
const HARDWARE_PHOTOS: Record<"transponder" | "loop" | "reader" | "connect" | "live", string | null> = {
  transponder: null,
  loop: null,
  reader: null,
  connect: null,
  live: null,
};
const photo = (k: keyof typeof HARDWARE_PHOTOS) => {
  const p = HARDWARE_PHOTOS[k];
  return p ? `${import.meta.env.BASE_URL}${p.replace(/^\//, "")}` : null;
};

const PARTS = [
  {
    key: "transponder" as const, Art: BikeArt, step: 1, title: "RM TrackR active transponder",
    alt: "RM TrackR active transponder mounted on a dirt bike",
    body: [
      "A small active transponder mounted on the bike, usually on the front fork. Active means it has its own power and sends its own signal, so every pass is picked up at full race speed, in the mud and in a tight pack.",
      "Each RM TrackR has its own number, and RM Roost links that number to the rider when they register.",
      "Riders can bring their own or rent one from the club on race day. RM Roost tracks rentals and reminds riders to return them.",
    ],
  },
  {
    key: "loop" as const, Art: LoopArt, step: 2, title: "Timing loop at the finish line",
    alt: "Timing loop cable buried under the finish line",
    body: [
      "A cable laid across the track, just under the dirt at the finish line. It creates a detection field: every time a transponder passes over it, the reader hears it.",
      "Add more loops at split points around the track for section times. Loops stay connected all day.",
    ],
  },
  {
    key: "reader" as const, Art: ReaderArt, step: 3, title: "RM TrackR Reader",
    alt: "RM TrackR Reader box at the side of the track",
    body: [
      "The box at the side of the track that the loops plug into. It hears each RM TrackR as it crosses and records which one it was and the exact time.",
      "One reader handles the finish line and your split loops. It connects to a laptop at the track with a network cable or Wi-Fi.",
    ],
  },
  {
    key: "connect" as const, Art: LaptopArt, step: 4, title: "RM Connect on a laptop",
    alt: "Laptop at the track running RM Connect",
    body: [
      "RM Connect is a free app for a laptop at the track. It pairs with your club once, finds the reader, and sends every crossing to RM Roost as it happens.",
      "No internet at your track? Use the RM Roost Desktop Scoring App instead: it connects to the reader itself, scores the races offline, and syncs results when you're back online.",
    ],
  },
  {
    key: "live" as const, Art: PhoneArt, step: 5, title: "Live results everywhere",
    alt: "Phone showing live race positions",
    body: [
      "Laps, positions and gaps update live on the RM Roost website, the free rider app, the announcer screen and any TV at the track.",
      "When a moto finishes, you review and publish official results, and series points update on their own.",
    ],
  },
];

export default function Hardware() {
  return (
    <div className="pb-16">
      {/* Hero */}
      <section className="bg-[#242424] text-white border-b-[3px] border-primary">
        <div className="container mx-auto px-4 py-10 md:py-14">
          <span className="font-heading font-bold text-xs sm:text-sm uppercase tracking-[2px] text-[#BDBDBD]">Live Active Transponder Tracking with RM TrackR</span>
          <h1 className="font-heading font-extrabold uppercase text-[32px] sm:text-[44px] leading-tight mt-2 max-w-3xl">How RM Roost timing works</h1>
          <p className="text-[17px] text-white/85 mt-3 max-w-xl [text-wrap:pretty]">
            An RM TrackR active transponder on every bike, a loop under the finish line, an RM TrackR Reader at the track, and a laptop that sends each lap to RM Roost. Here's each piece, in order.
          </p>
        </div>
      </section>

      {/* The flow */}
      <section className="container mx-auto px-4 mt-10" aria-labelledby="hw-flow">
        <h2 id="hw-flow" className="font-heading font-bold uppercase text-[22px] sm:text-[26px] text-[#242424] mb-5">From the bike to your phone</h2>
        <HardwareFlow />
        <p className="text-sm text-muted-foreground mt-4 flex items-center gap-2">
          <Wifi size={16} className="text-primary shrink-0" aria-hidden />
          When the track has internet, every crossing shows up live on phones and the website.
        </p>
      </section>

      {/* Each part */}
      <section className="container mx-auto px-4 mt-14 space-y-12" aria-label="Each piece of hardware">
        {PARTS.map(({ key, Art, step, title, alt, body }, i) => (
          <article key={key} className={`grid md:grid-cols-2 gap-6 md:gap-10 items-center ${i % 2 ? "md:[&>*:first-child]:order-2" : ""}`}>
            <PhotoSlot src={photo(key)} alt={alt} Art={Art} />
            <div>
              <div className="font-heading font-bold uppercase text-sm tracking-[2px] text-primary">Step {step}</div>
              <h3 className="font-heading font-extrabold uppercase text-[24px] sm:text-[28px] text-[#242424] leading-tight mt-1 text-balance">{title}</h3>
              {body.map(t => <p key={t.slice(0, 20)} className="text-[16px] text-[#333] mt-3 leading-relaxed [text-wrap:pretty]">{t}</p>)}
            </div>
          </article>
        ))}
      </section>

      {/* Online or offline */}
      <section className="container mx-auto px-4 mt-14" aria-labelledby="hw-modes">
        <h2 id="hw-modes" className="font-heading font-bold uppercase text-[22px] sm:text-[26px] text-[#242424] mb-5">With or without internet</h2>
        <div className="grid md:grid-cols-2 gap-4">
          <div className="rounded-[12px] bg-[#F2F2F2] p-5">
            <h3 className="font-heading font-bold uppercase text-[17px] text-[#242424] flex items-center gap-2"><Smartphone size={18} className="text-primary" aria-hidden /> Track has internet</h3>
            <p className="text-sm text-[#333] mt-2">RM Connect sends crossings to RM Roost. Riders, families and fans follow live on their phones, and you run race day from any browser.</p>
          </div>
          <div className="rounded-[12px] bg-[#F2F2F2] p-5">
            <h3 className="font-heading font-bold uppercase text-[17px] text-[#242424] flex items-center gap-2"><CloudOff size={18} className="text-primary" aria-hidden /> No signal at the track</h3>
            <p className="text-sm text-[#333] mt-2">The Desktop Scoring App connects to the reader directly and runs the whole race day on the laptop. Results sync to RM Roost when you're back online.</p>
          </div>
        </div>
      </section>

      {/* What you need */}
      <section className="container mx-auto px-4 mt-14" aria-labelledby="hw-need">
        <h2 id="hw-need" className="font-heading font-bold uppercase text-[22px] sm:text-[26px] text-[#242424] mb-5">What a club needs</h2>
        <ul className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {[
            ["RM TrackR active transponders", "One per bike, plus a few rentals for race day."],
            ["Timing loop", "One at the finish line; more for split times."],
            ["RM TrackR Reader", "One per track."],
            ["A laptop", "Running RM Connect or the Desktop Scoring App (both free)."],
          ].map(([t, d]) => (
            <li key={t} className="rounded-[12px] bg-[#F2F2F2] p-4">
              <div className="font-heading font-bold uppercase text-[15px] text-[#242424]">{t}</div>
              <p className="text-sm text-[#555] mt-1 [text-wrap:pretty]">{d}</p>
            </li>
          ))}
        </ul>
        <p className="text-sm text-muted-foreground mt-4">Prefer RFID stickers? RM Roost supports that setup too. Ask us when you get in touch.</p>
      </section>

      {/* CTA */}
      <section className="container mx-auto px-4 mt-14">
        <div className="rounded-[12px] bg-[#242424] text-white border-b-[3px] border-primary p-6 sm:p-10 flex flex-col md:flex-row md:items-center gap-6 justify-between">
          <div>
            <h2 className="font-heading font-extrabold uppercase text-[24px] sm:text-[30px] leading-tight">Ready to time your races?</h2>
            <p className="text-white/85 mt-2 max-w-xl">Tell us about your club or track. We'll help you choose the hardware and get set up on RM Roost.</p>
          </div>
          <div className="flex flex-col sm:flex-row gap-3 shrink-0">
            <Link href="/organizers">
              <Button className="min-h-[44px] px-8 bg-white text-[#242424] border-white hover:bg-[#F2F2F2] w-full">Talk to us <ChevronRight size={16} className="ml-1" aria-hidden /></Button>
            </Link>
            <a href={`${import.meta.env.BASE_URL}#home-organizers`}>
              <Button variant="outline" className="min-h-[44px] px-6 border-2 border-white/80 text-white bg-transparent hover:bg-white/10 w-full">
                <Download size={16} className="mr-1" aria-hidden /> Get the apps
              </Button>
            </a>
          </div>
        </div>
        <p className="text-xs text-muted-foreground mt-3 flex items-center gap-1.5"><Monitor size={14} aria-hidden /> RM Connect and the Desktop Scoring App download from the bottom of the home page.</p>
      </section>
    </div>
  );
}
