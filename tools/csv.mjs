// RFC-4180 準拠 CSV パーサー / シリアライザー（BOM・改行・引用符対応）

export function parseCsv(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (src[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  // 末尾の完全空行を除外
  return rows.filter((r) => r.some((cell) => String(cell).trim() !== ''));
}

export function csvToObjects(text) {
  const rows = parseCsv(text);
  if (rows.length === 0) return [];
  const header = rows[0].map((h) => String(h).trim());
  const items = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const obj = { __rowNumber: i + 1 };
    for (let c = 0; c < header.length; c++) {
      obj[header[c]] = r[c] !== undefined ? String(r[c]).trim() : '';
    }
    items.push(obj);
  }
  return items;
}

export function toCsv(headers, rows, { bom = true } = {}) {
  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const lines = [headers.map(esc).join(',')];
  for (const r of rows) {
    lines.push(headers.map((h) => esc(Array.isArray(r) ? r[headers.indexOf(h)] : r[h])).join(','));
  }
  return (bom ? '\uFEFF' : '') + lines.join('\r\n') + '\r\n';
}

export function pickField(obj, candidates) {
  for (const name of candidates) {
    if (name in obj && obj[name] !== '') return obj[name];
  }
  return '';
}
