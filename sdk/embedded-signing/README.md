# Embedded signing host

This TypeScript module integrates a host application with the existing Documenso signer at `/embed/sign/{recipientToken}`. It needs a separate HTTPS signing origin. Configure that origin on the host server. Never read it from a query string.

1. The host server verifies the user and the recipient assignment. Activate the F04 grant and verify the new grant token with an authenticated administrator request to `POST /api/v2/documenso/embedded-sdk/{id}/verify`, using the actual host origin. Keep the grant and administrator credentials on the server.
2. Check the returned status, scope, document, origin and expiration. Only return the verified session and the separately authorized recipient token for the same document and signer. Use a private, no-store response. A pending grant cannot open the frame.
3. Call `mountSigningFrame(container, { serviceOrigin, session, documentId, recipientToken, onEvent })`. Size the returned frame using the host layout. Call `dispose()` on logout, revocation or unmount. The frame closes on expiration, rejection and completion.
4. Notifications contain only action names. The handler checks the frame window and signing origin. Never use an event as proof of a signature. Fetch current status from Documenso before recording a completion.

Session checks in the browser protect against integration mistakes. The existing recipient link is a separate credential. Revoking a Studio grant alone does not invalidate a previously issued recipient link. Revoke that link through the signing application as well.

Pass the complete verification response, including `frameGrant`, to the SDK. The versioned reference is public metadata. The signing server validates the active grant, issued expiration, host origin, tenant, envelope and pending recipient before it restricts framing to the verified host. Existing recipient links issued without Studio keep their own access rules. Reissue older grants to populate the expiration and rotate the reference.

Run `node scripts/ci/pack-embedded-host.mjs` from the repository root to build the ESM host and declarations, package the allowlisted files, and test an offline install in a temporary directory. Use the displayed archive path to install it locally. This command does not publish a package.
