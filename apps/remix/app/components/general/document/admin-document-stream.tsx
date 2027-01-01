import * as React from 'react';
import { Await, Link } from 'react-router';

type AdminDocumentStreamProps<T> = {
  documentId: string;
  envelope: T | Promise<T>;
  loading: React.ReactNode;
  unavailable: React.ReactNode;
  back: React.ReactNode;
  children: (value: T) => React.ReactNode;
};

export const AdminDocumentStream = <T,>({
  documentId,
  envelope,
  loading,
  unavailable,
  back,
  children,
}: AdminDocumentStreamProps<T>) => (
  <React.Suspense
    key={documentId}
    fallback={
      <div role="status" className="py-4 text-muted-foreground">
        {loading}
      </div>
    }
  >
    <Await
      resolve={envelope}
      errorElement={
        <div role="alert" className="space-y-2 py-4">
          <p>{unavailable}</p>
          <Link className="underline" to="/admin/documents" reloadDocument>
            {back}
          </Link>
        </div>
      }
    >
      {children}
    </Await>
  </React.Suspense>
);
