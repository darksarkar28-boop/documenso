import { useRef, useState } from 'react';
import { OCR_MAX_BYTES, parseTesseract } from '../../../../../core/prod-batch-1/f03_tesseract';
import { isRecordObject, SECONDARY_BUTTON_CLASS } from './studio-state';

export const OcrImport = ({ source, onApply }: { source: string; onApply: (value: string) => void }) => {
  const request = useRef(0);
  const [words, setWords] = useState<ReturnType<typeof parseTesseract>>([]);
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  const read = async (file: File | undefined) => {
    const version = ++request.current;
    setWords([]);
    setError('');
    if (!file) {
      return;
    }
    try {
      if (file.size > OCR_MAX_BYTES) {
        throw new Error('Choose a TSV file no larger than 1 MiB.');
      }
      const result = parseTesseract(await file.text());
      if (version === request.current) {
        setPage(result[0].page);
        setWords(result);
      }
    } catch (e) {
      if (version === request.current) {
        setError(e instanceof Error ? e.message : 'Could not read TSV.');
      }
    }
  };
  const apply = () => {
    try {
      const payload: unknown = JSON.parse(source);
      if (!isRecordObject(payload) || typeof payload.documentId !== 'string' || !payload.documentId.trim()) {
        throw new Error();
      }
      onApply(JSON.stringify({ ...payload, ocrTokens: words }, null, 2));
      setWords([]);
      setError('');
    } catch {
      setError('Enter a valid draft ID in the JSON payload before importing.');
    }
  };
  return (
    <section aria-label="Import recognized words" className="mb-3 space-y-2 rounded-lg border p-3 text-sm">
      <label className="block">
        Tesseract TSV
        <input
          type="file"
          accept=".tsv,text/tab-separated-values"
          className="block"
          onChange={(e) => {
            void read(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </label>
      <p className="text-muted-foreground">
        Preview locally. Applying replaces the words in the form. Creating a record sends those words to your
        organisation.
      </p>
      {error && <p role="alert">{error}</p>}
      {words.length > 0 && (
        <>
          <label>
            Preview page{' '}
            <select value={page} onChange={(e) => setPage(Number(e.target.value))}>
              {Array.from(new Set(words.map((w) => w.page))).map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
          <div
            className="relative aspect-[3/4] max-h-96 overflow-hidden rounded border bg-muted"
            role="img"
            aria-label="Recognized word positions"
          >
            {words
              .filter((w) => w.page === page)
              .map((w, i) => (
                <span
                  key={`${w.page}-${w.x}-${w.y}-${i}`}
                  title={w.text}
                  className="absolute overflow-hidden border border-primary bg-background text-xs"
                  style={{
                    top: `${w.y * 100}%`,
                    left: `${w.x * 100}%`,
                    height: `${w.height * 100}%`,
                    width: `${w.width * 100}%`,
                  }}
                >
                  {w.text}
                </span>
              ))}
          </div>
          <button type="button" className={SECONDARY_BUTTON_CLASS} onClick={apply}>
            Use recognized words ({words.length})
          </button>
          <button type="button" className={SECONDARY_BUTTON_CLASS} onClick={() => setWords([])}>
            Discard import
          </button>
        </>
      )}
    </section>
  );
};
