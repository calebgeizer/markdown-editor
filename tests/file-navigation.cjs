const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'markdown-navigation-'));
  let context;
  try {
    const folder = path.join(temporary, 'Notes');
    await fs.mkdir(path.join(folder, 'Subfolder'), { recursive:true });
    for (const [name, content] of [['a.md', '# A'], ['b.md', '# B'], ['Subfolder/c # ü.md', '# C']]) {
      await fs.writeFile(path.join(folder, name), content);
    }
    const url = name => pathToFileURL(path.join(folder, name)).href;
    const extension = path.resolve(__dirname, '..');
    context = await chromium.launchPersistentContext(path.join(temporary, 'profile'), {
      channel:'chromium', headless:true,
      args:[`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
    });
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    await page.goto(url('a.md'));
    await page.getByRole('button', { name:'Edit', exact:true }).click();
    await page.getByRole('textbox', { name:'Markdown live preview' }).fill('# A edited');
    const toggle = page.getByRole('button', { name:'Files in this folder', exact:true });
    await toggle.click();
    await page.locator('#folder-files').getByRole('button', { name:'b', exact:true }).click();
    await page.waitForURL(url('b.md'));
    await page.getByRole('heading', { name:'B', exact:true }).waitFor();
    await page.reload();
    await page.getByRole('heading', { name:'B', exact:true }).waitFor();
    assert.equal(page.url(), url('b.md'));
    await page.goBack();
    await page.waitForURL(url('a.md'));
    const read = page.getByRole('button', { name:'Read', exact:true });
    await page.getByRole('textbox', { name:'File title' }).waitFor();
    if (await read.isVisible()) await read.click();
    await page.getByRole('heading', { name:'A edited', exact:true }).waitFor();
    await page.goForward();
    await page.waitForURL(url('b.md'));
    await page.getByRole('heading', { name:'B', exact:true }).waitFor();
    await toggle.click();
    await page.locator('#folder-files').getByRole('button', { name:'Subfolder', exact:true }).hover();
    await page.getByRole('group', { name:'Files in Subfolder', exact:true }).getByRole('button', { name:'c # ü', exact:true }).click();
    await page.waitForURL(url('Subfolder/c # ü.md'));
    await page.getByRole('heading', { name:'C', exact:true }).waitFor();
    assert.equal(await fs.readFile(path.join(folder, 'a.md'), 'utf8'), '# A', 'drafts must not overwrite disk files');
    const draft = await worker.evaluate(async sourceUrl => handleMessage({
      type:'save-draft', filename:'b', markdown:'# B draft', sourceUrl
    }, {}), url('b.md'));
    const extensionPage = new URL('new.html', worker.url());
    extensionPage.searchParams.set('draft', draft.id);
    await page.goto(extensionPage.href);
    await page.getByRole('textbox', { name:'File title' }).waitFor();
    await toggle.click();
    await page.locator('#folder-files').getByRole('button', { name:'a', exact:true }).click();
    await page.waitForURL(url('a.md'));
    await page.getByRole('heading', { name:'A edited', exact:true }).waitFor();
    // Existing tabs with the old in-place navigation state should also acquire their real URL.
    await page.evaluate(next => history.replaceState({ markdownFile:next }, ''), url('b.md'));
    await page.reload();
    await page.waitForURL(url('b.md'));
    await page.getByRole('heading', { name:'B draft', exact:true }).waitFor();
    console.log('File URLs, reload, Back/Forward, draft preservation, nested files, extension-page navigation, and legacy tabs passed.');
  } finally {
    await context?.close();
    await fs.rm(temporary, { recursive:true, force:true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
