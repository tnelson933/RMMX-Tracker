# Glossary

Domain terms used in RM Roost's code and conversations. Keep entries short; add a
term when a module is named after it or a fuzzy term gets pinned down.

**Registration quote**: what one registration costs, line by line, in whole cents:
entry fees after any discount code, add-ons, and RM Roost's service fee. Worked out
only by the price calculator (`lib/pricing`, `quoteRegistration`), which the server's
checkout, the website's Register page and the rider app all call. Rules: early bird
applies through its last day by the track's local date, and a $0 early-bird price
means none; a code discounts entry fees only; add-ons are always charged, even on a
free-entry race; the service fee is per entry still charged after the discount, and
only when paying online.

**Price lock**: a registration that is paid later is priced as of the day the rider
registered (the track's local date), so they pay what the Register page showed even
after early bird ends.

**Class entry**: one registration row, for one rider in one class. A rider in three
classes has three entries. Not the same as a rider or an email address.

**Race-day engine**: the race-day rules written once (`lib/race-day-engine`) and
called by both the cloud API and the desktop's offline server. The engine does
only the working-out; each server reads the race from its own database, hands it
over, and saves what comes back. Points (`points.ts`, with the overall order and
the points-formula evaluator) and live timing (`crossings.ts`, `crossingTime.ts`,
`lapScoring.ts`, `leaderboard.ts`, `sectors.ts`) live there; lineups and event
status follow. Each server keeps its own per-race serialization (the website's
moto lock, the desktop's SQLite transaction) so reads stay in order.

**Enduro award**: an enduro rider's points for the whole event, from their class's
event overall place. Stored once, on their latest finished test result; their
other test results hold 0. Any finished enduro test counts, whatever the event's
race style.

**Burst duplicate**: a second read of the same rider (or unknown tag) less than 10
seconds from one already stored, either way; it is the same pass and is ignored.
Not the class's minimum lap time, which only flags fast laps on results.

**RM TrackR registry**: the master list of RM TrackR transponders (by number) and
RM TrackR readers (by machine ID) that RM sold. RM Roost only times units on it, so
units bought straight from the factory don't work. Kept by the super admin only
(Admin → RM TrackR Registry: paste or upload a packing list, set In stock / Sold /
Retired, assign units to a club's rental pool, register readers). Rules in
`lib/race-day-engine/src/trackrRegistry.ts`; the cloud checks it in
`api-server/src/lib/trackrRegistry.ts`, the desktop in
`local-server/src/lib/trackr-registry.ts` (downloaded in sync-pull). An unregistered
read is refused before rider lookup and shown to the organizer as an alert.
Passive RFID stickers and readers are not part of it. Super admins can give other users
registry access (permission `trackr_registry`). A reader that sends reads but isn't
registered goes on the **readers waiting for review** list (`trackr_reader_sightings`)
and the registry managers are emailed. Online RM TrackR reads also need a paired
sender's key (RM Connect sends it); the desktop checks a new reader once while
online and then remembers it. With no packing list, photos of the units
or a PDF can be uploaded: Claude reads the printed IDs (`api-server/src/lib/trackrPhotoReader.ts`)
and a person ticks them into the list before anything is added.
