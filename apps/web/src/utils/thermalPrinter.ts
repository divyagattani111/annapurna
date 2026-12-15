/**
 * Thermal Printer Utilities for 58mm (2-inch / 32-column) ESC/POS Printers (e.g. Phi BP-201).
 * Supports:
 * 1. Web Bluetooth (Chrome / Edge / Brave on macOS / Android)
 * 2. Web Serial / USB (Chrome on macOS / Windows / Linux)
 * 3. 32-column ESC/POS byte generator for Bills and Payment Receipts
 */

import { cleanMoney } from "@ledger/contracts";
import { D, type Row, str, arr, dateLabel } from "./helpers";

// ─── 32-Column Text Helpers ──────────────────────────────────────────────────
const LINE_WIDTH = 32;

function padRight(text: string, len: number): string {
  if (text.length >= len) return text.slice(0, len);
  return text + " ".repeat(len - text.length);
}

function padLeft(text: string, len: number): string {
  if (text.length >= len) return text.slice(0, len);
  return " ".repeat(len - text.length) + text;
}

function center(text: string, width = LINE_WIDTH): string {
  if (text.length >= width) return text.slice(0, width);
  const leftPad = Math.floor((width - text.length) / 2);
  const rightPad = width - text.length - leftPad;
  return " ".repeat(leftPad) + text + " ".repeat(rightPad);
}

function row2(left: string, right: string, width = LINE_WIDTH): string {
  const maxLeft = width - right.length - 1;
  const l = left.length > maxLeft ? left.slice(0, maxLeft) : left;
  const spaces = Math.max(1, width - l.length - right.length);
  return l + " ".repeat(spaces) + right;
}

function row3(col1: string, col2: string, col3: string, w1 = 16, w2 = 5, w3 = 11): string {
  const c1 = padRight(col1.slice(0, w1 - 1), w1);
  const c2 = padLeft(col2.slice(0, w2), w2);
  const c3 = padLeft(col3.slice(0, w3), w3);
  return c1 + c2 + c3;
}

function divider(char = "-"): string {
  return char.repeat(LINE_WIDTH);
}

function formatMoneyPlain(v: unknown): string {
  const s = str(v || "0").replace("-", "");
  const [whole, paise = "00"] = s.split(".");
  const prefix = whole.slice(0, -3);
  const last = whole.slice(-3);
  const grouped = prefix
    ? prefix.replace(/\B(?=(\d{2})+(?!\d))/g, ",") + "," + last
    : last;
  const isNeg = str(v || "0").startsWith("-");
  return `${isNeg ? "-" : ""}${grouped}.${paise.replace(/0+$/, "").padEnd(2, "0")}`;
}

// ─── ESC/POS Byte Buffer Builder ─────────────────────────────────────────────
class EscPosBuilder {
  private buffer: number[] = [];
  private encoder = new TextEncoder();

  init(): this {
    // ESC @ - Initialize
    this.buffer.push(0x1b, 0x40);
    return this;
  }

  align(alignment: "left" | "center" | "right"): this {
    // ESC a n (0 = left, 1 = center, 2 = right)
    const n = alignment === "center" ? 1 : alignment === "right" ? 2 : 0;
    this.buffer.push(0x1b, 0x61, n);
    return this;
  }

  bold(enable: boolean): this {
    // ESC E n (1 = on, 0 = off)
    this.buffer.push(0x1b, 0x45, enable ? 1 : 0);
    return this;
  }

  doubleSize(enable: boolean): this {
    // GS ! n (0x11 = double w+h, 0x00 = normal)
    this.buffer.push(0x1d, 0x21, enable ? 0x11 : 0x00);
    return this;
  }

  text(strVal: string): this {
    // Encode text as ASCII bytes (replace non-ascii like ₹ with Rs.)
    const sanitized = strVal
      .replace(/₹/g, "Rs.")
      .replace(/[^\x20-\x7E\n\r]/g, " ");
    const encoded = this.encoder.encode(sanitized);
    for (let i = 0; i < encoded.length; i++) {
      this.buffer.push(encoded[i]);
    }
    return this;
  }

  line(strVal = ""): this {
    this.text(strVal);
    this.buffer.push(0x0a); // LF
    return this;
  }

  feed(lines = 3): this {
    for (let i = 0; i < lines; i++) {
      this.buffer.push(0x0a);
    }
    return this;
  }

  cut(): this {
    // GS V 0 (full cut if supported, else feed)
    this.buffer.push(0x1d, 0x56, 0x00);
    return this;
  }

  getBytes(): Uint8Array {
    return new Uint8Array(this.buffer);
  }
}

// ─── Generate ESC/POS Data for Sales Bill ────────────────────────────────────
export function buildBillEscPos(d: Row, data: Row | undefined, billLines: Row[]): Uint8Array {
  const builder = new EscPosBuilder().init();

  const businessName = str(data?.businessName ?? "Annapurna Sales Corporation");
  const profile = (data?.businessProfile as Row | undefined) || {};
  const address = str(profile.address ?? "");
  const phone = str(profile.phone ?? "");

  const receiptsList = arr(data?.receipts);
  const cashFromReceipts = receiptsList
    .filter((r) => (r as Row).method === "cash")
    .reduce((s, r) => s.plus(str((r as Row).amount || "0")), D(0));
  const onlineFromReceipts = receiptsList
    .filter((r) => (r as Row).method === "online")
    .reduce((s, r) => s.plus(str((r as Row).amount || "0")), D(0));

  const cashPayVal = data?.cashConfirmed !== undefined
    ? str(data.cashConfirmed)
    : cashFromReceipts.gt(0) ? cashFromReceipts.toFixed(2) : undefined;
  const onlinePayVal = data?.onlineConfirmed !== undefined
    ? str(data.onlineConfirmed)
    : onlineFromReceipts.gt(0) ? onlineFromReceipts.toFixed(2) : undefined;

  // Header
  builder.align("center").bold(true).line(businessName.toUpperCase().slice(0, LINE_WIDTH));
  builder.bold(false);
  if (address) builder.line(address.slice(0, LINE_WIDTH));
  if (phone) builder.line(`Ph: ${phone}`.slice(0, LINE_WIDTH));
  builder.bold(true).line("* ORDER BOOK *").bold(false);
  builder.line(divider("-"));

  // Metadata
  builder.align("left");
  builder.line(row2("Bill #:", str(d.number)));
  builder.line(row2("Date:", dateLabel(d.business_date)));
  builder.line(row2("Customer:", str(data?.customerName || "Counter")));
  if (data?.customerBeat) builder.line(row2("Beat:", str(data.customerBeat)));
  if (data?.salesmanName) builder.line(row2("Salesman:", str(data.salesmanName)));
  builder.line(divider("-"));

  // Column Headers: Item (16) Qty (5) Amt (11) = 32
  builder.bold(true);
  builder.line(row3("Item", "Qty", "Amt", 16, 5, 11));
  builder.bold(false);
  builder.line(divider("-"));

  // Items
  for (const l of billLines) {
    const snap = (l.snapshot as Row) || {};
    const name = str(snap.name || l.name || "Item");
    const qty = str(l.quantity).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
    const amt = formatMoneyPlain(l.amount);
    builder.line(row3(name, qty, amt, 16, 5, 11));
  }
  builder.line(divider("-"));

  // Totals
  const totalQty = billLines
    .reduce((s, l) => s.plus(str(l.quantity || "0") || "0"), D(0))
    .toFixed(2)
    .replace(/(\.\d*?)0+$/, "$1")
    .replace(/\.$/, "");
  builder.line(row2(`Total Qty (${billLines.length} items):`, totalQty));

  if (data?.billDiscount && Number(data.billDiscount) > 0) {
    builder.line(row2("Subtotal:", formatMoneyPlain(data?.subtotal ?? d.amount)));
    builder.line(row2("Discount:", `-${formatMoneyPlain(data.billDiscount)}`));
  }

  builder.bold(true);
  builder.line(row2("Net Bill Amount:", formatMoneyPlain(d.amount)));
  builder.bold(false);

  if (data?.previousBalance !== undefined) {
    builder.line(row2("Previous Balance:", formatMoneyPlain(data.previousBalance)));
    if (Number(cashPayVal || 0) > 0) {
      builder.line(row2("Paid Cash:", formatMoneyPlain(cashPayVal)));
    }
    if (Number(onlinePayVal || 0) > 0) {
      builder.line(row2("Paid Online:", formatMoneyPlain(onlinePayVal)));
    }
    builder.line(divider("-"));
    builder.bold(true);
    builder.line(row2("Current Due:", formatMoneyPlain(data.issueBalance)));
    builder.bold(false);
  }

  builder.line(divider("-"));
  builder.align("center");
  builder.line("Thank You! Visit Again");
  builder.line("Customer Sign: ______________");
  builder.feed(4); // Manual tear feed

  return builder.getBytes();
}

// ─── Generate ESC/POS Data for Payment Receipt ──────────────────────────────
export function buildReceiptEscPos(d: Row, data: Row | undefined): Uint8Array {
  const builder = new EscPosBuilder().init();

  const businessName = str(data?.businessName ?? "Annapurna Sales Corporation");
  const prevBal = D(cleanMoney(str(data?.previousBalance || "0")) || "0");
  const receivedAmt = D(cleanMoney(str(data?.currentAmountReceived || d.amount || "0")) || "0");
  const overallDue = data?.overallOutstanding !== undefined
    ? D(cleanMoney(str(data.overallOutstanding)) || "0")
    : prevBal.minus(receivedAmt);

  // Header
  builder.align("center").bold(true).line(businessName.toUpperCase().slice(0, LINE_WIDTH));
  builder.line("* PAYMENT RECEIPT *");
  builder.bold(false);
  builder.line(divider("-"));

  // Meta
  builder.align("left");
  builder.line(row2("Receipt #:", str(d.number)));
  builder.line(row2("Date:", dateLabel(d.business_date)));
  builder.line(row2("Customer:", str(data?.customerName || "-")));
  if (data?.customerBeat) builder.line(row2("Beat:", str(data.customerBeat)));
  if (data?.salesmanName) builder.line(row2("Salesman:", str(data.salesmanName)));
  builder.line(row2("Mode:", str(data?.method || "cash").toUpperCase()));
  builder.line(divider("-"));

  // Balances
  builder.line(row2("Previous Balance:", formatMoneyPlain(prevBal.toString())));
  builder.bold(true);
  builder.line(row2("Amount Received:", formatMoneyPlain(receivedAmt.toString())));
  builder.bold(false);
  builder.line(divider("-"));
  builder.bold(true);
  builder.line(row2("Overall Outstanding:", formatMoneyPlain(overallDue.toString())));
  builder.bold(false);

  builder.line(divider("-"));
  builder.align("center");
  builder.line("Thank You!");
  builder.line("Authorized Sign: ____________");
  builder.feed(4);

  return builder.getBytes();
}

// ─── Web Bluetooth Print Runner ─────────────────────────────────────────────
const COMMON_PRINTER_SERVICES = [
  "000018f0-0000-1000-8000-00805f9b34fb", // POS standard
  "0000fff0-0000-1000-8000-00805f9b34fb", // Mini ESC/POS
  "0000ff00-0000-1000-8000-00805f9b34fb",
  "0000fee7-0000-1000-8000-00805f9b34fb",
  "0000ae00-0000-1000-8000-00805f9b34fb",
  "0000ae30-0000-1000-8000-00805f9b34fb",
  "0000af30-0000-1000-8000-00805f9b34fb",
  "0000ff12-0000-1000-8000-00805f9b34fb",
  "0000ffe0-0000-1000-8000-00805f9b34fb", // HM-10 / common BLE UART
  "49535343-fe7d-4ae5-8fa9-9fafd205e455", // ISSC UART
  "e7810a71-73ae-499d-8c15-faa9aef0c3f2",
  "6e400001-b5a3-f393-e0a9-e50e24dcca9e", // Nordic UART
];

export interface ThermalPrintResult {
  success: boolean;
  deviceName?: string;
  portName?: string;
  error?: string;
}

export async function printViaBluetooth(
  dataBytes: Uint8Array,
  onStatus?: (msg: string) => void
): Promise<ThermalPrintResult> {
  // @ts-ignore
  if (!navigator.bluetooth) {
    return {
      success: false,
      error: "Web Bluetooth is not supported in this browser. Please use Google Chrome, Brave, or Edge on Mac.",
    };
  }

  try {
    onStatus?.("Opening Bluetooth selector… Choose your BP-201 printer");
    // @ts-ignore
    const device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: COMMON_PRINTER_SERVICES,
    });

    const deviceName = device.name || "Bluetooth Printer";
    onStatus?.(`Connecting to GATT on ${deviceName}…`);
    console.log("[BP-201] Requesting GATT connect to:", device);

    const server = await device.gatt.connect();
    console.log("[BP-201] GATT connected, searching services...");

    // Find the printer service and write characteristic
    let writeChar: any = null;

    // First try known printer services
    for (const serviceUuid of COMMON_PRINTER_SERVICES) {
      try {
        const service = await server.getPrimaryService(serviceUuid);
        console.log("[BP-201] Found primary service:", serviceUuid);
        const characteristics = await service.getCharacteristics();
        for (const char of characteristics) {
          console.log("[BP-201] Char properties:", char.uuid, char.properties);
          if (char.properties.write || char.properties.writeWithoutResponse) {
            writeChar = char;
            break;
          }
        }
        if (writeChar) break;
      } catch (e) {
        // Continue searching
      }
    }

    // Fallback: check all primary services permitted
    if (!writeChar) {
      try {
        const services = await server.getPrimaryServices();
        for (const service of services) {
          try {
            console.log("[BP-201] Checking fallback service:", service.uuid);
            const characteristics = await service.getCharacteristics();
            for (const char of characteristics) {
              console.log("[BP-201] Char:", char.uuid, char.properties);
              if (char.properties.write || char.properties.writeWithoutResponse) {
                writeChar = char;
                break;
              }
            }
            if (writeChar) break;
          } catch {
            // Ignore
          }
        }
      } catch (e) {
        console.warn("[BP-201] Fallback getPrimaryServices error:", e);
      }
    }

    if (!writeChar) {
      try { device.gatt.disconnect(); } catch {}
      return {
        success: false,
        error: `Connected to "${deviceName}", but it didn't expose a BLE print service. (This BP-201 uses standard Bluetooth Serial/USB).`,
      };
    }

    onStatus?.(`Sending ESC/POS data to ${deviceName}…`);
    console.log("[BP-201] Writing data length:", dataBytes.length, "to char:", writeChar.uuid);

    // Write in chunks to prevent BLE MTU buffer overflow
    const CHUNK_SIZE = 40;
    for (let i = 0; i < dataBytes.length; i += CHUNK_SIZE) {
      const chunk = dataBytes.slice(i, i + CHUNK_SIZE);
      if (writeChar.properties.writeWithoutResponse) {
        await writeChar.writeValueWithoutResponse(chunk);
      } else {
        await writeChar.writeValue(chunk);
      }
      await new Promise((r) => setTimeout(r, 35));
    }

    onStatus?.("Data sent to printer!");
    setTimeout(() => {
      try {
        device.gatt.disconnect();
      } catch {
        // Ignore
      }
    }, 1500);

    return { success: true, deviceName };
  } catch (err: any) {
    console.error("[BP-201] Bluetooth error:", err);
    if (err.name === "NotFoundError") {
      return { success: false, error: "Pairing cancelled by user." };
    }
    return { success: false, error: err.message || String(err) };
  }
}

// ─── Web Serial / USB Print Runner ──────────────────────────────────────────
export async function printViaSerial(
  dataBytes: Uint8Array,
  onStatus?: (msg: string) => void
): Promise<ThermalPrintResult> {
  // @ts-ignore
  if (!navigator.serial) {
    return {
      success: false,
      error: "Web Serial is not supported in this browser. Please use Google Chrome, Brave, or Edge on Mac.",
    };
  }

  try {
    onStatus?.("Opening USB / Serial port selector… Select your BP-201");
    // @ts-ignore
    const port = await navigator.serial.requestPort();
    onStatus?.("Opening connection (9600 baud)…");
    await port.open({ baudRate: 9600 });

    onStatus?.("Sending print data…");
    const writer = port.writable.getWriter();
    await writer.write(dataBytes);
    writer.releaseLock();

    await port.close();
    onStatus?.("Printed successfully via USB!");
    return { success: true, portName: "USB Thermal Printer" };
  } catch (err: any) {
    if (err.name === "NotFoundError") {
      return { success: false, error: "USB port selection cancelled." };
    }
    return { success: false, error: err.message || String(err) };
  }
}
