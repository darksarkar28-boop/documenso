// Tesseract TSV boxes are measured from the top-left of the rendered page.
// Keep them normalized to the rendered orientation, matching F03 coordinates.
export const OCR_MAX_BYTES = 1024 * 1024;
const header = 'level page_num block_num par_num line_num word_num left top width height conf text'
  .split(' ')
  .join('\t');
const integer = (value: string) => {
  if (!/^\d{1,8}$/.test(value)) {
    throw new Error('Invalid Tesseract page or coordinate.');
  }
  return Number(value);
};

type Word = { page: number; text: string; x: number; y: number; width: number; height: number; confidence: number };

export const parseTesseract = (source: string) => {
  if (source.length > OCR_MAX_BYTES || new TextEncoder().encode(source).byteLength > OCR_MAX_BYTES) {
    throw new Error('Choose a TSV file no larger than 1 MiB.');
  }
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines.length > 10002 || lines.shift() !== header) {
    throw new Error('Expected Tesseract TSV with a header and at most 10,000 rows.');
  }
  const pages = new Map<number, { width: number; height: number }>();
  const words: Word[] = [];
  for (const line of lines) {
    if (!line) {
      continue;
    }
    const cols = line.split('\t');
    if (cols.length !== 12 || !/^[1-5]$/.test(cols[0])) {
      throw new Error('Invalid Tesseract row.');
    }
    const page = integer(cols[1]);
    if (!page || page > 10000) {
      throw new Error('Invalid page number.');
    }
    if (cols[0] !== '1' && cols[0] !== '5') {
      continue;
    }
    const [left, top, width, height] = cols.slice(6, 10).map(integer);
    if (!width || !height) {
      throw new Error('Empty box.');
    }
    if (cols[0] === '1') {
      if (left || top || pages.has(page)) {
        throw new Error('Invalid or duplicate page.');
      }
      pages.set(page, { width, height });
      continue;
    }
    const dims = pages.get(page);
    if (!dims || left + width > dims.width || top + height > dims.height) {
      throw new Error('Word is outside its page.');
    }
    const word = cols[11].normalize('NFKC').trim();
    if (!word) {
      continue;
    }
    if (word.length > 256 || /[\p{Cc}\p{Cf}]/u.test(word)) {
      throw new Error('Invalid OCR text.');
    }
    if (!/^\d{1,3}(?:\.\d+)?$/.test(cols[10]) || Number(cols[10]) > 100) {
      throw new Error('Invalid confidence.');
    }
    if (words.length >= 500) {
      throw new Error('Import at most 500 words at a time.');
    }
    const x = left / dims.width,
      y = top / dims.height;
    words.push({
      page,
      text: word,
      x,
      y,
      width: Math.min(1 - x, width / dims.width),
      height: Math.min(1 - y, height / dims.height),
      confidence: Number(cols[10]) / 100,
    });
  }
  if (!words.length) {
    throw new Error('No words were recognized.');
  }
  return words;
};
