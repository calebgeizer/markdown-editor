const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'markdown-folders-'));
  let context;
  try {
    const folder = path.join(temporary, 'Files with spaces');
    await fs.mkdir(folder);
    const names = ['note2.md', 'note10.md', 'space # % ü.MD'];
    const labels = names.map(name => name.replace(/\.md$/i, ''));
    for (const name of [...names, 'ignore.txt']) await fs.writeFile(path.join(folder, name), `# ${name}`);
    await fs.mkdir(path.join(folder, 'directory.md'));
    const research = path.join(folder, 'Research # ü');
    await fs.mkdir(path.join(research, 'Sources'), { recursive:true });
    await fs.mkdir(path.join(folder, 'Other'));
    await fs.writeFile(path.join(research, 'Notes.md'), '# Research notes');
    await fs.writeFile(path.join(research, 'Sources', 'Deep.md'), '# Nested file');
    const extension = path.resolve(__dirname, '..');
    context = await chromium.launchPersistentContext(path.join(temporary, 'profile'), {
      channel:'chromium', headless:true,
      args:[`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
    });
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const page = await context.newPage();
    let listingTabs = 0;
    context.on('page', () => listingTabs++);
    await page.goto(pathToFileURL(path.join(folder, 'note2.md')).href);
    const toggle = page.getByRole('button', { name:'Files in this folder', exact:true });
    await toggle.click();
    const buttons = page.locator('#folder-files > .folder-items > button:not(.folder-directory)');
    await buttons.first().waitFor();
    assert.deepEqual(await buttons.allTextContents(), labels);
    assert.deepEqual(await page.locator('#folder-files .folder-directory').allTextContents(),
      ['directory.md', 'Other', 'Research # ü']);
    const lastFile = await buttons.last().boundingBox();
    const refreshIcon = await page.getByRole('button', { name:'Refresh folder', exact:true }).boundingBox();
    assert.ok(refreshIcon.y >= lastFile.y + lastFile.height, 'reload belongs in the footer beneath the list');
    const parentIcon = await page.getByRole('button', { name:'Parent folder', exact:true }).boundingBox();
    assert.equal(parentIcon.y, refreshIcon.y, 'parent and reload share the footer');
    const fixedControls = await page.locator('#folder-files').evaluate(menu => {
      menu.style.maxHeight = '150px';
      const items = menu.querySelector('.folder-items');
      const header = menu.querySelector('.folder-title');
      const footer = menu.querySelector('.folder-controls');
      const before = { header:header.getBoundingClientRect().y, footer:footer.getBoundingClientRect().y };
      items.scrollTop = items.scrollHeight;
      const bounds = menu.getBoundingClientRect();
      return { before, after:{ header:header.getBoundingClientRect().y, footer:footer.getBoundingClientRect().y },
        visible:header.getBoundingClientRect().top >= bounds.top && footer.getBoundingClientRect().bottom <= bounds.bottom,
        scrollable:items.scrollHeight > items.clientHeight, outerScroll:menu.scrollHeight > menu.clientHeight };
    });
    assert.deepEqual(fixedControls.after, fixedControls.before, 'the entire header and footer must stay fixed while only the list scrolls');
    assert.ok(fixedControls.visible && fixedControls.scrollable && !fixedControls.outerScroll);
    await page.locator('#folder-files').screenshot({ path:path.join(os.tmpdir(), 'markdown-fixed-folder-controls.png') });
    await page.locator('#folder-files').evaluate(menu => {
      menu.style.maxHeight = '';
      menu.querySelector('.folder-items').scrollTop = 0;
    });
    assert.equal(listingTabs, 1);
    await buttons.last().click();
    await page.waitForFunction(() => Array.from(document.querySelectorAll('div')).some(host =>
      host.shadowRoot?.querySelector('[aria-label="File title"]')?.value === 'space # % ü'));
    await toggle.click();
    await buttons.first().waitFor();
    assert.deepEqual(await buttons.allTextContents(), labels);
    assert.equal(listingTabs, 1, 'switching files in a cached folder must not open another tab');
    await toggle.click();
    await fs.writeFile(path.join(folder, 'added.md'), '# Added');
    await page.reload();
    await toggle.click();
    await buttons.first().waitFor();
    assert.deepEqual(await buttons.allTextContents(), labels, 'the cache must survive a viewer reload');
    assert.equal(listingTabs, 1, 'reopening a cached folder must not open another tab');
    await page.getByRole('button', { name:'Refresh folder', exact:true }).click();
    await buttons.first().waitFor();
    assert.deepEqual(await buttons.allTextContents(), ['added', ...labels]);
    assert.equal(listingTabs, 2, 'manual refresh must rescan the folder');
    await toggle.click();
    await toggle.click();
    await buttons.first().waitFor();
    assert.deepEqual(await buttons.allTextContents(), ['added', ...labels]);
    assert.equal(listingTabs, 2, 'refresh must update the cache');
    const researchButton = page.getByRole('button', { name:'Research # ü', exact:true });
    await researchButton.hover();
    const researchMenu = page.getByRole('group', { name:'Files in Research # ü', exact:true });
    await researchMenu.getByRole('button', { name:'Notes', exact:true }).waitFor();
    assert.equal(await researchMenu.locator('.folder-title').count(), 0, 'cascades must not have folder headers');
    assert.equal(listingTabs, 3);
    const parentBounds = await page.locator('#folder-files').boundingBox();
    const childBounds = await researchMenu.boundingBox();
    assert.ok(childBounds.x >= parentBounds.x + parentBounds.width - 4, 'subfolders must open beside the parent');
    await researchMenu.getByRole('button', { name:'Sources', exact:true }).focus();
    await page.keyboard.press('ArrowRight');
    const sourcesMenu = page.getByRole('group', { name:'Files in Sources', exact:true });
    await sourcesMenu.getByRole('button', { name:'Deep', exact:true }).waitFor();
    assert.equal(listingTabs, 4);
    await page.screenshot({ path:path.join(os.tmpdir(), 'markdown-folder-cascades.png') });
    await page.keyboard.press('ArrowLeft');
    assert.equal(await sourcesMenu.count(), 0, 'Left must close one cascade level');
    await page.getByRole('button', { name:'Other', exact:true }).hover();
    const otherMenu = page.getByRole('group', { name:'Files in Other', exact:true });
    await otherMenu.getByText('No Markdown files or subfolders.', { exact:true }).waitFor();
    assert.equal(await researchMenu.count(), 0, 'hovering a sibling must replace the open cascade');
    await researchButton.hover();
    await researchMenu.getByRole('button', { name:'Notes', exact:true }).waitFor();
    assert.equal(listingTabs, 5, 'reopening a subfolder must use its cache');
    await fs.writeFile(path.join(research, 'New.md'), '# New');
    assert.equal(await page.locator('.folder-submenu .folder-refresh').count(), 0, 'cascades must not contain reload icons');
    await page.setViewportSize({ width:300, height:720 });
    await toggle.click();
    await researchButton.hover();
    await researchMenu.getByRole('button', { name:'Sources', exact:true }).waitFor();
    await researchMenu.getByRole('button', { name:'Sources', exact:true }).hover();
    await sourcesMenu.getByRole('button', { name:'Deep', exact:true }).waitFor();
    const sourcesBounds = await sourcesMenu.boundingBox();
    const researchBounds = await researchMenu.boundingBox();
    assert.ok(sourcesBounds.x < researchBounds.x && sourcesBounds.x >= 8 &&
      sourcesBounds.x + sourcesBounds.width <= 292, 'cascades must flip left to stay on screen');
    await page.keyboard.press('Escape');
    assert.equal(await sourcesMenu.count(), 0, 'Escape must close only the deepest submenu');
    assert.equal(await researchMenu.count(), 1);
    await researchMenu.getByRole('button', { name:'Sources', exact:true }).focus();
    await page.keyboard.press('ArrowRight');
    await sourcesMenu.getByRole('button', { name:'Deep', exact:true }).click();
    await page.waitForFunction(() => Array.from(document.querySelectorAll('div')).some(host =>
      host.shadowRoot?.querySelector('[aria-label="File title"]')?.value === 'Deep'));
    assert.equal(await page.locator('.folder-submenu').count(), 0, 'opening a file must close all cascades');
    await toggle.click();
    await buttons.first().waitFor();
    assert.deepEqual(await buttons.allTextContents(), ['Deep'], 'the folder menu must follow the opened file');
    await page.getByRole('button', { name:'Parent folder', exact:true }).click();
    await buttons.filter({ hasText:'Notes' }).waitFor();
    assert.equal(await buttons.filter({ hasText:'New' }).count(), 0, 'parent navigation uses the cache');
    await page.getByRole('button', { name:'Refresh folder', exact:true }).click();
    await buttons.filter({ hasText:'New' }).waitFor();
    await page.getByRole('button', { name:'Parent folder', exact:true }).click();
    await buttons.filter({ hasText:'note2' }).waitFor();
    await page.screenshot({ path:path.join(os.tmpdir(), 'markdown-folder-footer.png') });
    const documentUrl = page.url();
    const readsBeforePromotion = listingTabs;
    await researchButton.click();
    await buttons.filter({ hasText:'Notes' }).waitFor();
    assert.equal(await page.locator('.folder-submenu').count(), 0, 'clicking a folder must replace the root menu');
    assert.equal(page.url(), documentUrl, 'browsing folders must not navigate away from the document');
    await toggle.click();
    await toggle.click();
    await buttons.filter({ hasText:'Deep' }).waitFor();
    assert.deepEqual(await buttons.allTextContents(), ['Deep'], 'reopening must reset to the current file’s folder');
    assert.equal(listingTabs, readsBeforePromotion, 'resetting the root must use its cache');
    await page.getByRole('button', { name:'Parent folder', exact:true }).click();
    await buttons.filter({ hasText:'Notes' }).waitFor();
    await page.getByRole('button', { name:'Parent folder', exact:true }).click();
    await researchButton.hover();
    await researchMenu.getByRole('button', { name:'Sources', exact:true }).waitFor();
    await researchMenu.getByRole('button', { name:'Sources', exact:true }).click();
    await buttons.filter({ hasText:'Deep' }).waitFor();
    assert.equal(await page.locator('.folder-submenu').count(), 0, 'a folder clicked in a cascade must become the root');
    assert.equal(listingTabs, readsBeforePromotion, 'nested folder promotion must reuse its cache');
    await page.getByRole('button', { name:'Parent folder', exact:true }).click();
    await buttons.filter({ hasText:'Notes' }).waitFor();
    await page.screenshot({ path:path.join(os.tmpdir(), 'markdown-promoted-folder.png') });
    await page.keyboard.press('Escape');
    await toggle.click();
    await buttons.filter({ hasText:'Deep' }).waitFor();
    assert.deepEqual(await buttons.allTextContents(), ['Deep'], 'Escape must also reset the root on reopening');
    await toggle.click();
    const failure = await worker.evaluate(async url => {
      try {
        await handleMessage({ type:'list-folder', url }, { url, frameId:0 });
        return false;
      } catch { return true; }
    }, pathToFileURL(path.join(temporary, 'missing', 'note.md')).href);
    assert.equal(failure, true, 'missing folders must report a read failure');
    const denied = await worker.evaluate(async ({ url, caller }) => {
      try {
        await handleMessage({ type:'list-folder', url }, { url:caller, frameId:0 });
        return false;
      } catch { return true; }
    }, { url:pathToFileURL(temporary + path.sep).href, caller:'https://example.com/note.md' });
    assert.equal(denied, true, 'remote pages must not gain local folder access');
    const tabs = await worker.evaluate(() => chrome.tabs.query({}));
    assert.equal(tabs.length, context.pages().length);
    assert.ok(!tabs.some(tab => tab.url?.startsWith(pathToFileURL(temporary).href) && tab.url.endsWith('/')),
      'temporary listing tabs must close after success and failure');
    console.log('Folder cascades, keyboard navigation, caching, parent navigation and footer refresh, nested file opening, and tab cleanup passed.');
  } finally {
    await context?.close();
    await fs.rm(temporary, { recursive:true, force:true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
