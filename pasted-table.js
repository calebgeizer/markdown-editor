function parseRows(text, delimiter) {
  const rows = [];
  let row = [], value = '', quoted = false, closed = false;
  for (let index = 0; index <= text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === undefined) return;
      if (char !== '"') value += char;
      else if (text[index + 1] === '"') { value += '"'; index++; }
      else { quoted = false; closed = true; }
    } else if (char === delimiter || char === '\n' || char === undefined) {
      row.push(value);
      value = '';
      closed = false;
      if (char !== delimiter) {
        rows.push(row);
        row = [];
      }
    } else if (closed) {
      return;
    } else if (char === '"' && !value) {
      quoted = true;
    } else {
      value += char;
    }
  }
  return rows;
}

export function delimitedRows(source) {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  if (!text.includes('\n') || /^\s*(?:```|~~~)/.test(text)) return;
  for (const delimiter of ['\t', ',']) {
    if (!text.includes(delimiter)) continue;
    const rows = parseRows(text, delimiter);
    const width = rows?.[0].length;
    if (width > 1 && rows.length > 1 && rows.every(row => row.length === width)) return rows;
  }
}
