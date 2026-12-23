// Small RFC 4180 CSV parser. Returns header-keyed rows; strips a UTF-8 BOM; rejects oversized input.
export const MAX_CSV_BYTES = 512 * 1024;
export const MAX_CSV_ROWS = 1000;

export function parseCsv(input: string): { header: string[]; rows: Record<string, string>[]; line: number[] } {
  if (input.length > MAX_CSV_BYTES) throw new Error("The CSV file is too large (limit 512 KB).");
  const s = input.replace(/^\uFEFF/, "");
  const records: string[][] = [], lines: number[] = [];
  let row: string[] = [], cell = "", quoted = false, lineNo = 1, rowLine = 1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
      else { if (ch === "\n") lineNo++; cell += ch; }
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((c) => c.trim() !== "")) { records.push(row); lines.push(rowLine); }
      row = []; lineNo++; rowLine = lineNo;
    } else cell += ch;
  }
  if (quoted) throw new Error("The CSV has an unclosed quote.");
  row.push(cell);
  if (row.some((c) => c.trim() !== "")) { records.push(row); lines.push(rowLine); }
  if (!records.length) throw new Error("The CSV is empty.");
  const header = records[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, "_"));
  if (records.length - 1 > MAX_CSV_ROWS) throw new Error(`The CSV has more than ${MAX_CSV_ROWS} rows. Split it into smaller files.`);
  const rows = records.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()])));
  return { header, rows, line: lines.slice(1) };
}

// Spreadsheet formula injection guard for any CSV we export.
export const csvCell = (v: unknown) => { const s = String(v ?? ""); const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe; };
