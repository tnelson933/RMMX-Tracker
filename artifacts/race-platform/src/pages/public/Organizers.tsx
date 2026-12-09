import { useState } from "react";
import { Link } from "wouter";
import {
  CalendarCheck, CheckCircle2, ChevronRight, CreditCard, Loader2, QrCode, Send, Timer, Trophy, Users,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { US_STATES } from "@/components/ui/StateSelect";
import { HardwareFlow } from "@/components/public/HardwareArt";

/**
 * /organizers: "Run your races on RM Roost". A short pitch and an inquiry form
 * (POST /api/organizer-inquiries, public, rate limited). Super admins follow up
 * from /admin/organizer-inquiries. Keep the choice lists in step with
 * api-server lib/organizerInquiry.ts.
 */

const RIDERS_PER_EVENT = ["Under 50", "50–100", "100–250", "250–500", "500+"];
const EVENTS_PER_YEAR = ["1–3", "4–8", "9–15", "16+"];

const PITCH = [
  { icon: CalendarCheck, title: "Events and online registration", text: "Classes, fees, waivers and entry lists, with riders signing up from the website or the app." },
  { icon: CreditCard, title: "Payments to your own account", text: "Riders pay online and the money goes straight to your club's own Stripe account." },
  { icon: QrCode, title: "Race-day check-in", text: "Fast check-in at the gate, transponder assignment and rentals." },
  { icon: Timer, title: "Live timing", text: "RM TrackR active transponders and readers, with live laps and positions for everyone at the track." },
  { icon: Trophy, title: "Results and series points", text: "Publish official results and keep series standings current automatically." },
  { icon: Users, title: "Your riders, in the app", text: "Riders get alerts when their race is up and keep their race history." },
];

type FormState = {
  name: string; email: string; phone: string; clubName: string; state: string;
  ridersPerEvent: string; eventsPerYear: string; message: string; website: string;
};
const EMPTY: FormState = { name: "", email: "", phone: "", clubName: "", state: "", ridersPerEvent: "", eventsPerYear: "", message: "", website: "" };

/** Same checks as the server, so people see problems before sending. */
function validate(f: FormState): Partial<Record<keyof FormState, string>> {
  const e: Partial<Record<keyof FormState, string>> = {};
  if (f.name.trim().length < 2) e.name = "Enter your name.";
  if (!/^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i.test(f.email.trim())) e.email = "Enter a valid email address so we can reply.";
  if (f.phone.trim() && !/^[0-9+().\-\s]{7,30}$/.test(f.phone.trim())) e.phone = "Enter a valid phone number, or leave it blank.";
  if (f.clubName.trim().length < 2) e.clubName = "Enter your club or track name.";
  if (!f.state) e.state = "Choose your state.";
  if (f.message.trim().length < 10) e.message = "Tell us a little about your races (at least 10 characters).";
  return e;
}

const selectClass = "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2";

export default function Organizers() {
  const [form, setForm] = useState<FormState>(EMPTY);
  const [errors, setErrors] = useState<Partial<Record<keyof FormState, string>>>({});
  const [sending, setSending] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  const set = (k: keyof FormState) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    setForm(f => ({ ...f, [k]: e.target.value }));
    if (errors[k]) setErrors(er => ({ ...er, [k]: undefined }));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setServerError(null);
    const found = validate(form);
    setErrors(found);
    if (Object.keys(found).length) {
      document.getElementById(`inq-${Object.keys(found)[0]}`)?.focus();
      return;
    }
    setSending(true);
    try {
      const res = await fetch(`${import.meta.env.BASE_URL}api/organizer-inquiries`, {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "We couldn't send your message. Check your connection and try again.");
      setSent(true);
      window.scrollTo({ top: document.getElementById("inquiry")?.offsetTop ?? 0, behavior: "smooth" });
    } catch (err) {
      setServerError(err instanceof TypeError ? "We couldn't send your message. Check your connection and try again." : (err as Error).message);
    } finally {
      setSending(false);
    }
  };

  const field = (k: keyof FormState, label: string, input: React.ReactNode, hint?: string) => (
    <div className="space-y-1.5">
      <Label htmlFor={`inq-${k}`} className="font-semibold text-[#242424]">{label}</Label>
      {input}
      {errors[k] ? <p id={`inq-${k}-err`} className="text-sm text-destructive">{errors[k]}</p> : hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
  const aria = (k: keyof FormState) => ({ id: `inq-${k}`, "aria-invalid": !!errors[k] || undefined, "aria-describedby": errors[k] ? `inq-${k}-err` : undefined });

  return (
    <div className="pb-16">
      <section className="bg-[#242424] text-white border-b-[3px] border-primary">
        <div className="container mx-auto px-4 py-10 md:py-14">
          <span className="font-heading font-bold text-xs sm:text-sm uppercase tracking-[2px] text-[#BDBDBD]">For clubs and tracks</span>
          <h1 className="font-heading font-extrabold uppercase text-[32px] sm:text-[44px] leading-tight mt-2 max-w-3xl">Run your races on RM Roost</h1>
          <p className="text-[17px] text-white/85 mt-3 max-w-2xl">
            Registration, check-in, live timing, results and series points in one place, built for motocross. Tell us about your races and we'll get in touch.
          </p>
          <div className="mt-6 flex flex-col sm:flex-row gap-3">
            <a href="#inquiry"><Button className="min-h-[44px] px-8 bg-white text-[#242424] border-white hover:bg-[#F2F2F2] w-full sm:w-auto">Get in touch</Button></a>
            <Link href="/hardware">
              <Button variant="outline" className="min-h-[44px] px-6 border-2 border-white/80 text-white bg-transparent hover:bg-white/10 w-full sm:w-auto">
                How the timing hardware works <ChevronRight size={16} className="ml-1" aria-hidden />
              </Button>
            </Link>
          </div>
        </div>
      </section>

      <section className="container mx-auto px-4 mt-10" aria-labelledby="org-what">
        <h2 id="org-what" className="font-heading font-bold uppercase text-[22px] sm:text-[26px] text-[#242424] mb-5">What you get</h2>
        <ul className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {PITCH.map(({ icon: Icon, title, text }) => (
            <li key={title} className="rounded-[12px] bg-[#F2F2F2] p-5">
              <Icon className="text-primary" size={24} aria-hidden />
              <div className="font-heading font-bold uppercase text-[16px] text-[#242424] mt-2">{title}</div>
              <p className="text-sm text-muted-foreground mt-1">{text}</p>
            </li>
          ))}
        </ul>
      </section>

      <section className="container mx-auto px-4 mt-12" aria-labelledby="org-hw">
        <div className="flex flex-wrap items-end justify-between gap-3 mb-5">
          <h2 id="org-hw" className="font-heading font-bold uppercase text-[22px] sm:text-[26px] text-[#242424]">Timing hardware, simply</h2>
          <Link href="/hardware" className="text-primary text-sm font-heading font-bold uppercase tracking-[1px] flex items-center gap-1 hover:underline">
            See how it works <ChevronRight size={14} aria-hidden />
          </Link>
        </div>
        <HardwareFlow compact />
      </section>

      <section id="inquiry" className="container mx-auto px-4 mt-12 scroll-mt-6" aria-labelledby="org-form">
        <div className="max-w-2xl mx-auto rounded-[12px] border-2 border-[#ECECEC] bg-white p-5 sm:p-8">
          {sent ? (
            <div className="text-center py-6" role="status">
              <CheckCircle2 className="success-pop mx-auto text-[#2E7D32]" size={48} aria-hidden />
              <h2 id="org-form" className="rise-in font-heading font-extrabold uppercase text-[26px] text-[#242424] mt-3" style={{ animationDelay: "140ms" }}>Thanks, we got it</h2>
              <p className="rise-in text-[#333] mt-2" style={{ animationDelay: "200ms" }}>
                Someone from RM Roost will reach out soon at <strong>{form.email.trim()}</strong> to talk about the software and timing hardware for {form.clubName.trim()}.
              </p>
              <div className="rise-in mt-6 flex flex-col sm:flex-row justify-center gap-3" style={{ animationDelay: "260ms" }}>
                <Link href="/hardware"><Button variant="outline" className="w-full sm:w-auto">How the hardware works</Button></Link>
                <Link href="/"><Button className="w-full sm:w-auto">Back to home</Button></Link>
              </div>
            </div>
          ) : (
            <form onSubmit={submit} noValidate>
              <h2 id="org-form" className="font-heading font-extrabold uppercase text-[24px] sm:text-[28px] text-[#242424]">Tell us about your races</h2>
              <p className="text-sm text-muted-foreground mt-1">We'll reply by email. Fields marked optional can be left blank.</p>

              <div className="grid sm:grid-cols-2 gap-4 mt-6">
                {field("name", "Your name", <Input {...aria("name")} autoComplete="name" value={form.name} onChange={set("name")} maxLength={100} />)}
                {field("email", "Email", <Input {...aria("email")} type="email" autoComplete="email" value={form.email} onChange={set("email")} maxLength={200} />)}
                {field("phone", "Phone (optional)", <Input {...aria("phone")} type="tel" autoComplete="tel" value={form.phone} onChange={set("phone")} maxLength={30} />)}
                {field("clubName", "Club or track name", <Input {...aria("clubName")} autoComplete="organization" value={form.clubName} onChange={set("clubName")} maxLength={150} />)}
                {field("state", "State", (
                  <select {...aria("state")} className={selectClass} value={form.state} onChange={set("state")}>
                    <option value="">Choose a state</option>
                    {US_STATES.map(s => <option key={s.code} value={s.code}>{s.name}</option>)}
                    <option value="Outside the US">Outside the US</option>
                  </select>
                ))}
                {field("ridersPerEvent", "Riders per event (optional)", (
                  <select {...aria("ridersPerEvent")} className={selectClass} value={form.ridersPerEvent} onChange={set("ridersPerEvent")}>
                    <option value="">Not sure</option>
                    {RIDERS_PER_EVENT.map(o => <option key={o} value={o}>{o}</option>)}
                  </select>
                ))}
                {field("eventsPerYear", "Events per year (optional)", (
                  <select {...aria("eventsPerYear")} className={selectClass} value={form.eventsPerYear} onChange={set("eventsPerYear")}>
                    <option value="">Not sure</option>
                    {EVENTS_PER_YEAR.map(o => <option key={o} value={o}>{o}</option>)}
                  </select>
                ))}
              </div>
              <div className="mt-4">
                {field("message", "Message", (
                  <Textarea {...aria("message")} rows={5} value={form.message} onChange={set("message")} maxLength={4000}
                    placeholder="What kind of racing you run, how you time it today, and whether you need timing hardware." />
                ))}
              </div>

              {/* Honeypot: hidden from people and screen readers; bots fill it in. */}
              <div aria-hidden="true" style={{ position: "absolute", left: "-10000px", width: 1, height: 1, overflow: "hidden" }}>
                <label htmlFor="inq-website">Website</label>
                <input id="inq-website" name="website" type="text" tabIndex={-1} autoComplete="off" value={form.website} onChange={set("website")} />
              </div>

              {serverError && <p className="mt-4 text-sm text-destructive" role="alert">{serverError}</p>}

              <Button type="submit" disabled={sending} className="mt-6 min-h-[44px] px-8 w-full sm:w-auto">
                {sending ? <Loader2 className="animate-spin mr-2" size={16} aria-hidden /> : <Send size={16} className="mr-2" aria-hidden />}
                {sending ? "Sending…" : "Send"}
              </Button>
              <p className="text-xs text-muted-foreground mt-3">
                We use your details only to reply to you. See our <Link href="/privacy" className="underline">privacy policy</Link>.
              </p>
            </form>
          )}
        </div>
      </section>
    </div>
  );
}
