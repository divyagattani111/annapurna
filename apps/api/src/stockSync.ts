import { D, money } from "./money";

export interface ParsedItcStockRow {
  itemCode: string;
  itemDescription: string;
  itemStatus: string;
  mrp: string | null;
  baseUomQty: string;
  saleableQtyPac: string;
  damageQtyPac: string;
}

export interface ParsedItcStockCsv {
  asOnDate: string | null;
  warehouse: string | null;
  rows: ParsedItcStockRow[];
}

function parseCsvLine(rawLine: string): string[] {
  const line = /^[A-Za-z ]+",/.test(rawLine) ? `"${rawLine}` : rawLine;
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result.map((cell) => cell.replace(/^"+|"+$/g, "").trim());
}

function cleanNumeric(raw: string | undefined): string {
  if (!raw) return "0";
  const cleaned = raw.replaceAll(",", "").trim();
  if (!cleaned || !/^-?\d+(\.\d+)?$/.test(cleaned)) return "0";
  return D(cleaned).toFixed();
}

export function parseItcStockCsv(csvText: string): ParsedItcStockCsv {
  const rawLines = csvText
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  let asOnDate: string | null = null;
  let warehouse: string | null = null;
  let headerIdx = -1;
  let headers: string[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const cols = parseCsvLine(rawLines[i]);
    const joinedLower = cols.join(" ").toLowerCase();
    if (!asOnDate && joinedLower.includes("as on date")) {
      const val = cols.slice(1).find((c) => c.length > 0);
      if (val) asOnDate = val;
    }
    if (!warehouse && joinedLower.includes("warehouse")) {
      const val = cols.slice(1).find((c) => c.length > 0);
      if (val) warehouse = val;
    }
    const lowerCols = cols.map((c) => c.toLowerCase());
    if (
      lowerCols.includes("item code") &&
      (lowerCols.includes("base uom") || lowerCols.includes("saleable qty (pac)"))
    ) {
      headerIdx = i;
      headers = lowerCols;
      break;
    }
  }

  if (headerIdx === -1) {
    throw new Error(
      'Could not find ITC stock header row ("Item Code" and "Saleable Qty (PAC)"). Please upload the Available Book Stock CSV.',
    );
  }

  const idxCode = headers.indexOf("item code");
  const idxDesc =
    headers.indexOf("item description") !== -1
      ? headers.indexOf("item description")
      : headers.indexOf("product description");
  const idxStatus = headers.indexOf("item status");
  const idxMrp =
    headers.indexOf("mrp - latest") !== -1
      ? headers.indexOf("mrp - latest")
      : headers.indexOf("mrp");
  const idxBaseUom = headers.indexOf("base uom");
  const idxSaleable =
    headers.indexOf("saleable qty (pac)") !== -1
      ? headers.indexOf("saleable qty (pac)")
      : headers.indexOf("saleable qty");
  const idxDamage =
    headers.indexOf("damage qty (pac)") !== -1
      ? headers.indexOf("damage qty (pac)")
      : headers.indexOf("damage qty");

  const byCode = new Map<string, ParsedItcStockRow>();
  for (let i = headerIdx + 1; i < rawLines.length; i++) {
    const cols = parseCsvLine(rawLines[i]);
    const itemCode = (cols[idxCode] || "").trim();
    if (!itemCode) continue;

    const itemDescription = (idxDesc !== -1 ? cols[idxDesc] : "") || itemCode;
    const itemStatus = (idxStatus !== -1 ? cols[idxStatus] : "ACTIVE") || "ACTIVE";
    const mrpRaw = idxMrp !== -1 ? cols[idxMrp] : "";
    const mrpCleaned = mrpRaw ? mrpRaw.replaceAll(",", "").trim() : "";
    const mrp =
      mrpCleaned && /^\d+(\.\d+)?$/.test(mrpCleaned) ? money(mrpCleaned) : null;

    const baseUomQty = cleanNumeric(idxBaseUom !== -1 ? cols[idxBaseUom] : "0");
    // Always use Base UOM (m) for godown stock quantity, not Saleable Qty (PAC)
    const saleableQtyPac = baseUomQty;
    const damageQtyPac = cleanNumeric(idxDamage !== -1 ? cols[idxDamage] : "0");

    const key = itemCode.toUpperCase();
    const existing = byCode.get(key);
    if (existing) {
      existing.baseUomQty = D(existing.baseUomQty).plus(baseUomQty).toFixed();
      existing.saleableQtyPac = D(existing.saleableQtyPac).plus(saleableQtyPac).toFixed();
      existing.damageQtyPac = D(existing.damageQtyPac).plus(damageQtyPac).toFixed();
      if (mrp) existing.mrp = mrp;
      if (itemDescription) existing.itemDescription = itemDescription;
    } else {
      byCode.set(key, {
        itemCode,
        itemDescription,
        itemStatus,
        mrp,
        baseUomQty,
        saleableQtyPac,
        damageQtyPac,
      });
    }
  }

  return { asOnDate, warehouse, rows: Array.from(byCode.values()) };
}
