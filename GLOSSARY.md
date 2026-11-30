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
over, and saves what comes back. Points live there now (`points.ts`, with the
overall order and the points-formula evaluator); timing, lineups and event status
follow.

**Enduro award**: an enduro rider's points for the whole event, from their class's
event overall place. Stored once, on their latest finished test result; their
other test results hold 0. Any finished enduro test counts, whatever the event's
race style.
