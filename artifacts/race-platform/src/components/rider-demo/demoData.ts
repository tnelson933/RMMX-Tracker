/**
 * Made-up data for the rider app demo phone on /rider-app. Every rider, track,
 * club and result here is fictional. Nothing is fetched: the demo never calls
 * the API, so no real rider's name or result can show up in it.
 * Dates are relative to today so "next race" and "last race" stay believable.
 */
import { localDateString } from "@/components/rider/home/format";

export function daysFromToday(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return localDateString(d);
}

export const DEMO_RIDER = {
  firstName: "Jace",
  name: "Jace Harlan",
  initials: "JH",
  plate: "217",
  raceClass: "250 B",
  state: "Utah",
  since: 2024,
  followers: 38,
  bike: "2024 250 four-stroke",
};

export interface DemoEvent {
  id: string;
  name: string;
  date: string;
  place: string;
  club: string;
  classes: string[];
  status: "open" | "live" | null;
  registered?: boolean;
  miles?: number;
}

export const DEMO_EVENTS: DemoEvent[] = [
  { id: "cedar", name: "Cedar Flats Fall Classic", date: daysFromToday(12), place: "Cedar City, UT", club: "High Desert MX Club", classes: ["250 B", "Vet 30+"], status: "open", registered: true, miles: 48 },
  { id: "copper", name: "Copper Canyon Night Series", date: daysFromToday(0), place: "Tooele, UT", club: "Copper Canyon MX", classes: ["250 B"], status: "live", miles: 31 },
  { id: "pine", name: "Pine Hollow Mudder", date: daysFromToday(26), place: "Heber, UT", club: "Pine Hollow Motopark", classes: ["250 B"], status: "open", miles: 22 },
  { id: "sage", name: "Sagebrush Season Finale", date: daysFromToday(40), place: "Elko, NV", club: "Sagebrush MX", classes: ["250 B", "Open B"], status: null, miles: 212 },
];

export const eventById = (id: string) => DEMO_EVENTS.find(e => e.id === id) ?? DEMO_EVENTS[0];

/** Race schedule for an event page: practice, then motos. */
export const DEMO_SCHEDULE = [
  { time: "8:00 AM", label: "Practice: 250 B / Vet 30+" },
  { time: "9:30 AM", label: "Gate drop: Moto 1" },
  { time: "10:05 AM", label: "250 B Moto 1", mine: true },
  { time: "12:15 PM", label: "Lunch break" },
  { time: "1:40 PM", label: "250 B Moto 2", mine: true },
  { time: "3:30 PM", label: "Awards" },
];

export interface DemoResult {
  id: string;
  event: string;
  date: string;
  place: string;
  raceClass: string;
  position: number;
  points: number;
  riders: number;
  motos: { name: string; position: number; time: string; laps: number[] }[];
}

export const DEMO_RESULTS: DemoResult[] = [
  {
    id: "redmesa", event: "Red Mesa Raceway Shootout", date: daysFromToday(-13), place: "St. George, UT", raceClass: "250 B", position: 2, points: 44, riders: 14,
    motos: [
      { name: "250 B Moto 1", position: 3, time: "13:02.6", laps: [131.8, 129.4, 128.1, 128.9, 127.6, 126.8] },
      { name: "250 B Moto 2", position: 2, time: "12:51.0", laps: [130.2, 127.9, 127.1, 126.3, 126.9, 125.4] },
    ],
  },
  {
    id: "pinefall", event: "Pine Hollow Fall Opener", date: daysFromToday(-34), place: "Heber, UT", raceClass: "250 B", position: 4, points: 36, riders: 16,
    motos: [
      { name: "250 B Moto 1", position: 5, time: "13:20.4", laps: [134.1, 133.0, 132.6, 133.4, 132.9, 132.2] },
      { name: "250 B Moto 2", position: 4, time: "13:11.7", laps: [133.0, 131.8, 131.9, 131.2, 131.6, 130.9] },
    ],
  },
  {
    id: "copperjune", event: "Copper Canyon Summer Bash", date: daysFromToday(-62), place: "Tooele, UT", raceClass: "250 B", position: 5, points: 32, riders: 12,
    motos: [
      { name: "250 B Moto 1", position: 6, time: "13:31.9", laps: [136.0, 134.9, 135.2, 134.1, 134.6, 133.8] },
      { name: "250 B Moto 2", position: 5, time: "13:25.1", laps: [135.1, 134.3, 133.9, 134.0, 133.4, 133.2] },
    ],
  },
  {
    id: "sagespring", event: "Sagebrush Spring Thaw", date: daysFromToday(-90), place: "Elko, NV", raceClass: "250 B", position: 7, points: 28, riders: 15,
    motos: [
      { name: "250 B Moto 1", position: 8, time: "13:44.2", laps: [138.0, 137.1, 136.8, 137.4, 136.2, 135.9] },
      { name: "250 B Moto 2", position: 7, time: "13:39.0", laps: [137.2, 136.5, 136.0, 135.8, 136.1, 135.4] },
    ],
  },
];

export const resultById = (id: string) => DEMO_RESULTS.find(r => r.id === id) ?? DEMO_RESULTS[0];

/** % off the winner's pace per race, oldest first (matches DEMO_RESULTS reversed). */
export const DEMO_PACE = [4.6, 3.9, 3.1, 1.8];

export interface DemoRacer {
  id: string;
  name: string;
  initials: string;
  plate: string;
  raceClass: string;
  state: string;
  followers: number;
  motos: number;
  wins: number;
  podiums: number;
  bestLap: string;
  latest: { event: string; position: number; date: string };
}

export const DEMO_RACERS: DemoRacer[] = [
  { id: "kade", name: "Mason Kade", initials: "MK", plate: "44", raceClass: "250 B", state: "Utah", followers: 112, motos: 18, wins: 5, podiums: 11, bestLap: "2:03.9", latest: { event: "Red Mesa Raceway Shootout", position: 1, date: daysFromToday(-13) } },
  { id: "vance", name: "Rory Vance", initials: "RV", plate: "121", raceClass: "Vet 30+", state: "Idaho", followers: 57, motos: 22, wins: 2, podiums: 9, bestLap: "2:08.4", latest: { event: "Red Mesa Raceway Shootout", position: 3, date: daysFromToday(-13) } },
  { id: "ortiz", name: "Lena Ortiz", initials: "LO", plate: "31", raceClass: "Women", state: "Nevada", followers: 89, motos: 14, wins: 6, podiums: 12, bestLap: "2:11.7", latest: { event: "Pine Hollow Fall Opener", position: 1, date: daysFromToday(-34) } },
];

export const racerById = (id: string) => DEMO_RACERS.find(r => r.id === id) ?? DEMO_RACERS[0];

/** Live timing snapshots for Copper Canyon, 250 B Moto 2. The demo cycles through them. */
export interface LiveRow { plate: string; name: string; racerId?: string; gap: string; best?: string; you?: boolean }

const L = (plate: string, name: string, gap: string, extra: Partial<LiveRow> = {}): LiveRow => ({ plate, name, gap, ...extra });

export const LIVE_FRAMES: { lap: number; rows: LiveRow[] }[] = [
  { lap: 3, rows: [L("44", "Mason Kade", "Leader", { racerId: "kade", best: "2:04.1" }), L("12", "Cody Strand", "+1.8"), L("217", "Jace Harlan", "+2.6", { you: true }), L("77", "Eli Navarro", "+4.0"), L("5", "Wade Pruitt", "+6.3"), L("88", "Nate Gorski", "+9.1"), L("23", "Ty Lindqvist", "+12.4")] },
  { lap: 4, rows: [L("44", "Mason Kade", "Leader", { racerId: "kade", best: "2:04.1" }), L("217", "Jace Harlan", "+1.2", { you: true, best: "2:05.0" }), L("12", "Cody Strand", "+1.9"), L("77", "Eli Navarro", "+4.4"), L("5", "Wade Pruitt", "+7.0"), L("88", "Nate Gorski", "+9.8"), L("23", "Ty Lindqvist", "+13.5")] },
  { lap: 5, rows: [L("44", "Mason Kade", "Leader", { racerId: "kade", best: "2:03.9" }), L("217", "Jace Harlan", "+0.7", { you: true, best: "2:04.6" }), L("12", "Cody Strand", "+2.5"), L("77", "Eli Navarro", "+5.1"), L("88", "Nate Gorski", "+8.9"), L("5", "Wade Pruitt", "+9.2"), L("23", "Ty Lindqvist", "+14.8")] },
  { lap: 6, rows: [L("217", "Jace Harlan", "Leader", { you: true, best: "2:03.7" }), L("44", "Mason Kade", "+0.4", { racerId: "kade", best: "2:03.9" }), L("12", "Cody Strand", "+3.1"), L("77", "Eli Navarro", "+5.6"), L("88", "Nate Gorski", "+9.4"), L("5", "Wade Pruitt", "+10.0"), L("23", "Ty Lindqvist", "+16.2")] },
];

/** Practice sessions on the Train tab. */
export const DEMO_PRACTICE = [
  { date: daysFromToday(-3), track: "Cedar Flats MX Park", laps: 14, best: "2:06.2", bestSec: 126.2 },
  { date: daysFromToday(-9), track: "Red Mesa Raceway", laps: 11, best: "2:07.8", bestSec: 127.8 },
  { date: daysFromToday(-17), track: "Cedar Flats MX Park", laps: 16, best: "2:08.5", bestSec: 128.5 },
  { date: daysFromToday(-24), track: "Pine Hollow Motopark", laps: 9, best: "2:10.1", bestSec: 130.1 },
];

export const fmtLap = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
