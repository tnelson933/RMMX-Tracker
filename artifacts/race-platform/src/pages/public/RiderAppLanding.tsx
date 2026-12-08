import { useEffect, useState } from "react";
import { Link } from "wouter";
import { QRCodeSVG } from "qrcode.react";
import { ChevronRight, Heart, QrCode, Timer, Trophy, Video, Wrench } from "lucide-react";
import { PublicLayout } from "@/components/layout/PublicLayout";
import { phonePlatform } from "@/lib/appStores";
import { StoreButtons } from "@/components/AppStoreButtons";
import { DemoPhone } from "@/components/rider-demo/DemoPhone";

/**
 * /rider-app: what the free RM Roost rider app does and where to get it.
 * Phones get their own store first; computers get a QR code for /get-app,
 * which sends each phone to its store. The phone is an interactive demo of
 * the app's screens with made-up riders and races (components/rider-demo).
 */

const FEATURES = [
  { icon: Trophy, title: "Results the moment you finish", text: "Every moto, lap times, and your series standings, kept as your race history." },
  { icon: Timer, title: "Live timing", text: "Positions and laps as the race runs, from the pits or the couch." },
  { icon: Heart, title: "Follow riders", text: "Follow friends and teammates and see their results as they come in." },
  { icon: QrCode, title: "Quick Check-In", text: "Check in on race day from your phone, with alerts when your race is up." },
  { icon: Video, title: "Go Live", text: "Stream your race from the fence to the riders who follow you." },
  { icon: Wrench, title: "Bike maintenance", text: "Log oil changes and rebuilds by hours, and see what's due next." },
];

export default function RiderAppLanding() {
  // The QR code is for people on a computer; phones get the store buttons.
  const [getAppUrl, setGetAppUrl] = useState("");
  const [onPhone, setOnPhone] = useState(false);
  useEffect(() => {
    setGetAppUrl(`${window.location.origin}/get-app`);
    setOnPhone(phonePlatform() !== "other");
  }, []);

  return (
    <PublicLayout>
      <section className="relative overflow-hidden bg-[#242424] text-white border-b-[3px] border-primary">
        <div
          aria-hidden
          className="absolute inset-0 opacity-[0.16] mix-blend-screen bg-cover bg-center"
          style={{ backgroundImage: `url(${import.meta.env.BASE_URL}brand/topo.jpg)` }}
        />
        <div className="container mx-auto px-4 relative z-10 py-10 sm:py-16 grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-10 lg:gap-16 items-center">
          <div className="max-w-2xl">
            <div className="flex items-center gap-3 mb-5">
              <span className="w-[6px] self-stretch bg-primary -skew-x-[18deg]" aria-hidden />
              <span className="font-heading font-bold text-sm uppercase tracking-[2px] text-[#BDBDBD]">
                The RM Roost rider app &middot; Free
              </span>
            </div>
            <h1 className="font-heading font-extrabold uppercase text-[36px] sm:text-[56px] leading-[1] mb-5">
              Your race day,<br />
              <span className="inline-block bg-primary text-white px-3 mt-2 -skew-x-[8deg]"><span className="inline-block skew-x-[8deg]">in your pocket.</span></span>
            </h1>
            <p className="text-base sm:text-lg leading-[1.7] text-white/80 mb-8 max-w-xl">
              Register for races in a couple of taps, check in from the pits, follow live timing, and get your results the moment the moto ends.
            </p>
            <StoreButtons />
            <p className="mt-5 text-sm text-white/70">
              Rather use a browser?{" "}
              <Link href="/rider/login" className="text-white font-semibold underline underline-offset-4 decoration-white/50 hover:decoration-white">
                Use the website instead
              </Link>
            </p>
          </div>

          <div className="flex min-w-0 flex-col items-center">
            <DemoPhone />
          </div>
        </div>
      </section>

      {/* Desktop visitors: scan to get it on your phone */}
      {!onPhone && getAppUrl && (
        <section className="container mx-auto px-4 -mt-px">
          <div className="mt-10 flex flex-col sm:flex-row items-center gap-6 sm:gap-8 rounded-[14px] border-2 border-[#ECECEC] bg-white p-6 sm:p-8 max-w-3xl">
            <div className="bg-white p-3 rounded-xl border border-[#E0E0E0] shrink-0">
              <QRCodeSVG value={getAppUrl} size={148} level="M" title="QR code: get the RM Roost rider app" />
            </div>
            <div className="text-center sm:text-left">
              <h2 className="font-heading font-extrabold uppercase text-2xl mb-2">On a computer? Scan this with your phone.</h2>
              <p className="text-muted-foreground">
                Point your phone's camera at the code. It opens the App Store on an iPhone and Google Play on Android.
              </p>
            </div>
          </div>
        </section>
      )}

      <section className="container mx-auto px-4 py-12 sm:py-16">
        <h2 className="font-heading font-extrabold uppercase text-[28px] sm:text-[36px] leading-tight mb-8 max-w-2xl">
          Everything for race day, in one app
        </h2>
        <ul className="grid sm:grid-cols-2 lg:grid-cols-3 gap-x-10 gap-y-0 border-t-2 border-[#ECECEC]">
          {FEATURES.map(f => (
            <li key={f.title} className="flex gap-4 py-6 border-b-2 border-[#ECECEC]">
              <span className="w-11 h-11 shrink-0 rounded-full bg-primary/10 flex items-center justify-center">
                <f.icon size={20} className="text-primary" aria-hidden />
              </span>
              <span>
                <strong className="block font-heading font-bold uppercase tracking-[0.5px] text-[17px] text-[#242424]">{f.title}</strong>
                <span className="block text-[15px] leading-relaxed text-muted-foreground mt-1">{f.text}</span>
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section className="container mx-auto px-4 pb-16">
        <div className="bg-[#1A1A1A] text-white rounded-[12px] border-b-[3px] border-primary p-8 sm:p-10 flex flex-col lg:flex-row lg:items-center justify-between gap-6">
          <div>
            <h2 className="font-heading font-extrabold uppercase text-[26px] sm:text-3xl mb-2">Get the free app</h2>
            <p className="text-white/75 max-w-xl">For iPhone and Android. Sign in with the same rider account you use on the website.</p>
          </div>
          <div className="flex flex-col gap-3 lg:items-end">
            <StoreButtons />
            <Link href="/rider/login" className="inline-flex items-center gap-1 text-sm font-semibold text-white/80 hover:text-white">
              Use the website instead <ChevronRight size={14} aria-hidden />
            </Link>
          </div>
        </div>
      </section>
    </PublicLayout>
  );
}
