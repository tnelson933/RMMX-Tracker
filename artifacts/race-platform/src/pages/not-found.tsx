import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { PublicLayout } from "@/components/layout/PublicLayout";

/** Any address the router doesn't know: an old or mistyped link. Branded, with
 *  the two places most visitors were heading. */
export default function NotFound() {
  return (
    <PublicLayout>
      <section className="relative overflow-hidden bg-[#242424] text-white border-b-[3px] border-primary">
        <div
          aria-hidden
          className="absolute inset-0 opacity-[0.18] mix-blend-screen bg-cover bg-center"
          style={{ backgroundImage: `url(${import.meta.env.BASE_URL}brand/topo.jpg)` }}
        />
        <div className="container mx-auto px-4 relative py-20 sm:py-28 max-w-2xl">
          <p className="rise-in font-heading font-extrabold text-[72px] sm:text-[96px] leading-none text-white/15 tabular-nums" aria-hidden>404</p>
          <h1 className="rise-in font-heading font-extrabold uppercase text-[34px] sm:text-[44px] leading-[1.05] mt-2" style={{ animationDelay: "80ms" }}>
            This page went off the track
          </h1>
          <p className="rise-in text-white/80 text-lg mt-4 max-w-[52ch]" style={{ animationDelay: "140ms" }}>
            The link may be old or mistyped. Race results and series standings are a tap away.
          </p>
          <div className="rise-in mt-8 flex flex-col sm:flex-row gap-3" style={{ animationDelay: "200ms" }}>
            <Link href="/results"><Button size="lg" className="w-full sm:w-auto">Browse results</Button></Link>
            <Link href="/"><Button size="lg" variant="outline" className="w-full sm:w-auto border-white/40 text-white">Back to home</Button></Link>
          </div>
        </div>
      </section>
    </PublicLayout>
  );
}
