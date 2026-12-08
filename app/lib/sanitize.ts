import sanitizeHtml from "sanitize-html";

const ALLOWED_HTML_TAGS = [
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "br",
  "hr",
  "ul",
  "ol",
  "li",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "blockquote",
  "pre",
  "code",
  "a",
  "img",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "div",
  "span",
];

/**
 * Preserves safe product description HTML while stripping scripts, iframes,
 * event handlers, and unsafe URL schemes.
 */
export function sanitizeProductHtml(dirtyHtml: string): string {
  if (!dirtyHtml) return "";
  return sanitizeHtml(dirtyHtml, {
    allowedTags: ALLOWED_HTML_TAGS,
    allowedAttributes: {
      a: ["href", "title", "target", "rel"],
      img: ["src", "alt", "title", "width", "height"],
      "*": ["class"],
    },
    allowedSchemes: ["http", "https", "mailto"],
    allowProtocolRelative: false,
    transformTags: {
      a: sanitizeHtml.simpleTransform("a", {
        rel: "noopener noreferrer",
        target: "_blank",
      }),
    },
  }).trim();
}

const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;

/**
 * Neutralizes spreadsheet formula injection in CSV cell values by prefixing a
 * single quote when a text cell begins with `=`, `+`, `-`, `@`, tab, or CR.
 * Numeric strings (e.g. "-12.50") are preserved when explicitly numeric.
 */
export function neutralizeSpreadsheetCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (!str) return "";
  if (typeof value === "number") return str;
  if (/^-\d+(\.\d+)?$/.test(str.trim())) return str;
  if (FORMULA_TRIGGER_RE.test(str)) {
    return `'${str}`;
  }
  return str;
}

/**
 * Strips any protective leading quote added during CSV formula neutralization.
 */
export function unescapeSpreadsheetText(value: string): string {
  if (value.startsWith("'") && value.length > 1 && FORMULA_TRIGGER_RE.test(value.slice(1))) {
    return value.slice(1);
  }
  return value;
}

/**
 * Detects dangerous formula payloads in uploaded spreadsheet cells.
 */
export function containsDangerousFormula(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("=")) {
    return true;
  }
  return /^[@+\t\r]/.test(trimmed) && /[A-Za-z_]+\s*\(/.test(trimmed);
}
