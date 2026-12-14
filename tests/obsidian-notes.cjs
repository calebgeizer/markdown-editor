const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'markdown-notes-'));
  let context;
  try {
    const vault = path.join(temporary, 'Vault');
    const book = path.join(vault, 'Writing/Books/Cerids Academy of Magic');
    const notes = path.join(book, 'Book Notes');
    await fs.mkdir(notes, { recursive:true });
    await fs.writeFile(path.join(notes, 'The World.md'), '# The World\n\nA linked note.');
    await fs.writeFile(path.join(notes, 'Characters.md'), '# Characters\n\nAnother linked note.');
    const source = '# Transcript\n\n[[The World]]\n\n[[Writing/Books/Cerids Academy of Magic/Book Notes/Characters]]\n\n%%Setup (1,2)%%\n\nVisible %% private inline note %% text.\n\n%%\nMultiline private\n\nHidden paragraph\n%%\n\n`%%literal%% [[literal]]`\n\n```text\n%%fenced%%\n[[fenced]]\n```\n\n| Notes |\n| --- |\n| %%table note%% |\n';
    const transcript = path.join(book, 'Transcript.md');
    await fs.writeFile(transcript, source);
    const extension = path.resolve(__dirname, '..');
    context = await chromium.launchPersistentContext(path.join(temporary, 'profile'), {
      channel:'chromium', headless:true,
      args:[`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const openTranscript = async () => {
      await page.evaluate(() => history.replaceState(null, ''));
      await page.goto(pathToFileURL(transcript).href);
      await page.getByRole('button', { name:'Edit', exact:true }).waitFor();
    };
    await openTranscript();
    const preview = page.getByRole('article', { name:'Markdown document' });
    const text = await preview.innerText();
    assert.ok(!text.includes('Setup (1,2)') && !text.includes('private inline') && !text.includes('Hidden paragraph') && !text.includes('table note'));
    assert.ok(text.includes('Visible text.') && text.includes('%%literal%% [[literal]]') && text.includes('%%fenced%%'));
    assert.equal(await preview.locator('a[data-md-wiki]').count(), 2, 'code examples must stay literal');
    await page.screenshot({ path:path.join(os.tmpdir(), 'markdown-obsidian-read.png') });
    await page.getByRole('button', { name:'Edit', exact:true }).click();
    const editor = page.getByRole('textbox', { name:'Markdown live preview' });
    const editText = await editor.innerText();
    assert.ok(editText.includes('%%Setup (1,2)%%') && editText.includes('Hidden paragraph'));
    assert.ok(editText.includes('%%table note%%'), 'notes also stay visible in table previews while editing');
    await page.screenshot({ path:path.join(os.tmpdir(), 'markdown-obsidian-edit.png') });
    await page.getByRole('button', { name:'Read', exact:true }).click();
    await preview.getByRole('link', { name:'The World', exact:true }).click();
    await page.getByRole('heading', { name:'The World', exact:true }).waitFor();
    assert.equal(page.url(), pathToFileURL(path.join(notes, 'The World.md')).href);
    assert.equal(await page.getByRole('textbox', { name:'File title' }).inputValue(), 'The World');
    await openTranscript();
    await preview.getByRole('link', { name:'Writing/Books/Cerids Academy of Magic/Book Notes/Characters', exact:true }).click();
    await page.getByRole('heading', { name:'Characters', exact:true }).waitFor();
    assert.equal(page.url(), pathToFileURL(path.join(notes, 'Characters.md')).href);
    assert.equal(await page.getByRole('textbox', { name:'File title' }).inputValue(), 'Characters');
    await openTranscript();
    await page.getByRole('button', { name:'Edit', exact:true }).click();
    await editor.locator('[data-md-link="[[The World]]"]').click({ modifiers:['Meta'] });
    await page.getByRole('heading', { name:'The World', exact:true }).waitFor();
    assert.equal(await fs.readFile(transcript, 'utf8'), source, 'navigation and rendering must preserve the source');
    console.log('Wiki links in Read and Edit, vault-relative paths, hidden read notes, visible edit notes, and literal code passed.');
  } finally {
    await context?.close();
    await fs.rm(temporary, { recursive:true, force:true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
