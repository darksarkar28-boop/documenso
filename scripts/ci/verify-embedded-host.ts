import { readFileSync } from 'node:fs';
import { type Browser, expect } from '@playwright/test';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';

export async function verifyEmbeddedHost(browser: Browser) {
  const page = await browser.newPage();
  const source = transpileModule(readFileSync('sdk/embedded-signing/index.ts', 'utf8'), {
    compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.ESNext },
  }).outputText;
  try {
    await page.route('https://host.example.org/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<main></main>' }),
    );
    await page.route('https://sign.example.org/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<p>Signer</p>' }),
    );
    await page.goto('https://host.example.org/');
    await page.addScriptTag({
      type: 'module',
      content:
        source +
        `
  window.events=[];
  mountSigningFrame(document.body,{documentId:'draft',recipientToken:'example',serviceOrigin:'https://sign.example.org',
    session:{documentId:'draft',status:'ACTIVE',scope:'SIGN_ONLY',expiresAt:Math.floor(Date.now()/1000)+120,parentOrigin:location.origin,frameGrant:'r33-f04_00000000-0000-4000-8000-000000000000.1'},
    onEvent:event=>window.events.push(event)});`,
    });
    const frame = page.frameLocator('iframe');
    await expect(frame.getByText('Signer')).toBeVisible();
    const src = new URL((await page.locator('iframe').getAttribute('src')) ?? '');
    expect(src.searchParams.get('studioParent')).toBe('https://host.example.org');
    expect(src.searchParams.get('studioGrant')).toMatch(/\.1$/);
    await page.evaluate(() => {
      const child = document.querySelector('iframe')?.contentWindow;
      const data = { action: 'document-completed' };
      window.dispatchEvent(new MessageEvent('message', { origin: 'https://other.invalid', source: child, data }));
      window.dispatchEvent(new MessageEvent('message', { origin: 'https://sign.example.org', source: window, data }));
    });
    await expect(page.locator('iframe')).toHaveCount(1);
    const child = page.frames().find((f) => f.url().startsWith('https://sign.example.org/'));
    if (!child) {
      throw new Error('No signing frame');
    }
    await child.evaluate(() => {
      for (const action of ['redirect', 'document-ready', 'field-signed', 'document-completed', 'document-rejected']) {
        window.parent.postMessage({ action, data: { fieldValue: 'private' } }, 'https://host.example.org');
      }
    });
    await expect(page.locator('iframe')).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { events: string[] }).events)).toEqual([
      'document-ready',
      'field-signed',
      'document-completed',
    ]);
  } finally {
    await page.close();
  }
}
