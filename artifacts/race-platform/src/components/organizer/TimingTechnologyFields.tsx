import { TIMING_TECHNOLOGY_OPTIONS, type TimingTechnology } from "@/components/organizer/timingTags";

/**
 * The event's timing technology: RM TrackR transponders, RFID stickers or both.
 * Check-in shows only the numbers it needs. Used by Create Event and Edit Event.
 */
export function TimingTechnologyPicker({ value, onChange }: { value: TimingTechnology; onChange: (v: TimingTechnology) => void }) {
  return (
    <div>
      <p className="text-sm font-medium">Timing technology</p>
      <p className="text-xs text-muted-foreground mt-0.5 mb-2">
        What riders are timed with. Check-in shows only the numbers this needs.
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2" role="radiogroup" aria-label="Timing technology">
        {TIMING_TECHNOLOGY_OPTIONS.map(opt => {
          const selected = value === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={selected}
              data-testid={`timing-technology-${opt.value}`}
              onClick={() => onChange(opt.value)}
              className={`flex flex-col items-start px-4 py-3 rounded-md border text-left transition-all ${
                selected
                  ? "border-primary bg-primary/5 text-foreground"
                  : "border-input bg-transparent text-muted-foreground hover:border-primary/50"
              }`}
            >
              <span className={`text-sm font-semibold ${selected ? "text-primary" : ""}`}>{opt.label}</span>
              <span className="text-xs mt-0.5">{opt.hint}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** What "Require transponder (or RFID tag #) for check-in" asks for, per technology. */
export function requireTimingNumberHint(tech: TimingTechnology): string {
  if (tech === "rfid") return "Riders can't be checked in until they have an RFID tag number. Staff can enter it on the check-in page.";
  if (tech === "both") return "Riders can't be checked in until they have an RM TrackR or RFID tag number. Staff can enter it on the check-in page.";
  return "Riders can't be checked in until they have an RM TrackR number. Riders are also asked for theirs (or to rent or buy one) when they register.";
}

/** "Require transponder (or RFID tag #) for check-in", for every race type. */
export function RequireTimingNumberCheckbox({ checked, onChange, tech }: { checked: boolean; onChange: (v: boolean) => void; tech: TimingTechnology }) {
  return (
    <label className="flex items-start gap-2.5 cursor-pointer rounded-md border px-3 py-2.5">
      <input
        type="checkbox"
        checked={checked}
        onChange={e => onChange(e.target.checked)}
        className="mt-0.5 h-4 w-4 rounded border accent-primary flex-shrink-0"
        data-testid="require-timing-number"
      />
      <span>
        <span className="text-sm font-medium">Require transponder (or RFID tag #) for check-in</span>
        <span className="block text-xs text-muted-foreground mt-0.5">{requireTimingNumberHint(tech)}</span>
      </span>
    </label>
  );
}
