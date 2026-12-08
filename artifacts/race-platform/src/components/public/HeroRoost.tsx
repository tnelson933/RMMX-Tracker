import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pause, Play } from "lucide-react";

/**
 * Home page hero: a slow-motion loop of a rear tyre throwing roost, behind the
 * headline. On a desktop the picture shifts slightly against the copy as the
 * cursor moves.
 *
 * Loading and motion rules:
 *  - The poster image paints first; the video is attached after the page has
 *    loaded, so it never competes with first paint.
 *  - Data Saver / 2G connections get the poster only.
 *  - Reduced motion gets the poster only: no video, no parallax.
 *  - Everything stops when the hero is off screen or the tab is hidden.
 */

const HERO = `${import.meta.env.BASE_URL}hero/`;

function connectionIsSlow(): boolean {
  const c = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  return !!c && (c.saveData === true || c.effectiveType === "slow-2g" || c.effectiveType === "2g");
}

function pickSource(small: boolean): string {
  const probe = document.createElement("video");
  const av1 = probe.canPlayType('video/webm; codecs="av01.0.08M.08"') === "probably";
  const size = small ? "540" : "1080";
  return `${HERO}roost-${size}.${av1 ? "webm" : "mp4"}`;
}

export function HeroRoost({ children }: { children: ReactNode }) {
  const sectionRef = useRef<HTMLElement>(null);
  const mediaRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const userPausedRef = useRef(false);
  const [videoShown, setVideoShown] = useState(false);
  const [hasVideo, setHasVideo] = useState(false);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    const section = sectionRef.current;
    const media = mediaRef.current;
    const video = videoRef.current;
    if (!section || !media || !video) return;

    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (reduceMotion.matches) return; // static poster only

    const small = window.matchMedia("(max-width: 767px)").matches;
    const canHover = window.matchMedia("(hover: hover) and (pointer: fine)").matches;

    // Play only while on screen and in the foreground.
    let onScreen = true;
    let visible = true;
    const syncPlayback = () => {
      visible = onScreen && !document.hidden;
      if (!visible || userPausedRef.current) {
        video.pause();
      } else if (video.src) {
        video.play().catch(() => { /* autoplay refused: the poster stays */ });
      }
    };
    const io = new IntersectionObserver(([entry]) => {
      onScreen = entry.isIntersecting;
      syncPlayback();
    }, { threshold: 0.05 });
    io.observe(section);
    document.addEventListener("visibilitychange", syncPlayback);

    const onPlaying = () => setVideoShown(true);
    video.addEventListener("playing", onPlaying);

    // Attach the video once the page itself has finished loading.
    let idle = 0;
    const attach = () => {
      if (connectionIsSlow()) return;
      video.src = pickSource(small);
      setHasVideo(true);
      syncPlayback();
    };
    const whenLoaded = () => { idle = window.setTimeout(attach, 150); };
    if (document.readyState === "complete") whenLoaded();
    else window.addEventListener("load", whenLoaded, { once: true });

    // Cursor parallax. Pointer position is -1..1 from the hero
    // centre, eased toward the target; the loop runs only while it is settling.
    let raf = 0;
    let last = 0;
    let px = 0, py = 0, tx = 0, ty = 0;
    const frame = (now: number) => {
      raf = 0;
      const dt = Math.min((now - last) / 1000 || 0.016, 0.05);
      last = now;
      px += (tx - px) * Math.min(1, dt * 5);
      py += (ty - py) * Math.min(1, dt * 5);
      media.style.transform = `translate3d(${(-px * 14).toFixed(2)}px, ${(-py * 9).toFixed(2)}px, 0) scale(1.06)`;
      if (Math.abs(tx - px) > 0.002 || Math.abs(ty - py) > 0.002) schedule();
    };
    const schedule = () => {
      if (raf || !visible) return;
      if (!last || performance.now() - last > 200) last = performance.now();
      raf = requestAnimationFrame(frame);
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const r = section.getBoundingClientRect();
      tx = ((e.clientX - r.left) / r.width) * 2 - 1;
      ty = ((e.clientY - r.top) / r.height) * 2 - 1;
      schedule();
    };
    const onLeave = () => { tx = 0; ty = 0; schedule(); };
    if (canHover) {
      section.addEventListener("pointermove", onMove);
      section.addEventListener("pointerleave", onLeave);
    }

    // Someone turning reduced motion on mid-visit gets a still hero.
    const onMotionPref = () => {
      if (!reduceMotion.matches) return;
      userPausedRef.current = true;
      video.pause();
      setPaused(true);
    };
    reduceMotion.addEventListener("change", onMotionPref);

    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(idle);
      window.removeEventListener("load", whenLoaded);
      io.disconnect();
      document.removeEventListener("visibilitychange", syncPlayback);
      reduceMotion.removeEventListener("change", onMotionPref);
      video.removeEventListener("playing", onPlaying);
      section.removeEventListener("pointermove", onMove);
      section.removeEventListener("pointerleave", onLeave);
      video.pause();
    };
  }, []);

  const togglePause = () => {
    const video = videoRef.current;
    if (!video) return;
    const next = !paused;
    userPausedRef.current = next;
    setPaused(next);
    if (next) video.pause();
    else video.play().catch(() => {});
  };

  return (
    // overflow: clip can't be scrolled, so focusing a child never shifts the layers.
    <section
      ref={sectionRef}
      className="relative overflow-hidden supports-[overflow:clip]:overflow-clip bg-[#242424] text-white border-b-[3px] border-primary"
    >
      {/* The picture is mirrored so the tyre and its roost sit right of the copy, and framed low, where the tyre is. */}
      <div ref={mediaRef} aria-hidden className="absolute inset-y-0 right-0 left-0 md:left-[20%] scale-[1.06] will-change-transform">
        <img
          src={`${HERO}roost-poster.jpg`}
          srcSet={`${HERO}roost-poster-sm.jpg 800w, ${HERO}roost-poster.jpg 1600w`}
          sizes="100vw"
          alt=""
          fetchPriority="high"
          decoding="async"
          className="absolute inset-0 w-full h-full object-cover object-[30%_85%] -scale-x-100"
        />
        <video
          ref={videoRef}
          muted
          loop
          playsInline
          preload="none"
          disablePictureInPicture
          tabIndex={-1}
          className={`absolute inset-0 w-full h-full object-cover object-[30%_85%] -scale-x-100 transition-opacity duration-700 ${videoShown ? "opacity-100" : "opacity-0"}`}
        />
      </div>
      {/* Contrast: charcoal behind the copy, clearing toward the action. */}
      <div
        aria-hidden
        className="absolute inset-0 bg-[#242424]/70 md:bg-transparent md:bg-[linear-gradient(90deg,#242424_0%,#242424_24%,rgba(36,36,36,0.75)_38%,rgba(36,36,36,0.12)_66%,rgba(36,36,36,0.25)_100%)]"
      />
      <div aria-hidden className="absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-[#242424]/60 to-transparent" />
      <div className="relative z-10">{children}</div>
      {hasVideo && (
        <button
          type="button"
          onClick={togglePause}
          aria-label={paused ? "Play background video" : "Pause background video"}
          className="absolute z-10 right-2 top-2 w-9 h-9 sm:top-auto sm:right-5 sm:bottom-5 sm:w-11 sm:h-11 flex items-center justify-center rounded-full bg-black/45 text-white/90 border border-white/30 hover:bg-black/65 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white transition-colors"
        >
          {paused ? <Play size={16} aria-hidden /> : <Pause size={16} aria-hidden />}
        </button>
      )}
    </section>
  );
}
