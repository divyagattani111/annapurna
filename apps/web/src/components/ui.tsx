import React, { useEffect, useRef, useState } from "react";
import { FileText, BookOpen, Calendar } from "lucide-react";
import { type Row, str, rupees, formatDateTime, dateLabel, timeOnlyLabel, isoToDdmmyyyy, parseDdmmyyyyToIso } from "../utils/helpers";

export function Button({
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" {...props}>
      {children}
    </button>
  );
}

export function selectKeys(e: React.KeyboardEvent<HTMLLabelElement>) {
  const select = e.target;
  if (
    !(select instanceof HTMLSelectElement) ||
    !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)
  )
    return;
  e.preventDefault();
  const options = Array.from(select.options).filter((o) => !o.disabled);
  const current = options.findIndex((o) => o.value === select.value);
  const index =
    e.key === "Home"
      ? 0
      : e.key === "End"
        ? options.length - 1
        : Math.max(
          0,
          Math.min(
            options.length - 1,
            current + (e.key === "ArrowDown" ? 1 : -1),
          ),
        );
  const option = options[index];
  if (option) {
    select.value = option.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

export function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <label className="field" onKeyDown={selectKeys}>
      <span>{label}</span>
      {children}
    </label>
  );
}

export function Empty({ text = "No records yet." }) {
  return (
    <div className="empty">
      <BookOpen size={28} />
      <p>{text}</p>
    </div>
  );
}

export function Table({
  rows,
  columns,
  onRow,
  cellRenderers,
  footer,
}: {
  rows: Row[];
  columns: [string, string, boolean?][];
  onRow?: (r: Row) => void;
  cellRenderers?: Record<string, (r: Row) => React.ReactNode>;
  footer?: React.ReactNode;
}) {
  return rows.length ? (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            {columns.map(([key, label, isMoney]) => (
              <th className={isMoney ? "money-cell" : ""} key={key}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={str(r.id) || i}>
              {columns.map(([key, , money]) => (
                <td className={money ? "money-cell" : ""} key={key}>
                  {cellRenderers && cellRenderers[key] ? (
                    cellRenderers[key](r)
                  ) : key === columns[0][0] && onRow ? (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, verticalAlign: "middle" }}>
                      <button className="text-link" onClick={() => onRow(r)}>
                        {str(r[key])}
                      </button>
                      <ActorBadge initial={str(r.actor_initial)} email={str(r.actor_email)} />
                    </span>
                  ) : money ? (
                    rupees(r[key])
                  ) : key === "created_at" ? (
                    formatDateTime(r[key])
                  ) : (key === "date" || key === "business_date" || key === "actual_date" || key === "effective_date") ? (
                    r.created_at ? (
                      <div style={{ display: "flex", flexDirection: "column" }}>
                        <span>{dateLabel(r[key])}</span>
                        <span style={{ fontSize: 11, color: "#94a3b8" }}>
                          {timeOnlyLabel(r.created_at)}
                        </span>
                      </div>
                    ) : (
                      <span>{dateLabel(r[key])}</span>
                    )
                  ) : /^\d{4}-\d{2}-\d{2}$/.test(str(r[key])) ? (
                    dateLabel(r[key])
                  ) : (
                    str(r[key])
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        {footer && <tfoot>{footer}</tfoot>}
      </table>
    </div>
  ) : (
    <Empty />
  );
}


export function NoteTooltip({ text }: { text: string }) {
  const [coords, setCoords] = useState<{ top: number; left: number; placeBelow: boolean } | null>(null);
  const [isPinned, setIsPinned] = useState(false);

  const cleanText = (text || "").trim();
  if (!cleanText) return <span style={{ color: "#cbd5e1" }}>—</span>;

  const updateCoords = (el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    const placeBelow = rect.top < 130;
    setCoords({
      top: placeBelow ? rect.bottom + 8 : rect.top - 8,
      left: Math.max(160, Math.min(window.innerWidth - 160, rect.left + rect.width / 2)),
      placeBelow,
    });
  };

  const handleMouseEnter = (e: React.MouseEvent<HTMLElement>) => {
    updateCoords(e.currentTarget);
  };

  const handleMouseLeave = () => {
    if (!isPinned) setCoords(null);
  };

  const handleClick = (e: React.MouseEvent<HTMLElement>) => {
    e.stopPropagation();
    if (isPinned) {
      setIsPinned(false);
      setCoords(null);
    } else {
      updateCoords(e.currentTarget);
      setIsPinned(true);
    }
  };

  return (
    <div style={{ display: "inline-flex", justifyContent: "center", alignItems: "center" }}>
      <button
        type="button"
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onClick={handleClick}
        aria-label="View transaction note"
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: 26,
          height: 26,
          borderRadius: 6,
          background: coords ? "#e2e8f0" : "#f1f5f9",
          color: "#334155",
          cursor: "pointer",
          border: coords ? "1px solid #94a3b8" : "1px solid #e2e8f0",
          fontSize: 14,
          padding: 0,
          outline: "none",
          transition: "all 0.12s ease",
        }}
        title={cleanText}
      >
        📝
      </button>

      {coords && (
        <div
          role="tooltip"
          onClick={(e) => e.stopPropagation()}
          onMouseEnter={() => {
            // Keep open if mouse enters the tooltip
          }}
          onMouseLeave={() => {
            if (!isPinned) setCoords(null);
          }}
          style={{
            position: "fixed",
            top: coords.top,
            left: coords.left,
            transform: coords.placeBelow ? "translate(-50%, 0)" : "translate(-50%, -100%)",
            background: "#0f172a",
            color: "#f8fafc",
            padding: "8px 12px",
            borderRadius: 8,
            fontSize: 12,
            lineHeight: 1.45,
            minWidth: 160,
            maxWidth: 320,
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            textAlign: "left",
            boxShadow: "0 10px 25px -5px rgba(0,0,0,0.4), 0 8px 10px -6px rgba(0,0,0,0.4)",
            zIndex: 999999,
            pointerEvents: "auto",
          }}
        >
          <div
            style={{
              fontWeight: 700,
              fontSize: 10,
              color: "#94a3b8",
              textTransform: "uppercase",
              letterSpacing: "0.5px",
              marginBottom: 4,
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 8,
            }}
          >
            <span>Note / Remarks</span>
            {isPinned && (
              <span
                style={{ cursor: "pointer", fontSize: 13, color: "#cbd5e1", lineHeight: 1 }}
                onClick={() => {
                  setIsPinned(false);
                  setCoords(null);
                }}
              >
                ✕
              </span>
            )}
          </div>
          <div style={{ color: "#ffffff", fontWeight: 450 }}>{cleanText}</div>
          <div
            style={{
              position: "absolute",
              ...(coords.placeBelow
                ? {
                  bottom: "100%",
                  left: "50%",
                  transform: "translateX(-50%)",
                  borderLeft: "6px solid transparent",
                  borderRight: "6px solid transparent",
                  borderBottom: "6px solid #0f172a",
                }
                : {
                  top: "100%",
                  left: "50%",
                  transform: "translateX(-50%)",
                  borderLeft: "6px solid transparent",
                  borderRight: "6px solid transparent",
                  borderTop: "6px solid #0f172a",
                }),
              width: 0,
              height: 0,
            }}
          />
        </div>
      )}
    </div>
  );
}


export function ActorBadge({
  initial,
  email,
  style,
  className,
}: {
  initial?: string | null;
  email?: string | null;
  style?: React.CSSProperties;
  className?: string;
}) {
  const raw = initial || email;
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/[a-zA-Z0-9]/);
  if (!match) return null;
  const letter = match[0].toUpperCase();

  return (
    <span
      className={className}
      style={{
        backgroundColor: "#f1f5f9",
        color: "#334155",
        border: "1px solid #cbd5e1",
        borderRadius: "50%",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 18,
        height: 18,
        minWidth: 18,
        minHeight: 18,
        lineHeight: "16px",
        fontWeight: 700,
        fontSize: 10,
        fontFamily: "system-ui, -apple-system, sans-serif",
        flexShrink: 0,
        verticalAlign: "middle",
        userSelect: "none",
        ...style,
      }}
    >
      {letter}
    </span>
  );
}

export function DocLink({
  id,
  number,
  actorInitial,
  onSelect,
  style,
  className,
}: {
  id?: string | null;
  number: string;
  actorInitial?: string | null;
  onSelect?: (id: string) => void;
  style?: React.CSSProperties;
  className?: string;
}) {
  if (!id || !onSelect) {
    return (
      <span style={{ display: "inline-flex", alignItems: "center", gap: 5, verticalAlign: "middle", ...style }} className={className}>
        <span>{number}</span>
        {actorInitial ? <ActorBadge initial={actorInitial} /> : null}
      </span>
    );
  }
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, verticalAlign: "middle" }}>
      <button
        type="button"
        className={`text-link ${className || ""}`}
        onClick={(e) => {
          e.stopPropagation();
          onSelect(id);
        }}
        style={{
          fontWeight: 600,
          color: "#2563eb",
          background: "none",
          border: "none",
          padding: 0,
          cursor: "pointer",
          textDecoration: "underline",
          fontFamily: "inherit",
          fontSize: "inherit",
          textAlign: "left",
          ...style,
        }}
        title={`Open ${number}`}
      >
        {number}
      </button>
      {actorInitial ? <ActorBadge initial={actorInitial} /> : null}
    </span>
  );
}

export function DateInput({
  value,
  onChange,
  min,
  max,
  style,
  className,
  disabled,
  id,
  required,
  "aria-label": ariaLabel,
  title,
}: {
  value: string;
  onChange: (isoDate: string) => void;
  min?: string;
  max?: string;
  style?: React.CSSProperties;
  className?: string;
  disabled?: boolean;
  id?: string;
  required?: boolean;
  "aria-label"?: string;
  title?: string;
}) {
  const [draftText, setDraftText] = useState(() => isoToDdmmyyyy(value));
  const pickerRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDraftText(isoToDdmmyyyy(value));
  }, [value]);

  const commitDraft = () => {
    const parsed = parseDdmmyyyyToIso(draftText, { min, max });
    if (parsed) {
      if (parsed !== value) onChange(parsed);
      setDraftText(isoToDdmmyyyy(parsed));
    } else {
      setDraftText(isoToDdmmyyyy(value));
    }
  };

  return (
    <div
      title={title}
      className={className}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        border: "1px solid #cbd5e1",
        borderRadius: 8,
        padding: "6px 10px",
        background: disabled ? "#f8fafc" : "#ffffff",
        color: "#0f172a",
        fontSize: 14,
        fontWeight: 600,
        opacity: disabled ? 0.65 : 1,
        ...style,
      }}
    >
      <input
        id={id}
        type="text"
        inputMode="numeric"
        placeholder="dd/mm/yyyy"
        aria-label={ariaLabel ?? "Date (dd/mm/yyyy)"}
        maxLength={10}
        disabled={disabled}
        required={required}
        value={draftText}
        onChange={(e) => {
          const next = e.target.value.replace(/[^\d/-]/g, "");
          setDraftText(next);
          if (/^\d{2}[/-]\d{2}[/-]\d{4}$/.test(next)) {
            const parsed = parseDdmmyyyyToIso(next, { min, max });
            if (parsed && parsed !== value) onChange(parsed);
          }
        }}
        onBlur={commitDraft}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commitDraft();
          } else if (e.key === "Escape") {
            setDraftText(isoToDdmmyyyy(value));
            e.currentTarget.blur();
          }
        }}
        style={{
          border: "none",
          background: "transparent",
          padding: 0,
          minHeight: 0,
          minWidth: 0,
          width: "10ch",
          fontSize: "inherit",
          fontWeight: "inherit",
          color: "inherit",
          fontVariantNumeric: "tabular-nums",
          outline: "none",
        }}
      />
      <span
        style={{
          position: "relative",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: 20,
          height: 20,
          color: "#475569",
          flexShrink: 0,
        }}
      >
        <Calendar size={15} aria-hidden="true" />
        <input
          ref={pickerRef}
          type="date"
          value={value}
          min={min}
          max={max}
          disabled={disabled}
          aria-label={ariaLabel ? `${ariaLabel} calendar` : "Open calendar"}
          onChange={(e) => {
            if (e.target.value) onChange(e.target.value);
          }}
          onClick={(e) => {
            try {
              e.currentTarget.showPicker?.();
            } catch {
              // Ignore if browser restricts programmatic showPicker
            }
          }}
          style={{
            position: "absolute",
            inset: 0,
            opacity: 0,
            width: "100%",
            height: "100%",
            minHeight: 0,
            padding: 0,
            border: "none",
            cursor: "pointer",
          }}
        />
      </span>
    </div>
  );
}

export function Metric({
  label,
  value,
  caption,
  accent = false,
  icon: Icon,
  tone,
  onClick,
  isCurrency = true,
}: {
  label: string;
  value: unknown;
  caption: string;
  accent?: boolean;
  icon?: typeof FileText;
  tone?: "bills" | "cash" | "online" | "expense";
  onClick?: () => void;
  isCurrency?: boolean;
}) {
  return (
    <div
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onClick={onClick}
      onKeyDown={
        onClick
          ? (e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onClick();
            }
          }
          : undefined
      }
      style={onClick ? { cursor: "pointer" } : undefined}
      className={[
        "metric",
        accent ? "accent" : "",
        tone ? "metric-" + tone : "",
        onClick ? "metric-interactive" : "",
      ].join(" ")}
    >
      <div className="metric-label">
        {label}
        {Icon && <Icon size={20} aria-hidden="true" />}
      </div>
      <strong>{isCurrency ? rupees(value) : String(value ?? 0)}</strong>
      <small>{caption}</small>
    </div>
  );
}

function formatIndianInput(raw: string): string {
  const cleaned = raw.replace(/,/g, "").trim();
  if (!cleaned) return "";
  const neg = cleaned.startsWith("-") ? "-" : "";
  const unsigned = neg ? cleaned.slice(1) : cleaned;
  const dotIdx = unsigned.indexOf(".");
  const intPart = dotIdx >= 0 ? unsigned.slice(0, dotIdx) : unsigned;
  const decPart = dotIdx >= 0 ? unsigned.slice(dotIdx) : "";
  if (!/^\d+$/.test(intPart)) return raw;
  const formattedInt = new Intl.NumberFormat("en-IN").format(Number(intPart));
  return `${neg}${formattedInt}${decPart}`;
}

function formatMultiIndianInput(raw: string): string {
  return raw.replace(/([^+|/]+)/g, (segment) => {
    const match = segment.match(/^(\s*)(.*?)(\s*)$/);
    if (!match) return segment;
    const [, lead, core, trail] = match;
    return `${lead}${formatIndianInput(core)}${trail}`;
  });
}

export interface AmountInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "type"> {
  value: string | number | undefined;
  onValueChange?: (cleanValue: string) => void;
  multi?: boolean;
}

export function AmountInput({
  value,
  onValueChange,
  onChange,
  onFocus,
  onBlur,
  inputMode = "decimal",
  multi = false,
  ...rest
}: AmountInputProps) {
  const [focused, setFocused] = useState(false);
  const raw = String(value ?? "").replace(/,/g, "");
  const displayValue = focused ? raw : (multi ? formatMultiIndianInput(raw) : formatIndianInput(raw));

  return (
    <input
      {...rest}
      type="text"
      inputMode={inputMode}
      value={displayValue}
      onFocus={(e) => {
        setFocused(true);
        onFocus?.(e);
      }}
      onBlur={(e) => {
        setFocused(false);
        onBlur?.(e);
      }}
      onChange={(e) => {
        const clean = e.target.value.replace(/,/g, "");
        if (clean !== e.target.value) {
          e.target.value = clean;
        }
        onValueChange?.(clean);
        onChange?.(e);
      }}
    />
  );
}

