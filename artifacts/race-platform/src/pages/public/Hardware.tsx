import { Link } from "wouter";
import { ChevronRight, CloudOff, Download, Monitor, Smartphone, Wifi } from "lucide-react";
import { Button } from "@/components/ui/button";
import { HardwareFlow, HardwareImage } from "@/components/public/HardwareArt";

/**
 * /hardware: how RM Roost timing hardware works, in plain words. RM TrackR is
 * the hardware this page is about; RFID stickers get one line at the end. Wording stays
 * vendor-neutral (no third-party timing brands). Pictures: components/public/HardwareArt.tsx.
 */

const PARTS = [
  {
    key: "transponder" as const, step: 1, title: "RM TrackR active transponder",
    alt: "RM TrackR active transponder mounted on a dirt bike",
    body: [
      "A small active transponder mounted on the bike, usually on the front fork. Active means it has its own power and sends its own signal, so every pass is picked up at full race speed, in the mud and in a tight pack.",
      "Each RM TrackR has its own number, and RM Roost links that number to the rider when they register.",
      "Riders can bring their own or rent one from the club on race day. RM Roost tracks rentals and reminds riders to return them.",
    ],
  },
  {
    key: "loop" as const, step: 2, title: "Timing loop at the finish line",
    alt: "Timing loop cable buried under the finish line",
    body: [
      "A cable laid across the track, just under the dirt at the finish line. It creates a detection field: every time a transponder passes over it, the reader hears it.",
      "Add more loops at split points around the track for section times. Loops stay connected all day.",
    ],
  },
  {
    key: "reader" as const, step: 3, title: "RM TrackR Reader",
    alt: "RM TrackR Reader box at the side of the track",
    body: [
      "The box at the side of the track that the loops plug into. It hears each RM TrackR as it crosses and records which one it was and the exact time.",
      "One reader handles the finish line and your split loops. It connects to a laptop at the track with a network cable or Wi-Fi.",
    ],
  },
  {
    key: "desktop" as const, step: 4, title: "RM Roost desktop app",
    alt: "Laptop at the track running the RM Roost Desktop Scoring App",
    body: [
      "Download the RM Roost Desktop Scoring App to a Windows or Mac laptop at the track. The reader connects straight to it, and it runs your whole race day: check-in, scoring, lap times and results.",
      "It doesn't need internet. When the laptop is online, every crossing reaches RM Roost within seconds, so riders and fans follow along live. If the signal drops, scoring keeps going and everything syncs when you're back online.",
    ],
  },
  {
    key: "live" as const, step: 5, title: "Live results everywhere",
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
          When the laptop has internet, every crossing shows up live on phones and the website within seconds.
        </p>
      </section>

      {/* Each part */}
      <section className="container mx-auto px-4 mt-14 space-y-12" aria-label="Each piece of hardware">
        {PARTS.map(({ key, step, title, alt, body }, i) => (
          <article key={key} className={`grid md:grid-cols-2 gap-6 md:gap-10 items-center ${i % 2 ? "md:[&>*:first-child]:order-2" : ""}`}>
            <HardwareImage k={key} alt={alt} />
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
            <p className="text-sm text-[#333] mt-2">The desktop app sends every crossing to RM Roost within seconds. Riders, families and fans follow live on their phones and the website.</p>
          </div>
          <div className="rounded-[12px] bg-[#F2F2F2] p-5">
            <h3 className="font-heading font-bold uppercase text-[17px] text-[#242424] flex items-center gap-2"><CloudOff size={18} className="text-primary" aria-hidden /> No signal at the track</h3>
            <p className="text-sm text-[#333] mt-2">The desktop app keeps running the whole race day on the laptop by itself. Results sync to RM Roost when you're back online.</p>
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
            ["A laptop", "Windows or Mac, running the free RM Roost Desktop Scoring App."],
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
                <Download size={16} className="mr-1" aria-hidden /> Download RM Roost
              </Button>
            </a>
          </div>
        </div>
        <p className="text-xs text-muted-foreground mt-3 flex items-center gap-1.5"><Monitor size={14} aria-hidden /> The Desktop Scoring App downloads for Windows and Mac from the bottom of the home page.</p>
      </section>
    </div>
  );
}
