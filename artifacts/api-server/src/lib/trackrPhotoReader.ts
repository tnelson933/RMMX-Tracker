/**
 * Read RM TrackR transponder numbers from a photo of the units (the ID is
 * printed on top of each one) or from a document listing them (a PDF packing
 * list or invoice), with Claude. Owner request 2026-11-30: two orders arrived
 * without a packing list.
 *
 * Nothing is added to the registry here: the numbers go back to the registry
 * page, where a person checks them (unsure reads are flagged) before adding.
 */
import { anthropic } from "@workspace/integrations-anthropic-ai";
import { normalizeTrackrNumber } from "@workspace/race-day-engine/trackr-registry";
import { logger } from "./logger";

export const PHOTO_READER_TYPES: Record<string, "image" | "document"> = {
  "image/jpeg": "image",
  "image/png": "image",
  "image/webp": "image",
  "image/gif": "image",
  "application/pdf": "document",
};

const MODEL = "claude-opus-5-5";

const PROMPT = `This file shows RM TrackR active timing transponders, or a document listing them (a packing list, invoice or shipping list).

Each transponder has its ID printed on top: 1 to 9 characters, only digits 0-9 and letters A-F (hexadecimal), for example 1A2B3C. List every transponder ID you can read.

- Give each ID exactly as printed, one entry per transponder. If the same ID appears twice, list it once.
- Mark an ID "unsure" when any character is blurry, cut off, covered, at a steep angle, or could be another character (8/B, 0/D, 1/7, 5/6). Otherwise "clear".
- Never guess characters you cannot see. Leave out IDs you can't read at all, and say in notes how many units you couldn't read.
- Ignore everything that isn't a transponder ID: barcodes' human-readable model or batch numbers, prices, quantities, dates, phone numbers, order numbers.
- In notes, say briefly how many transponders you see in total and anything the person should check.`;

const SCHEMA = {
  type: "object",
  properties: {
    transponders: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          confidence: { type: "string", enum: ["clear", "unsure"] },
        },
        required: ["id", "confidence"],
        additionalProperties: false,
      },
    },
    notes: { type: "string" },
  },
  required: ["transponders", "notes"],
  additionalProperties: false,
} as const;

export interface PhotoRead {
  /** Normalized RM TrackR numbers in reading order, each once. */
  found: Array<{ number: string; confidence: "clear" | "unsure" }>;
  /** What the model returned that isn't an RM TrackR number. */
  invalid: string[];
  notes: string;
}

/** Turn the model's answer into checked numbers (pure, unit tested). */
export function cleanPhotoRead(raw: unknown): PhotoRead {
  const obj = (raw && typeof raw === "object" ? raw : {}) as { transponders?: unknown; notes?: unknown };
  const list = Array.isArray(obj.transponders) ? obj.transponders : [];
  const found = new Map<string, "clear" | "unsure">();
  const invalid: string[] = [];
  for (const item of list) {
    const id = typeof (item as any)?.id === "string" ? (item as any).id : "";
    const confidence = (item as any)?.confidence === "clear" ? "clear" : "unsure";
    // Tolerate spaces/dashes the model copied from the label.
    const number = normalizeTrackrNumber(id.replace(/[\s-]/g, ""));
    if (!number) { if (id.trim()) invalid.push(id.trim().slice(0, 40)); continue; }
    // Read twice: unsure wins, so a person checks it.
    found.set(number, found.get(number) === "unsure" ? "unsure" : confidence);
  }
  return {
    found: [...found].map(([number, confidence]) => ({ number, confidence })),
    invalid: invalid.slice(0, 50),
    notes: typeof obj.notes === "string" ? obj.notes.slice(0, 1000) : "",
  };
}

export class PhotoReadError extends Error {}

/** Ask Claude to read one photo or PDF. Throws PhotoReadError with a message for the person. */
export async function readTransponderPhoto(data: Buffer, mediaType: string): Promise<PhotoRead> {
  const kind = PHOTO_READER_TYPES[mediaType];
  if (!kind) throw new PhotoReadError("Use a photo (JPEG, PNG, WebP, GIF) or a PDF.");
  const b64 = data.toString("base64");
  const file = kind === "image"
    ? { type: "image" as const, source: { type: "base64" as const, media_type: mediaType as "image/jpeg" | "image/png" | "image/webp" | "image/gif", data: b64 } }
    : { type: "document" as const, source: { type: "base64" as const, media_type: "application/pdf" as const, data: b64 } };
  let response;
  try {
    response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 16000,
      output_config: { effort: "high", format: { type: "json_schema", schema: SCHEMA as unknown as Record<string, unknown> } },
      messages: [{ role: "user", content: [file, { type: "text", text: PROMPT }] }],
    });
  } catch (err: any) {
    logger.warn({ err: err?.message ?? String(err), status: err?.status }, "trackr photo reader: AI request failed");
    if (err?.status === 413 || err?.status === 400) throw new PhotoReadError("That file is too large or couldn't be opened. Try a smaller photo, or split the PDF.");
    throw new PhotoReadError("The number reader isn't available right now. Try again in a minute, or type the numbers.");
  }
  if (response.stop_reason === "refusal") throw new PhotoReadError("The number reader couldn't read that file. Try another photo, or type the numbers.");
  if (response.stop_reason === "max_tokens") throw new PhotoReadError("There are too many transponders in one file. Split it into smaller photos or pages.");
  const text = response.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    throw new PhotoReadError("The number reader gave an answer that couldn't be read. Try again.");
  }
  return cleanPhotoRead(parsed);
}
