const notifications = [
  'document-ready',
  'document-completed',
  'document-rejected',
  'document-error',
  'field-signed',
  'field-unsigned',
] as const;
export type SigningNotification = (typeof notifications)[number];

export type VerifiedSigningSession = {
  documentId: string;
  parentOrigin: string;
  frameGrant?: string;
  status: string;
  expiresAt: number;
  scope: string;
};

export function signingAction(message: unknown): SigningNotification | undefined {
  if (!message || typeof message !== 'object' || !Object.hasOwn(message, 'action') || !('action' in message)) {
    return;
  }
  return notifications.find((action) => action === message.action);
}

export function signingTarget(
  serviceOrigin: string,
  parentOrigin: string,
  session: VerifiedSigningSession,
  documentId: string,
  recipientToken: string,
  now = Date.now(),
) {
  const url = new URL(serviceOrigin);
  if (url.origin !== serviceOrigin || url.protocol !== 'https:' || url.origin === parentOrigin) {
    throw new Error('Use a separate HTTPS signing origin.');
  }
  if (
    !parentOrigin ||
    parentOrigin === 'null' ||
    parentOrigin !== session.parentOrigin ||
    !documentId ||
    documentId !== session.documentId ||
    session.status !== 'ACTIVE' ||
    !['VIEW_AND_SIGN', 'SIGN_ONLY'].includes(session.scope) ||
    !Number.isSafeInteger(session.expiresAt) ||
    session.expiresAt * 1000 <= now ||
    session.expiresAt * 1000 > now + 86400000
  ) {
    throw new Error('An active grant for this host and document is required.');
  }
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(recipientToken)) {
    throw new Error('Invalid recipient token.');
  }
  url.pathname = '/embed/sign/' + encodeURIComponent(recipientToken);
  if (session.frameGrant !== undefined) {
    if (!/^r33-f04_[a-f0-9-]{36}\.[1-9]\d{0,9}$/.test(session.frameGrant)) {
      throw new Error('Invalid frame grant.');
    }
    url.searchParams.set('studioGrant', session.frameGrant);
    url.searchParams.set('studioParent', parentOrigin);
  }
  return url;
}

// The host backend validates the F04 grant and independently authenticates the
// signer before returning the recipient's existing signing link. No management
// credentials, grant JWT or field values cross this message boundary.
export function mountSigningFrame(
  container: HTMLElement,
  options: {
    serviceOrigin: string;
    session: VerifiedSigningSession;
    documentId: string;
    recipientToken: string;
    onEvent: (event: SigningNotification) => void;
  },
) {
  const target = signingTarget(
    options.serviceOrigin,
    window.location.origin,
    options.session,
    options.documentId,
    options.recipientToken,
  );
  const frame = document.createElement('iframe');
  frame.title = 'Sign document';
  frame.referrerPolicy = 'no-referrer';
  frame.src = target.href;
  const expiresAt = options.session.expiresAt * 1000;
  let closed = false;
  const dispose = () => {
    if (closed) {
      return;
    }
    closed = true;
    window.removeEventListener('message', receive);
    window.clearTimeout(timeout);
    frame.remove();
  };
  const receive = (event: MessageEvent<unknown>) => {
    if (closed || !frame.contentWindow || event.source !== frame.contentWindow || event.origin !== target.origin) {
      return;
    }
    if (Date.now() >= expiresAt) {
      dispose();
      return;
    }
    const action = signingAction(event.data);
    if (!action) {
      return;
    }
    if (action === 'document-completed' || action === 'document-rejected') {
      dispose();
    }
    options.onEvent(action);
  };
  const timeout = window.setTimeout(dispose, Math.max(0, expiresAt - Date.now()));
  window.addEventListener('message', receive);
  try {
    container.append(frame);
  } catch (error) {
    dispose();
    throw error;
  }
  return { frame, dispose };
}
