const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

async function testDraftPersistence() {
  const extension = path.resolve(__dirname, '..');
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'markdown-drafts-'));
  const launch = () => chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  });
  const markdown = '# Draft that survives a restart\n\nLast edit.';
  let context;

  try {
    context = await launch();
    const worker = context.serviceWorkers()[0] ??
      await context.waitForEvent('serviceworker', { timeout: 10000 });
    const extensionUrl = new URL(worker.url());
    const editor = await context.newPage();
    await editor.goto(new URL('/new.html', extensionUrl).href);
    await editor.getByRole('textbox', { name: 'File title' }).fill('Restart test');
    await editor.getByRole('textbox', { name: 'Markdown live preview' }).fill(markdown);
    await editor.getByRole('status').filter({ hasText: /^Draft saved$/ }).waitFor();
    const draftId = new URL(editor.url()).searchParams.get('draft');
    assert.ok(draftId);
    await context.close();
    context = undefined;

    context = await launch();
    const popup = await context.newPage();
    await popup.goto(new URL('/popup.html', extensionUrl).href);
    await popup.getByRole('button', { name: 'Restart test.md', exact: true }).waitFor();
    const response = await popup.evaluate(id => chrome.runtime.sendMessage({ type: 'get-draft', id }), draftId);
    assert.equal(response.ok, true);
    assert.equal(response.result.filename, 'Restart test.md');
    assert.equal(response.result.markdown, markdown);
  } finally {
    if (context) await context.close();
    await fs.rm(profile, { recursive: true, force: true });
  }
}

testDraftPersistence().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
