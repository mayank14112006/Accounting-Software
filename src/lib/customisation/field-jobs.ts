/**
 * What a bill-line field can do, in the words shown to the owner. Plain data, safe to use on
 * screens; the rules behind each job are in `src/lib/accounting/tracked.ts`.
 */
export type FieldJobKey = "info" | "qty" | "piece" | "lot" | "kind" | "place" | "measure" | "once" | "issued";

export const FIELD_JOBS: ReadonlyArray<{ job: FieldJobKey; label: string; meaning: string; example: string }> = [
  { job: "info", label: "Just information", meaning: "Printed and searchable. Nothing else.", example: "Vehicle number, remarks" },
  { job: "qty", label: "Works out the quantity", meaning: "A number used in the quantity formula.", example: "Pieces, length" },
  { job: "piece", label: "One number = one piece", meaning: "Each value is a single unit. It comes in once and goes out once.", example: "IMEI, serial no., chassis no., tag no." },
  { job: "lot", label: "Lot", meaning: "Each value is a lot with its own quantity, and an expiry date if you want one.", example: "Batch, roll, bale, heat no." },
  { job: "kind", label: "Kind", meaning: "Stock is kept separately for each value. The values come from a list.", example: "Size, colour, grade, purity" },
  { job: "place", label: "Place", meaning: "Where the stock is. Stock is kept for each place and can be moved between places.", example: "Godown, rack, branch, van" },
  { job: "measure", label: "Second measure", meaning: "A second quantity carried with the stock and reduced with it.", example: "Weight with pieces, metres with rolls" },
  { job: "once", label: "Use once", meaning: "Not stock. A document number that may be billed only once.", example: "GR no., LR no., challan no." },
  { job: "issued", label: "Issue, then use", meaning: "Not stock. Numbers are entered in a register first; a bill may use only a number that is in the register and free.", example: "GR book, delivery order, job card" },
];

export const jobLabel = (job: string | null | undefined): string => FIELD_JOBS.find((j) => j.job === job)?.label ?? "Just information";
/** The type of box a job needs: a list for kinds and places, a number for a measure or a quantity, text otherwise. */
export const fieldTypeForJob = (job: FieldJobKey): "select" | "number" | "text" | null =>
  job === "kind" || job === "place" ? "select" : job === "measure" || job === "qty" ? "number" : job === "info" ? null : "text";
