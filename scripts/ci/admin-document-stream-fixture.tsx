import * as React from 'react';
import { MemoryRouter } from 'react-router';
import { AdminDocumentStream } from '../../apps/remix/app/components/general/document/admin-document-stream';

// Render the production boundary with a controlled deferred document. The
// browser controls the order of completion without wall-clock delays.
export const AdminStreamFixture = () => {
  const [current, setCurrent] = React.useState<{ id: string; value: string | Promise<string> }>({
    id: 'envelope_first',
    value: 'First private document',
  });
  const complete = React.useRef<(ok: boolean) => void>(() => undefined);
  const open = (id: string) => {
    const value = new Promise<string>((resolve, reject) => {
      complete.current = (ok) =>
        ok ? resolve('Next private document') : reject(new Error('sensitive rejection detail'));
    });
    setCurrent({ id, value });
  };
  return (
    <MemoryRouter>
      <button type="button" onClick={() => open('envelope_second')}>
        Open second
      </button>
      <button type="button" onClick={() => open('envelope_third')}>
        Open third
      </button>
      <button type="button" onClick={() => complete.current(false)}>
        Reject
      </button>
      <button type="button" onClick={() => complete.current(true)}>
        Resolve
      </button>
      <AdminDocumentStream
        documentId={current.id}
        envelope={current.value}
        loading="Loading document"
        unavailable="Unable to load this document"
        back="Back to documents"
      >
        {(title) => <h1>{title}</h1>}
      </AdminDocumentStream>
    </MemoryRouter>
  );
};
